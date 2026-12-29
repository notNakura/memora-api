// Attempts and answers that arrive by /sync/push (CU-13, RF-19, RNF-11). The phone says what the student chose and when;
// whether it is right, the mastery and the grade are always computed here, once, when the attempt is finished.
import type { PoolClient } from 'pg';
import { hadFirstVoided, isVoided } from '../assessments/voided-attempts.js';
import { keptOption, reviewedCard } from '../decks/asked-cards.js';
import { STUDIABLE_CARDS } from '../decks/visibility.js';
import { notifyGraded } from '../notices/notices.js';
import { sawAnswersAfter } from './failed-questions.js';
import { PHONE_DATE, REASONS, reject } from './rejections.js';

type Payload = Record<string, unknown>;
type Status = 'applied' | 'duplicate';

/** How much the clock of a phone may be behind when it starts an assessment that has just opened. */
const CLOCK_TOLERANCE = `INTERVAL '5 minutes'`;

const assertDate = (value: unknown) => {
  if (!PHONE_DATE.test(String(value))) reject(REASONS.invalid);
};

/**
 * A diagnostic has no section: it is for whoever may study its cards, with the same rule as their reviews, and only once
 * per deck, whichever of its samples each phone had.
 */
async function assertDiagnostic(client: PoolClient, assessmentId: unknown, userId: number) {
  const { rows } = await client.query<{ card_id: number }>('SELECT card_id FROM question WHERE assessment_id = $1', [assessmentId]);
  const { rowCount } = await client.query(STUDIABLE_CARDS, [userId, rows.map((r) => r.card_id)]);
  if (!rowCount) reject(REASONS.noAccess); // the same as one that does not exist
  const taken = await client.query(
    `SELECT 1 FROM attempt t JOIN assessment a ON a.assessment_id = t.assessment_id AND a.type = 'diagnostic'
      WHERE t.student_id = $1 AND a.deck_id = (SELECT deck_id FROM assessment WHERE assessment_id = $2) LIMIT 1`,
    [userId, assessmentId],
  );
  if (taken.rowCount) reject(REASONS.attemptTaken);
}

/** The phone of an attempt its teacher voided may send any part of it, again or for the first time. */
export async function assertNotVoided(client: PoolClient, attemptId: unknown, userId: number) {
  if (await isVoided(client, attemptId, userId)) reject(REASONS.attemptVoided);
}

/**
 * Never a draft. Valid when it started after the opening and before the closing date, or the one granted to this student
 * if it is later, however late it arrives (rule 2 of docs/07_sincronizacion.md). When a first attempt was voided, its
 * phone may also bring a second one that followed it: that one does not follow the first attempt that counts now.
 * A second one from before a closing is refused once the student was shown what they failed after that closing.
 */
async function assertAllowed(client: PoolClient, payload: Payload, userId: number) {
  const { rows } = await client.query<Record<'allowed' | 'diagnostic' | 'suspended' | 'early' | 'late' | 'retake' | 'seen', boolean>>(
    `SELECT a.status <> 'draft' AND (a.type = 'diagnostic' OR EXISTS (
               SELECT 1 FROM enrollment e
                WHERE e.section_id = a.section_id AND e.student_id = $2 AND e.status = 'active')) AS allowed,
            a.type = 'diagnostic' AS diagnostic, COALESCE(i.status = 'suspended', FALSE) AS suspended,
            COALESCE($3::timestamp < a.opens_at - ${CLOCK_TOLERANCE}, FALSE) AS early,
            a.closes_at IS NOT NULL AND $3::timestamp >= GREATEST(a.closes_at, x.new_closes_at) AS late,
            a.allows_retake AND EXISTS (
               SELECT 1 FROM attempt t WHERE t.assessment_id = a.assessment_id AND t.student_id = $2
                  AND t.attempt_number = 1 AND t.mastery_pct < a.min_mastery * 100
                  AND NOT EXISTS (SELECT 1 FROM reinforcement_plan p WHERE p.attempt_id = t.attempt_id AND NOT p.is_completed)
                  AND ($3::timestamp >= t.finished_at OR NOT ${hadFirstVoided('a.assessment_id', '$2')})
            ) AS retake,
            EXISTS (SELECT 1 FROM attempt t WHERE t.assessment_id = a.assessment_id AND t.student_id = $2
                       AND t.attempt_number = 1 AND ${sawAnswersAfter('t.attempt_id', '$3::timestamp')}) AS seen
       FROM assessment a
       JOIN deck d ON d.deck_id = a.deck_id
       LEFT JOIN subject s ON s.subject_id = d.subject_id -- a personal deck has none
       LEFT JOIN area ar ON ar.area_id = s.area_id
       LEFT JOIN institution i ON i.institution_id = ar.institution_id
       LEFT JOIN assessment_exception x ON x.assessment_id = a.assessment_id AND x.student_id = $2
      WHERE a.assessment_id = $1
        FOR KEY SHARE OF a`, // waits for a teacher who is changing it, and then reads the change
    [payload.assessment_id, userId, payload.started_at],
  );
  const row = rows[0];
  if (!row?.allowed) return reject(REASONS.noAccess);
  if (row.diagnostic) await assertDiagnostic(client, payload.assessment_id, userId);
  if (row.suspended) reject(REASONS.suspended);
  if (row.early) reject(REASONS.early);
  if (row.late) reject(REASONS.late);
  if (isRetake(payload) && !row.retake) reject(REASONS.noRetake);
  if (isRetake(payload) && row.seen) reject(REASONS.answersSeen);
}

