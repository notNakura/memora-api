// Attempts and answers that arrive by /sync/push (CU-13, RF-19, RNF-11). The phone says what the student chose and when;
// whether it is right, the mastery and the grade are always computed here, once, when the attempt is finished.
import type { PoolClient } from 'pg';
import { PHONE_DATE, REASONS, reject } from './rejections.js';

type Payload = Record<string, unknown>;
type Status = 'applied' | 'duplicate';

/** How much the clock of a phone may be behind when it starts an assessment that has just opened. */
const CLOCK_TOLERANCE = `INTERVAL '5 minutes'`;

const assertDate = (value: unknown) => {
  if (!PHONE_DATE.test(String(value))) reject(REASONS.invalid);
};

/**
 * Never a draft. Valid when it started after the opening and before the closing date, or the one granted to this student
 * if it is later, however late it arrives (rule 2 of docs/07_sincronizacion.md).
 */
async function assertAllowed(client: PoolClient, payload: Payload, userId: number) {
  const { rows } = await client.query<Record<'allowed' | 'suspended' | 'early' | 'late' | 'retake', boolean>>(
    `SELECT a.status <> 'draft' AND (a.type = 'diagnostic' OR EXISTS (
               SELECT 1 FROM enrollment e
                WHERE e.section_id = a.section_id AND e.student_id = $2 AND e.status = 'active')) AS allowed,
            i.status = 'suspended' AS suspended,
            COALESCE($3::timestamp < a.opens_at - ${CLOCK_TOLERANCE}, FALSE) AS early,
            a.closes_at IS NOT NULL AND $3::timestamp >= GREATEST(a.closes_at, x.new_closes_at) AS late,
            a.allows_retake AND EXISTS (
               SELECT 1 FROM attempt t WHERE t.assessment_id = a.assessment_id AND t.student_id = $2
                  AND t.attempt_number = 1 AND t.mastery_pct < a.min_mastery * 100) AS retake
       FROM assessment a
       JOIN deck d ON d.deck_id = a.deck_id
       JOIN subject s ON s.subject_id = d.subject_id
       JOIN area ar ON ar.area_id = s.area_id
       JOIN institution i ON i.institution_id = ar.institution_id
       LEFT JOIN assessment_exception x ON x.assessment_id = a.assessment_id AND x.student_id = $2
      WHERE a.assessment_id = $1
        FOR KEY SHARE OF a`, // waits for a teacher who is changing it, and then reads the change
    [payload.assessment_id, userId, payload.started_at],
  );
  const row = rows[0];
  if (!row?.allowed) return reject(REASONS.noAccess);
  if (row.suspended) reject(REASONS.suspended);
  if (row.early) reject(REASONS.early);
  if (row.late) reject(REASONS.late);
  if (isRetake(payload) && !row.retake) reject(REASONS.noRetake);
}

export const isRetake = (payload: Payload) => payload.attempt_number === 2;

/** Ends the attempt, or only records the extra time while it goes on. Once finished nothing changes it. */
export async function updateAttempt(client: PoolClient, payload: Payload, userId: number): Promise<Status> {
  const finishedAt = payload.finished_at ?? null;
  if (finishedAt !== null) assertDate(finishedAt);
  const { rows } = await client.query<{ finished: boolean; ordered: boolean }>(
    `SELECT finished_at IS NOT NULL AS finished, COALESCE($3::timestamp >= started_at, TRUE) AS ordered
       FROM attempt WHERE attempt_id = $1 AND student_id = $2`,
    [payload.attempt_id, userId, finishedAt],
  );
  if (!rows[0]) return reject(REASONS.notFound);
  if (rows[0].finished) return 'duplicate';
  if (!rows[0].ordered) reject(REASONS.invalid);
  await client.query(
    'UPDATE attempt SET finished_at = $2, extra_time_sec = COALESCE($3, extra_time_sec) WHERE attempt_id = $1',
    [payload.attempt_id, finishedAt, payload.extra_time_sec ?? null],
  );
  return 'applied';
}

