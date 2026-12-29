// "Qué se falló": the failed questions of an attempt leave the server only when that person has no attempt left in that
// assessment (docs/05_logica_fsrs.md of memora-app, "Qué se falló"). Only for the applications that ask for them.
import type { Pool, PoolClient } from 'pg';
import { audit } from '../audit/audit.js';
import { withTransaction } from '../db.js';

/** SQL over the aliases `a` (assessment) and `x` (the exception of the student): the closing date of this person. */
const CLOSING = 'GREATEST(a.closes_at, x.new_closes_at)';
const CLOSED = `(a.closes_at IS NOT NULL AND LOCALTIMESTAMP >= ${CLOSING})`;

/**
 * SQL condition: after some closing, the student was shown what they failed in the attempt `attemptId`, and `condition`
 * holds for that closing (`${SHOWN_CLOSING}`). Kept in the audit log without an institution, so no administrator sees it.
 */
const SHOWN_CLOSING = `(l.new_value::jsonb ->> 'closesAt')::timestamp`;
const wasShown = (attemptId: string, condition: string) => `EXISTS (SELECT 1 FROM audit_log l
  WHERE l.table_name = 'attempt' AND l.action = 'failures_shown' AND l.record_id = ${attemptId}::text AND ${condition})`;

/**
 * SQL condition: the student already saw the right answers after a closing later than `startedAt`. A second attempt that
 * says it started before is not accepted: it could be answered with them, by changing the clock or on another phone.
 */
export const sawAnswersAfter = (firstAttemptId: string, startedAt: string) => wasShown(firstAttemptId, `${startedAt} < ${SHOWN_CLOSING}`);

/** $1 = student. First attempts whose second one is no longer possible only because the assessment closed for them. */
const LEFT_BY_CLOSING = `SELECT t.attempt_id AS "attemptId", to_jsonb(${CLOSING}) AS "closesAt"
  FROM attempt t
  JOIN assessment a ON a.assessment_id = t.assessment_id AND a.type = 'teacher' AND a.allows_retake
  LEFT JOIN assessment_exception x ON x.assessment_id = a.assessment_id AND x.student_id = t.student_id
 WHERE t.student_id = $1 AND t.attempt_number = 1 AND t.mastery_pct < a.min_mastery * 100 AND ${CLOSED}
   AND NOT EXISTS (SELECT 1 FROM attempt n WHERE n.assessment_id = t.assessment_id AND n.student_id = t.student_id AND n.attempt_number = 2)
   AND NOT ${wasShown('t.attempt_id', `${SHOWN_CLOSING} >= ${CLOSING}`)}`;

/**
 * Call it before the download that shows them. From then on, a second attempt from before the closing is not accepted, so
 * it waits for the push of another phone that may be bringing one.
 */
export async function markShown(pool: Pool, userId: number): Promise<void> {
  if (!(await pool.query(LEFT_BY_CLOSING, [userId])).rowCount) return;
  await withTransaction(pool, async (client: PoolClient) => {
    await client.query('SELECT 1 FROM app_user WHERE user_id = $1 FOR NO KEY UPDATE', [userId]);
    const { rows } = await client.query<{ attemptId: string; closesAt: string }>(LEFT_BY_CLOSING, [userId]);
    for (const { attemptId, closesAt } of rows) {
      await audit(client, { userId, action: 'failures_shown', tableName: 'attempt', recordId: attemptId, newValue: { closesAt } });
    }
  });
}

/**
 * Goes after the SCOPE of the pull ($1 = student). The failed questions, unanswered ones included, of the graded attempts
 * of each assessment where no attempt is in progress nor can start: the first one reached the goal, the second one ended,
 * there is no second one or it closed for this person (and that was marked: see markShown).
 */
export const FAILED_QUESTIONS = `SELECT t.attempt_id, q.question_id, r.selected_option_id
  FROM attempt t
  JOIN assessment a ON a.assessment_id = t.assessment_id AND a.type = 'teacher'
  JOIN question q ON q.assessment_id = a.assessment_id
  LEFT JOIN answer r ON r.attempt_id = t.attempt_id AND r.question_id = q.question_id
  LEFT JOIN assessment_exception x ON x.assessment_id = a.assessment_id AND x.student_id = t.student_id
 WHERE t.attempt_id IN (SELECT attempt_id FROM my_attempt) AND a.assessment_id IN (SELECT assessment_id FROM my_assessment)
   AND t.mastery_pct IS NOT NULL AND r.is_correct IS NOT TRUE
   AND NOT EXISTS (SELECT 1 FROM attempt n WHERE n.assessment_id = t.assessment_id AND n.student_id = t.student_id AND n.mastery_pct IS NULL)
   AND (NOT a.allows_retake OR EXISTS (
     SELECT 1 FROM attempt n WHERE n.assessment_id = t.assessment_id AND n.student_id = t.student_id
        AND (n.attempt_number = 2 OR n.mastery_pct >= a.min_mastery * 100
          OR (${CLOSED} AND ${wasShown('n.attempt_id', `${SHOWN_CLOSING} >= ${CLOSING}`)}))))
 ORDER BY t.attempt_id, q.position`;
