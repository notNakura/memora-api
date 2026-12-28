// Extra time or a later closing date for one student (RF-42, CU-25), always with its reason and in the audit log. It
// reaches their phone by /sync/pull, and /sync/push accepts the attempts started before the date they were given.
import type { Pool, PoolClient } from 'pg';
import { audit } from '../audit/audit.js';
import { withTransaction } from '../db.js';
import { ApiError } from '../http/errors.js';
import { type Actor, assertActiveStudent } from '../teacher/teacher.service.js';
import { findAssessment, lockAssessment } from './access.js';
import { invalid } from './assessments.service.js';
import { CLOSE_IN_THE_PAST, type ExceptionInput, isPast, timeOf } from './validation.js';

export type AssessmentException = {
  studentId: number;
  name: string;
  /** Added to the time of the assessment, after the student's own time factor. */
  extraTimeSec: number;
  /** Null when only the time changes. */
  newClosesAt: string | null;
  reason: string;
  grantedAt: string;
};

/** $1 = assessment. */
const EXCEPTIONS = `
  SELECT x.student_id AS "studentId", concat_ws(' ', u.first_names, u.last_names) AS name, x.extra_time_sec AS "extraTimeSec",
         to_jsonb(x.new_closes_at) AS "newClosesAt", x.reason, to_jsonb(x.granted_at) AS "grantedAt"
    FROM assessment_exception x JOIN app_user u ON u.user_id = x.student_id
   WHERE x.assessment_id = $1`;

const valuesOf = ({ extraTimeSec, newClosesAt, reason }: AssessmentException) => ({ extraTimeSec, newClosesAt, reason });

export function createExceptionsService(pool: Pool) {
  const find = async (client: PoolClient, assessmentId: number, studentId: number) => {
    const { rows } = await client.query<AssessmentException>(`${EXCEPTIONS} AND x.student_id = $2`, [assessmentId, studentId]);
    return rows[0];
  };

  return {
    async list(actor: Actor, assessmentId: number): Promise<AssessmentException[]> {
      await findAssessment(pool, actor, assessmentId);
      const { rows } = await pool.query<AssessmentException>(`${EXCEPTIONS} ORDER BY name, x.student_id`, [assessmentId]);
      return rows;
    },

    /**
     * What is not sent stays as it was: a date already granted is not lost, since the student may have used it to start
     * without connection.
     */
    grant: (actor: Actor, assessmentId: number, studentId: number, input: ExceptionInput): Promise<AssessmentException> =>
      withTransaction(pool, async (client) => {
        const { sectionId, status, closesAt } = await lockAssessment(client, actor, assessmentId);
        await assertActiveStudent(client, sectionId, studentId);
        if (status === 'draft') {
          const message = 'Publica la evaluación antes de conceder una excepción.';
          throw new ApiError(409, 'ASSESSMENT_NOT_PUBLISHED', message);
        }
        const before = await find(client, assessmentId, studentId);
        const { newClosesAt } = input;
        if (newClosesAt && isPast(newClosesAt)) throw invalid('newClosesAt', CLOSE_IN_THE_PAST);
        if (newClosesAt && closesAt && timeOf(newClosesAt) <= timeOf(closesAt)) {
          throw invalid('newClosesAt', 'Elige una fecha posterior al cierre de la evaluación.');
        }
        const extraTimeSec = input.extraTimeSec ?? before?.extraTimeSec ?? 0;
        const closing = newClosesAt ?? before?.newClosesAt ?? null;
        if (!extraTimeSec && !closing) throw invalid('extraTimeSec', 'Concede tiempo extra o una nueva fecha de cierre.');
        await client.query(
          `INSERT INTO assessment_exception (assessment_id, student_id, granted_by, extra_time_sec, new_closes_at, reason)
           VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (assessment_id, student_id) DO UPDATE
             SET granted_by = EXCLUDED.granted_by, extra_time_sec = EXCLUDED.extra_time_sec,
                 new_closes_at = EXCLUDED.new_closes_at, reason = EXCLUDED.reason, granted_at = LOCALTIMESTAMP`,
          [assessmentId, studentId, actor.userId, extraTimeSec, closing, input.reason],
        );
        const after = await find(client, assessmentId, studentId);
        await audit(client, {
          userId: actor.userId,
          institutionId: actor.institutionId,
          action: 'exception_granted',
          tableName: 'assessment_exception',
          recordId: `${assessmentId}-${studentId}`,
          oldValue: before && valuesOf(before),
          newValue: valuesOf(after),
        });
        return after;
      }),
  };
}
