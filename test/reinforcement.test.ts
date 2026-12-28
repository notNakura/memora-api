// What a graded attempt changes: the student's cards, the reinforcement plan and the second attempt (RF-19, RF-20, RF-32).
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyReview, type CardMemory, NEW_CARD, type Rating } from '../src/sync/fsrs.js';
import { inHours, type Row, setupAssessments } from './fixtures/assessments.js';
import { answersOf, attemptChanges, type Change, phoneOf } from './fixtures/attempts.js';

const NO_RETAKE = 'Todavía no tienes un segundo intento en esta evaluación.';
let t: Awaited<ReturnType<typeof setupAssessments>>;
let phone: ReturnType<typeof phoneOf>;
const LUIS = 3;

beforeAll(async () => {
  t = await setupAssessments();
  phone = phoneOf(t);
});
afterAll(() => t.close());

/** A published assessment over a new deck, so no other test has touched its cards. */
const publish = async (body: object = {}) => phone.publish((await t.createDeck()).deckId, { questionCount: 6, ...body });
const cardOf = (exam: Row, position: number): number => exam.questions.find((q: Row) => q.position === position).cardId;

/** The memory of one card on a phone, with the same rules (memora-app/src/services/review). */
function memoryOn(cardId: number, studentId = LUIS) {
  let memory: CardMemory = NEW_CARD;
  const next = (rating: Rating, at: string, responseTimeMs: number) => {
    const result = applyReview(memory, { rating, responseTimeMs, at: new Date(at), retention: 0.9 });
    memory = result.memory;
    return result;
  };
  return {
    get: () => memory,
    review(rating: Rating, at: string, source = 'review', responseTimeMs = 4000): Change {
      const r = next(rating, at, responseTimeMs);
      const payload = {
        ...{ review_id: randomUUID(), student_id: studentId, card_id: cardId, occurred_at: at, source, rating },
        ...{ applied_rating: r.appliedRating, response_time_ms: responseTimeMs, elapsed_days: r.elapsedDays },
        ...{ retrievability: r.retrievability, new_stability: r.memory.stability, new_difficulty: r.memory.difficulty },
      };
      return { table: 'review_log', op: 'insert', recordId: payload.review_id, payload };
    },
    /** Right is Good and wrong is Again: the time of an exam neither corrects the rating nor moves the average. */
    exam: (right: boolean, at: string, timeMs = 4000) => next(right ? 3 : 1, at, memory.avgResponseMs ?? timeMs),
  };
}
const stateOf = async (cardId: number, studentId = LUIS) =>
  (
    await t.query(
      `SELECT status, stability::float8, difficulty::float8, lapses, avg_response_ms AS "avgResponseMs", is_leech AS "isLeech", format,
              to_char(last_review_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "lastReviewAt", to_char(due_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "dueAt"
         FROM card_state WHERE student_id = $1 AND card_id = $2`,
      [studentId, cardId],
    )
  )[0];
const plain = (memory: CardMemory) => JSON.parse(JSON.stringify(memory));
const logOf = (cardId: number, studentId = LUIS) =>
  t.query('SELECT source, rating, applied_rating, attempt_id FROM review_log WHERE card_id = $1 AND student_id = $2 ORDER BY occurred_at', [cardId, studentId]);
const applied = async (token: string, changes: Change[]) =>
  expect([...new Set((await phone.push(token, changes)).map((r) => r.reason ?? r.status))]).toEqual(['applied']);