export const isRetake = (payload: Payload) => payload.attempt_number === 2;

/**
 * Ends the attempt, or only records the extra time while it goes on. Once finished nothing changes it. An end before the
 * start means the clock of the phone was set back meanwhile: the attempt ends when it started, so it is still graded.
 * synced_at is when its end arrived, or its start while it goes on.
 */
export async function updateAttempt(client: PoolClient, payload: Payload, userId: number): Promise<Status> {
  const finishedAt = payload.finished_at ?? null;
  if (finishedAt !== null) assertDate(finishedAt);
  const { rows } = await client.query<{ finished: boolean }>(
    'SELECT finished_at IS NOT NULL AS finished FROM attempt WHERE attempt_id = $1 AND student_id = $2',
    [payload.attempt_id, userId],
  );
  if (!rows[0]) await assertNotVoided(client, payload.attempt_id, userId);
  if (!rows[0]) return reject(REASONS.notFound);
  if (rows[0].finished) return 'duplicate';
  await client.query(
    `UPDATE attempt SET finished_at = CASE WHEN $2::timestamp < started_at THEN started_at ELSE $2::timestamp END,
            extra_time_sec = COALESCE($3, extra_time_sec),
            synced_at = CASE WHEN $2::timestamp IS NULL THEN synced_at ELSE LOCALTIMESTAMP END WHERE attempt_id = $1`,
    [payload.attempt_id, finishedAt, payload.extra_time_sec ?? null],
  );
  return 'applied';
}

