// Conflict rule 1 (RNF-11): review_log only grows and card_state is computed here from it (replay.ts), whatever
// the order in which the phones send their reviews. The card_state a phone uploads is only compared with the result.
// The answers of an assessment become reviews here, when it is graded: the phones do not send them.
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { reviewedCard } from '../decks/asked-cards.js';
import { shortFront } from '../reports/notices.js';
import { type CardMemory, LEECH_LAPSES, targetRetention } from './fsrs.js';
import { localDay } from './local-day.js';
import { SCOPE } from './pull.js';
import { applyLogged, type LoggedReview, memoryBefore, replay, sameProgress } from './replay.js';

const CARD_STATE_COLUMNS = [
  'status', 'stability', 'difficulty', 'format', 'last_review_at', 'due_at', 'lapses', 'avg_response_ms', 'is_leech',
] as const;

/** What a batch brought about card states, to settle once per card when all its changes are in. */
export type PushedCards = {
  /** review_id of the scheduling reviews this batch added, by card. */
  reviews: Map<number, Set<string>>;
  /** Last card_state the phone sent for a card that has a history. */
  states: Map<number, { changeId: number; payload: Record<string, unknown> }>;
  /** attempt_id of the attempts graded in this batch. */
  graded: string[];
};

/**
 * Stores the uploaded card_state of a card without scheduling reviews in review_log, when it is not older than the
 * current one. With a history it stores nothing and answers 'logged': the state comes from the history.
 */
export async function storeStateWithoutHistory(
  client: PoolClient,
  studentId: number,
  cardId: number,
  candidate: Record<string, unknown>,
): Promise<'applied' | 'conflict' | 'logged'> {
  const { rowCount: logged } = await client.query(
    `SELECT 1 FROM review_log WHERE student_id = $1 AND card_id = $2 AND source <> 'practice' LIMIT 1`,
    [studentId, cardId],
  );
  if (logged) return 'logged';
  const columns = CARD_STATE_COLUMNS.filter((c) => candidate[c] !== undefined);
  const { rowCount } = await client.query(
    `INSERT INTO card_state (student_id, card_id${columns.map((c) => `, ${c}`).join('')})
     VALUES ($1, $2${columns.map((_, i) => `, $${i + 3}`).join('')})
     ON CONFLICT (student_id, card_id) DO UPDATE SET ${['card_id', ...columns].map((c) => `${c} = EXCLUDED.${c}`).join(', ')}
     WHERE card_state.last_review_at IS NULL OR EXCLUDED.last_review_at >= card_state.last_review_at`,
    [studentId, cardId, ...columns.map((c) => candidate[c])],
  );
  return rowCount ? 'applied' : 'conflict';
}

type StateRow = {
  card_id: number;
  status: CardMemory['status'];
  stability: number | null;
  difficulty: number | null;
  format: CardMemory['format'];
  last_review_ms: number | null;
  due_ms: number | null;
  lapses: number;
  avg_response_ms: number | null;
  is_leech: boolean;
};
const toDate = (ms: number | null) => (ms === null ? null : new Date(ms));
const toMemory = (row: StateRow): CardMemory => ({
  status: row.status,
  stability: row.stability,
  difficulty: row.difficulty,
  format: row.format,
  lastReviewAt: toDate(row.last_review_ms),
  dueAt: toDate(row.due_ms),
  lapses: row.lapses,
  avgResponseMs: row.avg_response_ms,
  isLeech: row.is_leech,
});

/** TIMESTAMP columns hold UTC without a zone; milliseconds are the precision of the phone. */
const millis = (column: string) => `floor(extract(epoch FROM ${column}) * 1000)::float8`;

async function loadStates(client: PoolClient, studentId: number, cardIds: number[]) {
  const { rows } = await client.query<StateRow>(
    `SELECT card_id, status, stability::float8, difficulty::float8, format, ${millis('last_review_at')} AS last_review_ms,
            ${millis('due_at')} AS due_ms, lapses, avg_response_ms, is_leech
       FROM card_state WHERE student_id = $1 AND card_id = ANY($2)`,
    [studentId, cardIds],
  );
  return new Map(rows.map((r) => [r.card_id, toMemory(r)]));
}

type LogRow = Omit<LoggedReview, 'at' | 'added'> & { cardId: number; reviewId: string; atMs: number };

async function loadHistory(client: PoolClient, studentId: number, cardIds: number[], added: PushedCards['reviews']) {
  const { rows } = await client.query<LogRow>(
    `SELECT card_id AS "cardId", review_id AS "reviewId", source, rating, applied_rating AS "appliedRating",
            response_time_ms AS "responseTimeMs", ${millis('occurred_at')} AS "atMs", elapsed_days::float8 AS "elapsedDays",
            retrievability IS NOT NULL AS "hadMemory", new_stability::float8 AS "newStability",
            new_difficulty::float8 AS "newDifficulty"
       FROM review_log WHERE student_id = $1 AND card_id = ANY($2) AND source <> 'practice'
      ORDER BY occurred_at, review_id`,
    [studentId, cardIds],
  );
  const history = new Map<number, LoggedReview[]>(cardIds.map((id) => [id, []]));
  for (const { cardId, reviewId, atMs, ...row } of rows) {
    history.get(cardId)!.push({ ...row, at: new Date(atMs), added: added.get(cardId)?.has(reviewId) ?? false });
  }
  return history;
}