describe('the cards of the student', () => {
  it('count a right answer as Good and take a failed card back to learning, as on the phone', async () => {
    const exam = await publish();
    const [right, wrong, unanswered] = [1, 2, 3].map((p) => memoryOn(cardOf(exam, p)));
    const before = [right, wrong].flatMap((c) => [c.review(4, inHours(-90)), c.review(3, inHours(-50))]);
    // More than twice the average: in a review it would be a Hard.
    const attempt = attemptChanges(exam, { startedAt: inHours(-1), finishedAt: inHours(-0.5), timeMs: 40_000, answers: { 1: true, 2: false, 4: true } });
    const end = attempt.at(-1)!.payload.finished_at;
    right.exam(true, end);
    wrong.exam(false, end);
    unanswered.exam(false, end, 30_000);
    // Everything offline: the reviews before, the attempt and one more review after it.
    await applied(t.luis, [...before, ...attempt, wrong.review(3, inHours(-0.1))]);

    expect(await stateOf(cardOf(exam, 1))).toEqual(plain(right.get()));
    expect(await stateOf(cardOf(exam, 2))).toEqual(plain(wrong.get()));
    expect(await stateOf(cardOf(exam, 3))).toEqual(plain(unanswered.get()));
    expect(right.get()).toMatchObject({ status: 'review', lapses: 0, avgResponseMs: 4000 });
    expect(unanswered.get()).toMatchObject({ status: 'learning', lapses: 1 });
    const attemptId = attempt[0].recordId;
    expect((await logOf(cardOf(exam, 1))).at(-1)).toEqual({ source: 'assessment', rating: 3, applied_rating: 3, attempt_id: attemptId });
    expect((await logOf(cardOf(exam, 2)))[2]).toEqual({ source: 'assessment', rating: 1, applied_rating: 1, attempt_id: attemptId });
  });

  it('count once when it arrives again, when the phone also sends its reviews and states, or from a second phone', async () => {
    const exam = await publish();
    const cardId = cardOf(exam, 1);
    const attempt = attemptChanges(exam, { answers: answersOf(6, true) });
    const own = memoryOn(cardId);
    const review = own.review(3, attempt.at(-1)!.payload.finished_at, 'assessment');
    review.payload.attempt_id = attempt[0].recordId;
    const { status, stability, difficulty, lastReviewAt, dueAt } = own.get();
    const state = { student_id: LUIS, card_id: cardId, status, stability, difficulty, last_review_at: lastReviewAt, due_at: dueAt, lapses: 0, avg_response_ms: 4000 };
    const extra = [review, { table: 'card_state', op: 'insert', recordId: `3:${cardId}`, payload: state }];
    const [start, ...rest] = attempt;
    expect((await phone.push(t.luis, [start, ...extra, ...rest])).map((r) => r.status)[1]).toBe('duplicate');
    const once = [await stateOf(cardId), await logOf(cardId)];
    expect(once[0]).toEqual(plain(own.get()));
    expect(once[1]).toHaveLength(1);
    await phone.push(t.luis, [...attempt, ...extra]);
    expect((await phone.push(t.luis, attemptChanges(exam, { answers: answersOf(6, false) })))[0].reason).toBe('Ese intento ya se había registrado.');
    expect([await stateOf(cardId), await logOf(cardId)]).toEqual(once);
    // Nor the reviews of an attempt that is not theirs or was not accepted.
    expect((await phone.push(t.carla, [{ ...review, payload: { ...review.payload, student_id: 4 } }]))[0].status).toBe('rejected');
  });

  it('combine in chronological order with the reviews another phone had already sent', async () => {
    const exam = await publish();
    const cardId = cardOf(exam, 1);
    const [real, other] = [memoryOn(cardId), memoryOn(cardId)];
    await applied(t.luis, [other.review(3, inHours(-60)), other.review(3, inHours(-1))]);
    real.review(3, inHours(-60));
    const attempt = attemptChanges(exam, { startedAt: inHours(-3), finishedAt: inHours(-2), answers: { 1: false } });
    real.exam(false, attempt.at(-1)!.payload.finished_at);
    await applied(t.luis, attempt);
    const last = (await t.query(`SELECT to_char(max(occurred_at), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at FROM review_log WHERE card_id = $1`, [cardId]))[0].at;
    real.review(3, last);
    expect(await stateOf(cardId)).toMatchObject({ lapses: 1, stability: real.get().stability, difficulty: real.get().difficulty });
  });

  it('stay as they were when the assessment does not update them', async () => {
    const exam = await publish({ updatesCards: false });
    await applied(t.luis, attemptChanges(exam, { answers: answersOf(6, false) }));
    expect(await stateOf(cardOf(exam, 1))).toBeUndefined();
    expect(await logOf(cardOf(exam, 1))).toEqual([]);
  });
});