/** The phone may send the attempt when it starts and again when it ends, or only once with everything. */
export async function addAttempt(client: PoolClient, payload: Payload, userId: number): Promise<Status> {
  const own = await client.query('SELECT 1 FROM attempt WHERE attempt_id = $1 AND student_id = $2', [payload.attempt_id, userId]);
  if (own.rowCount) return payload.finished_at ? updateAttempt(client, payload, userId) : 'duplicate';
  await assertNotVoided(client, payload.attempt_id, userId);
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

/**
 * One answer per question; the first one counts. No option means "No lo sé todavía" or that the time ran out. The answer
 * to a diagnostic may name an option by the id it had before its card was corrected.
 */
export async function addAnswer(client: PoolClient, payload: Payload, userId: number): Promise<Status> {
  const optionId = payload.selected_option_id ?? null;
  // An edit that is moving the question to a copy of its card (keepAskedCards) ends first, or waits for this answer.
  await client.query('SELECT 1 FROM question WHERE question_id = $1 FOR KEY SHARE', [payload.question_id]);
  const { rows } = await client.query<{ graded: boolean; answered: boolean; asked: boolean; option_id: number | null; is_correct: boolean | null }>(
    `SELECT t.mastery_pct IS NOT NULL AS graded, a.attempt_id IS NOT NULL AS answered, q.question_id IS NOT NULL AS asked,
            o.option_id, o.is_correct
       FROM attempt t
       LEFT JOIN question q ON q.assessment_id = t.assessment_id AND q.question_id = $3
       LEFT JOIN answer a ON a.attempt_id = t.attempt_id AND a.question_id = q.question_id
       LEFT JOIN card_option o ON o.card_id = q.card_id AND o.option_id = ${keptOption('q', '$4')}
      WHERE t.attempt_id = $1 AND t.student_id = $2`,
    [payload.attempt_id, userId, payload.question_id, optionId],
  );
  const row = rows[0];
  if (!row) await assertNotVoided(client, payload.attempt_id, userId);
  if (!row?.asked) return reject(REASONS.notFound);
  if (row.answered) return 'duplicate';
  if (row.graded) reject(REASONS.attemptFinished);
  if (optionId !== null && row.is_correct === null) reject(REASONS.invalid);
  await client.query(
    'INSERT INTO answer (attempt_id, question_id, selected_option_id, is_correct, response_time_ms) VALUES ($1, $2, $3, $4, $5)',
    [payload.attempt_id, payload.question_id, row.option_id, row.is_correct ?? false, payload.response_time_ms ?? null],
  );
  return 'applied';
}

/**
 * Grades the finished attempts of this student that are not graded yet: the share of the points of the questions whose
 * answer is right (a question without an answer is wrong), as a percentage and over 20.
 */
async function gradeAttempts(client: PoolClient, userId: number) {
  const { rows } = await client.query<{ attempt_id: string }>(
    `UPDATE attempt t SET mastery_pct = round(100 * r.points / r.total, 2), grade = round(20 * r.points / r.total, 2)
       FROM (SELECT f.attempt_id, sum(q.points) AS total, COALESCE(sum(q.points) FILTER (WHERE a.is_correct), 0) AS points
               FROM attempt f
               JOIN question q ON q.assessment_id = f.assessment_id
               LEFT JOIN answer a ON a.attempt_id = f.attempt_id AND a.question_id = q.question_id
              WHERE f.student_id = $1 AND f.finished_at IS NOT NULL AND f.mastery_pct IS NULL
              GROUP BY f.attempt_id) r
      WHERE t.attempt_id = r.attempt_id RETURNING t.attempt_id`,
    [userId],
  );
  return rows.map((r) => r.attempt_id);
}

const PLAN_DAYS = 3;

/**
 * One plan per attempt that did not reach the minimum, if the assessment creates it: its failed cards in the order of the
 * questions, in groups as even as possible, the first days with one more. A card its author deleted cannot be reviewed.
 */
async function createPlans(client: PoolClient, attemptIds: string[]) {
  await client.query(
    `WITH failed AS (
       SELECT t.attempt_id, c.card_id, q.position
         FROM attempt t
         JOIN assessment a ON a.assessment_id = t.assessment_id AND a.creates_plan AND t.mastery_pct < a.min_mastery * 100
         JOIN question q ON q.assessment_id = a.assessment_id
         JOIN card c ON c.card_id = ${reviewedCard('q')} AND c.is_active
         LEFT JOIN answer r ON r.attempt_id = t.attempt_id AND r.question_id = q.question_id
        WHERE t.attempt_id = ANY($1) AND r.is_correct IS NOT TRUE
     ), plan AS (
       INSERT INTO reinforcement_plan (attempt_id, days) SELECT DISTINCT attempt_id, ${PLAN_DAYS} FROM failed
       ON CONFLICT (attempt_id) DO NOTHING RETURNING plan_id, attempt_id
     )
     INSERT INTO plan_card (plan_id, card_id, day)
     SELECT plan_id, card_id, ntile(${PLAN_DAYS}) OVER (PARTITION BY plan_id ORDER BY position) FROM plan JOIN failed USING (attempt_id)`,
    [attemptIds],
  );
}

/**
 * Progress of the student's plans, read from review_log so the order in which things arrive does not matter: a card is
 * done when it is recalled (not "Otra vez") in a review of the plan after the attempt, and the plan when all of them are.
 */
async function advancePlans(client: PoolClient, userId: number) {
  await client.query(
    `UPDATE plan_card x SET is_completed = TRUE
       FROM reinforcement_plan p JOIN attempt t ON t.attempt_id = p.attempt_id
      WHERE x.plan_id = p.plan_id AND t.student_id = $1 AND NOT p.is_completed AND NOT x.is_completed
        AND EXISTS (SELECT 1 FROM review_log l
                     WHERE l.student_id = $1 AND l.card_id = x.card_id AND l.source = 'reinforcement' AND l.rating > 1
                       AND l.occurred_at >= t.finished_at)`,
    [userId],
  );
  await client.query(
    `UPDATE reinforcement_plan p SET is_completed = TRUE
       FROM attempt t
      WHERE t.attempt_id = p.attempt_id AND t.student_id = $1 AND NOT p.is_completed
        AND NOT EXISTS (SELECT 1 FROM plan_card x JOIN card c ON c.card_id = x.card_id
                         WHERE x.plan_id = p.plan_id AND NOT x.is_completed AND c.is_active)`,
    [userId],
  );
}

/** Brings the student's attempts and plans up to date with what has arrived. Returns the attempts it graded. */
export async function settleAttempts(client: PoolClient, userId: number): Promise<string[]> {
  const graded = await gradeAttempts(client, userId);
  if (graded.length) {
    await createPlans(client, graded);
    await notifyGraded(client, graded);
  }
  await advancePlans(client, userId);
  return graded;
}
