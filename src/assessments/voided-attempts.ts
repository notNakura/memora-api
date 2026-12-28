// An attempt that can never be ended, because its phone was lost, broken or lost the application: its teacher voids it. The
// row is deleted with its answers, so nothing counts it, and the audit log remembers it: its phone may still send it all.
import type { Pool, PoolClient } from 'pg';
import { audit } from '../audit/audit.js';
import { withTransaction } from '../db.js';
import { ApiError } from '../http/errors.js';
import { notifyVoided } from '../notices/notices.js';
import type { Actor } from '../teacher/teacher.service.js';
import { findAssessment, lockAssessment } from './access.js';

/** SQL condition over the audit_log alias `l`: it is a voided attempt. */
const VOIDED = `l.table_name = 'attempt' AND l.action = 'attempt_voided'`;
const valueOf = (key: string) => `(l.old_value::jsonb ->> '${key}')::int`;

/** SQL condition: a first attempt of that student in that assessment was voided. Both are SQL expressions. */
export const hadFirstVoided = (assessmentId: string, studentId: string) => `EXISTS (SELECT 1 FROM audit_log l
  WHERE ${VOIDED} AND ${valueOf('assessmentId')} = ${assessmentId} AND ${valueOf('studentId')} = ${studentId}
    AND ${valueOf('attemptNumber')} = 1)`;

/** $1 = student. What /sync/pull sends of them, so every phone of the student forgets them. */
export const VOIDED_ATTEMPTS = `SELECT l.record_id AS attempt_id, ${valueOf('assessmentId')} AS assessment_id,
  ${valueOf('attemptNumber')} AS attempt_number FROM audit_log l WHERE ${VOIDED} AND ${valueOf('studentId')} = $1`;

export async function isVoided(client: PoolClient, attemptId: unknown, studentId: number): Promise<boolean> {
  // Through uuid, because the phone may write the same id in capitals.
  const { rowCount } = await client.query(
    `SELECT 1 FROM audit_log l WHERE ${VOIDED} AND l.record_id = ($1::uuid)::text AND ${valueOf('studentId')} = $2`,
    [attemptId, studentId],
  );
  return rowCount !== 0;
}

const notFound = () => new ApiError(404, 'ATTEMPT_NOT_FOUND', 'Este intento ya no está en curso. Actualiza las notas.');

type Voided = { attemptNumber: number; startedAt: string };

export function createVoidedAttemptsService(pool: Pool) {
  return {
    /** The student is locked first and then the assessment, as /sync/push does: either the end arrives first or this does. */
    void: (actor: Actor, assessmentId: number, attemptId: string): Promise<void> =>
      withTransaction(pool, async (client) => {
        await findAssessment(client, actor, assessmentId);
        const { rows: owner } = await client.query<{ student_id: number }>(
          'SELECT student_id FROM attempt WHERE attempt_id = $1 AND assessment_id = $2',
          [attemptId, assessmentId],
        );
        if (!owner[0]) throw notFound();
        const studentId = owner[0].student_id;
        await client.query('SELECT 1 FROM app_user WHERE user_id = $1 FOR NO KEY UPDATE', [studentId]);
        await lockAssessment(client, actor, assessmentId);
        const { rows } = await client.query<Voided>(
          `DELETE FROM attempt WHERE attempt_id = $1 AND assessment_id = $2 AND student_id = $3 AND finished_at IS NULL
           RETURNING attempt_number AS "attemptNumber", to_jsonb(started_at) AS "startedAt"`,
          [attemptId, assessmentId, studentId],
        );
        if (!rows[0]) {
          const { rowCount } = await client.query('SELECT 1 FROM attempt WHERE attempt_id = $1', [attemptId]);
          if (!rowCount) throw notFound();
          throw new ApiError(409, 'ATTEMPT_FINISHED', 'Este intento ya terminó: no se puede anular. Actualiza las notas.');
        }
        await audit(client, {
          userId: actor.userId,
          institutionId: actor.institutionId,
          action: 'attempt_voided',
          tableName: 'attempt',
          recordId: attemptId.toLowerCase(),
          oldValue: { assessmentId, studentId, ...rows[0] },
        });
        await notifyVoided(client, assessmentId, studentId);
      }),
  };
}