describe('the reinforcement plan', () => {
  const planOf = async (token: string, assessmentId: number) => {
    const tables = await t.pull(token);
    const attempts = tables.attempt.filter((a) => a.assessment_id === assessmentId).map((a) => a.attempt_id);
    const plans = tables.reinforcement_plan.filter((p) => attempts.includes(p.attempt_id));
    return plans.map((p) => ({ ...p, cards: tables.plan_card.filter((c) => c.plan_id === p.plan_id).sort((a, b) => a.day - b.day || a.card_id - b.card_id) }) as Row);
  };

  it('has the failed cards in 3 days, only once and only below the minimum', async () => {
    const exam = await publish({ questionCount: 8 });
    const attempt = attemptChanges(exam, { answers: answersOf(8, false, { 1: true, 2: true }) });
    await phone.push(t.luis, attempt);
    await phone.push(t.luis, attempt);
    const [plan, ...others] = await planOf(t.luis, exam.assessmentId);
    expect(others).toEqual([]);
    expect(plan).toMatchObject({ days: 3, is_completed: false });
    const days = [3, 4, 5, 6, 7, 8].map((p, i) => ({ card_id: cardOf(exam, p), day: Math.floor(i / 2) + 1 }));
    expect(plan.cards).toEqual(days.map((d) => expect.objectContaining({ ...d, is_completed: false })));

    await phone.present(t.carla, exam, { answers: answersOf(8, true, { 8: false }) }); // 87.5 %
    expect(await planOf(t.carla, exam.assessmentId)).toEqual([]);
    const without = await publish({ createsPlan: false });
    await phone.present(t.luis, without);
    expect(await planOf(t.luis, without.assessmentId)).toEqual([]);
  });

  it('advances with its own reviews and is complete with the last one, which opens the second attempt', async () => {
    const exam = await publish();
    await phone.present(t.luis, exam, { startedAt: inHours(-3), answers: answersOf(6, true, { 5: false, 6: false }) });
    const [first, second] = [memoryOn(cardOf(exam, 5)), memoryOn(cardOf(exam, 6))];
    const done = async () => (await planOf(t.luis, exam.assessmentId)).map((p) => [p.is_completed, ...p.cards.map((c: Row) => c.is_completed)]);
    // Neither a review of the day, nor one before the attempt, nor one that failed.
    await applied(t.luis, [first.review(3, inHours(-4), 'reinforcement'), first.review(3, inHours(-2)), first.review(1, inHours(-1.9), 'reinforcement')]);
    expect(await done()).toEqual([[false, false, false]]);
    await applied(t.luis, [first.review(2, inHours(-1.8), 'reinforcement')]);
    expect(await done()).toEqual([[false, true, false]]);
    expect(await phone.present(t.luis, exam, { number: 2 })).toBe(NO_RETAKE);
    await applied(t.carla, [memoryOn(cardOf(exam, 6), 4).review(3, inHours(-1), 'reinforcement')]); // Carla's does not count for Luis
    expect(await done()).toEqual([[false, true, false]]);
    await applied(t.luis, [second.review(3, inHours(-1), 'reinforcement')]);
    expect(await done()).toEqual([[true, true, true]]);
    expect(await phone.present(t.luis, exam, { number: 2, answers: answersOf(6, true) })).toBe('applied');
  });

  it('can be made and completed offline, with the second attempt, in a single sync', async () => {
    const exam = await publish();
    const retake = attemptChanges(exam, { number: 2, answers: answersOf(6, true) });
    const plan = memoryOn(cardOf(exam, 6));
    await applied(t.luis, [
      ...attemptChanges(exam, { startedAt: inHours(-3), answers: answersOf(3, true) }),
      ...[4, 5].map((p) => memoryOn(cardOf(exam, p)).review(3, inHours(-2), 'reinforcement')),
      plan.review(3, inHours(-1), 'reinforcement'),
      ...retake,
    ]);
    expect((await planOf(t.luis, exam.assessmentId)).map((p) => p.is_completed)).toEqual([true]);
    expect((await phone.pulled(t.luis, exam.assessmentId)).map((a) => a.mastery_pct)).toEqual([50, 100]);
    expect((await logOf(cardOf(exam, 6))).map((r) => [r.source, r.rating])).toEqual([['assessment', 1], ['reinforcement', 3], ['assessment', 3]]);
  });

  it('does not wait for a card its author deleted', async () => {
    const exam = await publish();
    await phone.present(t.luis, exam, { startedAt: inHours(-3), answers: answersOf(4, true) });
    await t.send('patch', `/institutions/1/decks/${exam.deckId}`, t.maria, { deletedCardIds: [cardOf(exam, 6)] });
    await applied(t.luis, [memoryOn(cardOf(exam, 5)).review(3, inHours(-1), 'reinforcement')]);
    expect(await phone.present(t.luis, exam, { number: 2 })).toBe('applied');
    // Carla fails later: that card is no longer in her plan.
    await phone.present(t.carla, exam, { answers: answersOf(4, true) });
    expect((await planOf(t.carla, exam.assessmentId))[0].cards.map((c: Row) => c.card_id)).toEqual([cardOf(exam, 5)]);
  });
});