/** The phone may send the attempt when it starts and again when it ends, or only once with everything. */
export async function addAttempt(client: PoolClient, payload: Payload, userId: number): Promise<Status> {
  const own = await client.query('SELECT 1 FROM attempt WHERE attempt_id = $1 AND student_id = $2', [payload.attempt_id, userId]);
  if (own.rowCount) return payload.finished_at ? updateAttempt(client, payload, userId) : 'duplicate';
  // Only the numbers themselves: PostgreSQL also reads a text like '0_2' as 2, and that would skip the rules of the second.
  if (![1, 2].includes((payload.attempt_number ?? 1) as number)) reject(REASONS.invalid);
  assertDate(payload.started_at);
  await assertAllowed(client, payload, userId);
  await client.query(
    `INSERT INTO attempt (attempt_id, assessment_id, student_id, attempt_number, started_at, synced_at)
     VALUES ($1, $2, $3, $4, $5, LOCALTIMESTAMP)`,
    [payload.attempt_id, payload.assessment_id, userId, payload.attempt_number ?? 1, payload.started_at],
  );
  return updateAttempt(client, payload, userId);
}

/** One answer per question; the first one counts. No option means "No lo sé todavía" or that the time ran out. */
export async function addAnswer(client: PoolClient, payload: Payload, userId: number): Promise<Status> {
  const optionId = payload.selected_option_id ?? null;
  const { rows } = await client.query<{ graded: boolean; answered: boolean; asked: boolean; is_correct: boolean | null }>(
    `SELECT t.mastery_pct IS NOT NULL AS graded, a.attempt_id IS NOT NULL AS answered, q.question_id IS NOT NULL AS asked,
            o.is_correct
       FROM attempt t
       LEFT JOIN question q ON q.assessment_id = t.assessment_id AND q.question_id = $3
       LEFT JOIN answer a ON a.attempt_id = t.attempt_id AND a.question_id = q.question_id
       LEFT JOIN card_option o ON o.card_id = q.card_id AND o.option_id = $4
      WHERE t.attempt_id = $1 AND t.student_id = $2`,
    [payload.attempt_id, userId, payload.question_id, optionId],
  );
  const row = rows[0];
  if (!row?.asked) return reject(REASONS.notFound);
  if (row.answered) return 'duplicate';
  if (row.graded) reject(REASONS.attemptFinished);
  if (optionId !== null && row.is_correct === null) reject(REASONS.invalid);
  await client.query(
    'INSERT INTO answer (attempt_id, question_id, selected_option_id, is_correct, response_time_ms) VALUES ($1, $2, $3, $4, $5)',
    [payload.attempt_id, payload.question_id, optionId, row.is_correct ?? false, payload.response_time_ms ?? null],
  );
  return 'applied';
}

/**
 * Grades the finished attempts of this student that are not graded yet: the share of the points of the questions whose
 * answer is right (a question without an answer is wrong), as a percentage and over 20.
 */
export async function gradeAttempts(client: PoolClient, userId: number) {
  await client.query(
    `UPDATE attempt t SET mastery_pct = round(100 * r.points / r.total, 2), grade = round(20 * r.points / r.total, 2)
       FROM (SELECT f.attempt_id, sum(q.points) AS total, COALESCE(sum(q.points) FILTER (WHERE a.is_correct), 0) AS points
               FROM attempt f
               JOIN question q ON q.assessment_id = f.assessment_id
               LEFT JOIN answer a ON a.attempt_id = f.attempt_id AND a.question_id = q.question_id
              WHERE f.student_id = $1 AND f.finished_at IS NOT NULL AND f.mastery_pct IS NULL
              GROUP BY f.attempt_id) r
      WHERE t.attempt_id = r.attempt_id`,
    [userId],
  );
}