/** Time of a question the student did not answer: the first review of a card needs one. */
const UNANSWERED_MS = 30_000;

type Result = Pick<LoggedReview, 'source' | 'rating' | 'responseTimeMs'> & { attemptId: string; cardId: number; atMs: number };

/**
 * One review per question of the graded attempts whose assessment updates the cards, dated when the attempt ended. In a
 * diagnostic only the right ones: not knowing a card yet is not forgetting it, so it stays as it was (CU-09).
 */
async function loadResults(client: PoolClient, attemptIds: string[]) {
  if (!attemptIds.length) return [];
  const { rows } = await client.query<Result>(
    `SELECT t.attempt_id AS "attemptId", ${reviewedCard('q')} AS "cardId", ${millis('t.finished_at')} AS "atMs",
            CASE a.type WHEN 'diagnostic' THEN 'diagnostic' ELSE 'assessment' END AS source,
            CASE WHEN r.is_correct THEN 3 ELSE 1 END AS rating,
            COALESCE(NULLIF(r.response_time_ms, 0), ${UNANSWERED_MS}) AS "responseTimeMs"
       FROM attempt t
       JOIN assessment a ON a.assessment_id = t.assessment_id AND a.updates_cards
       JOIN question q ON q.assessment_id = a.assessment_id
       LEFT JOIN answer r ON r.attempt_id = t.attempt_id AND r.question_id = q.question_id
      WHERE t.attempt_id = ANY($1) AND (a.type <> 'diagnostic' OR r.is_correct) ORDER BY t.finished_at, q.position`,
    [attemptIds],
  );
  return rows;
}

/** Writes the results in review_log, with what the phone computes for any other review, and adds them to `history`. */
async function logResults(
  client: PoolClient,
  studentId: number,
  results: Result[],
  history: Map<number, LoggedReview[]>,
  states: Map<number, CardMemory>,
  retentionOf: Awaited<ReturnType<typeof loadRetention>>,
) {
  const rows = results.map(({ attemptId, cardId, atMs, ...answer }) => {
    const at = new Date(atMs);
    const reviews = history.get(cardId)!;
    const before = memoryBefore(states.get(cardId) ?? null, reviews, at, retentionOf(cardId));
    const { memory, appliedRating, elapsedDays, retrievability } = applyLogged(before, { ...answer, at }, retentionOf(cardId));
    const next = reviews.findIndex((r) => r.at > at);
    reviews.splice(next < 0 ? reviews.length : next, 0, {
      ...answer,
      at,
      appliedRating,
      elapsedDays,
      hadMemory: retrievability !== null,
      newStability: memory.stability!,
      newDifficulty: memory.difficulty!,
      added: true,
    });
    return {
      review_id: randomUUID(),
      student_id: studentId,
      card_id: cardId,
      attempt_id: attemptId,
      occurred_at: at,
      source: answer.source,
      rating: answer.rating,
      applied_rating: appliedRating,
      response_time_ms: answer.responseTimeMs,
      elapsed_days: elapsedDays,
      retrievability,
      new_stability: memory.stability,
      new_difficulty: memory.difficulty,
    };
  });
  const columns = Object.keys(rows[0]).join(', ');
  await client.query(
    `INSERT INTO review_log (${columns}) SELECT ${columns} FROM jsonb_populate_recordset(NULL::review_log, $1)`,
    [JSON.stringify(rows)],
  );
}

/**
 * Retention of each card on a given day: the student's current one, raised in exam mode. review_log does not keep the
 * one the phone used, but it only decides due_at (docs/05_logica_fsrs.md, "Modo examen").
 */
async function loadRetention(client: PoolClient, studentId: number, cardIds: number[]) {
  const { rows: users } = await client.query<{ desired: number }>(
    'SELECT desired_retention::float8 AS desired FROM app_user WHERE user_id = $1',
    [studentId],
  );
  const { rows: exams } = await client.query<{ card_id: number; day: string }>(
    `SELECT c.card_id, to_char(x.exam_date, 'YYYY-MM-DD') AS day
       FROM card c JOIN (
         SELECT deck_id, exam_date FROM deck_subscription WHERE student_id = $1
         UNION ALL
         SELECT a.deck_id, a.exam_date FROM deck_assignment a
           JOIN enrollment e ON e.section_id = a.section_id AND e.student_id = $1 AND e.status = 'active'
       ) x ON x.deck_id = c.deck_id
      WHERE c.card_id = ANY($2) AND x.exam_date IS NOT NULL ORDER BY x.exam_date`,
    [studentId, cardIds],
  );
  return (cardId: number) => (at: Date) => {
    const today = localDay(at);
    const next = exams.find((e) => e.card_id === cardId && e.day >= today);
    return targetRetention(users[0].desired, next?.day ?? null, today);
  };
}

async function saveStates(client: PoolClient, studentId: number, states: Map<number, CardMemory>) {
  const rows = [...states].map(([cardId, m]) => ({
    card_id: cardId,
    status: m.status,
    stability: m.stability,
    difficulty: m.difficulty,
    format: m.format,
    last_review_at: m.lastReviewAt,
    due_at: m.dueAt,
    lapses: m.lapses,
    avg_response_ms: m.avgResponseMs,
    is_leech: m.isLeech,
  }));
  const columns = CARD_STATE_COLUMNS.join(', ');
  await client.query(
    `INSERT INTO card_state (student_id, card_id, ${columns})
     SELECT $1::int, card_id, ${columns} FROM jsonb_populate_recordset(NULL::card_state, $2)
     ON CONFLICT (student_id, card_id) DO UPDATE SET ${CARD_STATE_COLUMNS.map((c) => `${c} = EXCLUDED.${c}`).join(', ')}`,
    [studentId, JSON.stringify(rows)],
  );
}

/**
 * One leech_alert per card for the author of its deck, however many students fail it. Only when the student can see
 * the deck or got it in an assessment, so nobody can send alerts to strangers. Not for a personal deck: the alert opens
 * the reports of an institution, and its author already has is_leech in the card.
 */
async function alertAuthors(client: PoolClient, studentId: number, cardIds: number[]) {
  // Two students can reach the limit at once: the second one waits here and then finds the alert.
  await client.query('SELECT 1 FROM card WHERE card_id = ANY($1) ORDER BY card_id FOR NO KEY UPDATE', [cardIds]);
  await client.query(
    `${SCOPE} INSERT INTO notification (user_id, type, title, body, link)
     SELECT d.author_id, 'leech_alert', 'Tarjeta problemática',
            'La tarjeta «' || ${shortFront('c')} || '» del mazo ' || left(d.name, 80) || ' se falla con frecuencia.',
            'reportes?tarjeta=' || c.card_id
       FROM card c
       JOIN deck d ON d.deck_id = c.deck_id AND NOT d.is_deleted AND d.subject_id IS NOT NULL
      WHERE c.card_id = ANY($2)
        AND (c.deck_id IN (SELECT deck_id FROM visible_deck) OR c.deck_id IN (SELECT deck_id FROM all_deck))
        AND NOT EXISTS (SELECT 1 FROM notification n
                         WHERE n.user_id = d.author_id AND n.type = 'leech_alert'
                           AND n.link = 'reportes?tarjeta=' || c.card_id)`,
    [studentId, cardIds],
  );
}

/** The phone's version of a state, to compare it with the server's. */
const uploadedProgress = (payload: Record<string, unknown>) =>
  ({
    lastReviewAt: new Date(`${String(payload.last_review_at).replace(/Z$/, '')}Z`),
    stability: Number(payload.stability),
    difficulty: Number(payload.difficulty),
    lapses: Number(payload.lapses),
  }) as CardMemory;

/**
 * Computes the card_state of every card with new reviews. Returns the ids of the card_state changes that differ from
 * the result: the phone gets the server's state on its next pull. The caller holds the student's lock.
 */
export async function recomputeCardStates(client: PoolClient, studentId: number, pushed: PushedCards) {
  const results = await loadResults(client, pushed.graded);
  const reviewed = [...new Set([...pushed.reviews.keys(), ...results.map((r) => r.cardId)])];
  const states = await loadStates(client, studentId, [...new Set([...reviewed, ...pushed.states.keys()])]);
  if (reviewed.length) {
    const history = await loadHistory(client, studentId, reviewed, pushed.reviews);
    const retentionOf = await loadRetention(client, studentId, reviewed);
    if (results.length) await logResults(client, studentId, results, history, states, retentionOf);
    const next = new Map<number, CardMemory>();
    const leeches: number[] = [];
    for (const [cardId, reviews] of history) {
      const before = states.get(cardId) ?? null;
      const after = replay(before, reviews, retentionOf(cardId));
      next.set(cardId, after);
      if (after.lapses >= LEECH_LAPSES && !before?.isLeech) leeches.push(cardId);
    }
    await saveStates(client, studentId, next);
    if (leeches.length) await alertAuthors(client, studentId, leeches);
    next.forEach((memory, cardId) => states.set(cardId, memory));
  }
  const conflicts = new Set<number>();
  for (const [cardId, { changeId, payload }] of pushed.states) {
    const state = states.get(cardId);
    if (!state || !sameProgress(state, uploadedProgress(payload))) conflicts.add(changeId);
  }
  return conflicts;
}
