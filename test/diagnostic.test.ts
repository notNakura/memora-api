// The diagnostic of a deck (RF-10, CU-09): who gets it, what an attempt leaves in the cards, and what an edit does to it.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMissingDiagnostics } from '../src/assessments/diagnostic.js';
import { applyLogged, type LoggedReview, replay } from '../src/sync/replay.js';
import { type CardMemory, NEW_CARD } from '../src/sync/fsrs.js';
import { ASSESSMENTS, inHours, type Row, setupAssessments, stored } from './fixtures/assessments.js';
import { answersOf, attemptChanges, phoneOf } from './fixtures/attempts.js';

const DECKS = '/institutions/1/decks';
const TAKEN = 'Ese intento ya se había registrado.';

let t: Awaited<ReturnType<typeof setupAssessments>>;
let phone: ReturnType<typeof phoneOf>;

/** The diagnostic of a deck as a phone downloads it, or undefined. */
const received = async (token: string, deckId: number): Promise<Row | undefined> => {
  const tables = await t.pull(token);
  const [row, ...others] = tables.assessment.filter((a) => a.type === 'diagnostic' && a.deck_id === deckId);
  expect(others).toEqual([]);
  if (!row) return undefined;
  const questions = tables.question.filter((q) => q.assessment_id === row.assessment_id).sort((a, b) => a.position - b.position);
  return {
    ...{ row, assessmentId: row.assessment_id },
    questions: questions.map((q) => ({
      ...{ questionId: q.question_id, position: q.position, cardId: q.card_id, reviewCardId: q.review_card_id },
      card: tables.card.find((c) => c.card_id === q.card_id),
      options: tables.card_option.filter((o) => o.card_id === q.card_id).map((o) => ({ optionId: o.option_id, text: o.text, isCorrect: o.is_correct })),
    })),
  };
};
const statesOf = async (studentId: number, deckId: number) =>
  t.query(
    `SELECT x.card_id AS "cardId", x.status, x.stability::float8, x.difficulty::float8, x.lapses, x.avg_response_ms AS average,
            to_jsonb(x.last_review_at) AS last, extract(epoch FROM x.due_at - x.last_review_at)::int / 86400.0 AS days
       FROM card_state x JOIN card USING (card_id) WHERE student_id = $1 AND deck_id = $2 AND x.status <> 'new'`,
    [studentId, deckId],
  );
const edit = async (deckId: number, body: object) => {
  const res = await t.send('patch', `${DECKS}/${deckId}`, t.maria, body);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.deck as Row;
};
const inputOf = ({ cardId, type, front, back, unitId, options }: Row) => ({ cardId, type, front, back, unitId, options: options.map(({ text, isCorrect }: Row) => ({ text, isCorrect })) });

beforeAll(async () => {
  t = await setupAssessments();
  phone = phoneOf(t);
});
afterAll(() => t.close());

describe('the sample', () => {
  it('has up to 10 cards with options, from every unit, and nothing with fewer than 5', async () => {
    const [large, five, four] = [await t.createDeck([10, 2, 2]), await t.createDeck([5]), await t.createDeck([4])];
    const { questions, row } = (await received(t.luis, large.deckId))!;
    expect(row).toMatchObject({ section_id: null, status: 'published', updates_cards: true, creates_plan: false, allows_retake: false, show_grade: false });
    expect(questions).toHaveLength(10);
    const units = questions.map((q: Row) => q.card.unit_id);
    expect([1, 2, 3].map((id) => units.filter((u: number) => u === id).length)).toEqual([6, 2, 2]);
    for (const q of questions) {
      expect(q.card.type).toBe('basic');
      expect(q.options.map((o: Row) => o.isCorrect).sort()).toEqual([false, false, false, true]);
    }
    expect((await received(t.luis, five.deckId))!.questions).toHaveLength(5);
    expect(await received(t.luis, four.deckId)).toBeUndefined();
  });

  it('reaches only who can see the deck: a copy is private and has its own', async () => {
    const { deckId } = await t.createDeck();
    for (const token of [t.ricardo, t.outsider]) expect(await received(token, deckId)).toBeUndefined();
    const res = await t.send('post', `${DECKS}/${deckId}/copy`, t.luis);
    expect(res.status).toBe(201);
    const copy = res.body.deck.deckId;
    const own = (await received(t.luis, copy))!;
    expect(own.questions).toHaveLength(10);
    expect(own.questions.every((q: Row) => q.card.deck_id === copy)).toBe(true);
    for (const token of [t.maria, t.carla]) expect(await received(token, copy)).toBeUndefined();
    expect(await phone.present(t.carla, own, { answers: answersOf(3, true) })).toBe('Ese mazo ya no está disponible para ti.');
  });

  it('is made for the decks saved before it existed, once', async () => {
    const { deckId } = await t.createDeck();
    await t.createDeck([3]);
    await t.query(`DELETE FROM question WHERE assessment_id IN (SELECT assessment_id FROM assessment WHERE deck_id = $1)`, [deckId]);
    await t.query('DELETE FROM assessment WHERE deck_id = $1', [deckId]);
    await t.query('DELETE FROM card_option WHERE card_id IN (SELECT card_id FROM card WHERE deck_id = $1)', [deckId]); // older than the options
    expect(await createMissingDiagnostics(t.ctx.pool)).toBe(1);
    expect((await received(t.luis, deckId))!.questions).toHaveLength(10);
    expect(await createMissingDiagnostics(t.ctx.pool)).toBe(0);
  });
});

describe('an attempt', () => {
  it('leaves the right cards in review and every other one new', async () => {
    const { deckId } = await t.createDeck();
    const exam = (await received(t.luis, deckId))!;
    const [streak] = await t.query('SELECT * FROM streak WHERE student_id = 3');
    const [notices] = await t.query('SELECT count(*) FROM notification');
    const finishedAt = inHours(-1);
    // 4 is wrong, 5 is "No lo sé todavía" and the rest were left without an answer.
    const answers = { 1: true, 2: true, 3: true, 4: false, 5: null };
    expect(await phone.present(t.luis, exam, { answers, startedAt: inHours(-2), finishedAt, timeMs: 7000 })).toBe('applied');

    const states = await statesOf(3, deckId);
    expect(states.map((s) => s.cardId).sort()).toEqual(exam.questions.slice(0, 3).map((q: Row) => q.cardId).sort());
    for (const s of states) {
      expect(s).toMatchObject({ status: 'review', stability: 3.17, difficulty: 5.28, lapses: 0, average: 7000 });
      expect([s.last, Number(s.days)]).toEqual([stored(finishedAt), 3]);
    }
    const log = await t.query('SELECT source, rating, card_id FROM review_log JOIN attempt USING (attempt_id) WHERE assessment_id = $1', [exam.assessmentId]);
    expect(log.map((r) => [r.source, r.rating])).toEqual(Array(3).fill(['diagnostic', 3]));

    const [attempt] = await phone.pulled(t.luis, exam.assessmentId);
    expect(attempt).toMatchObject({ mastery_pct: 30, grade: null });
    expect((await t.pull(t.luis)).reinforcement_plan.filter((p) => p.attempt_id === attempt.attempt_id)).toEqual([]);
    expect(await t.query('SELECT * FROM streak WHERE student_id = 3')).toEqual([streak]);
    expect(await t.query('SELECT count(*) FROM notification')).toEqual([notices]);
    const listed = (await t.send('get', ASSESSMENTS, t.maria)).body.assessments;
    expect(listed.map((a: Row) => a.assessmentId)).not.toContain(exam.assessmentId);
    expect((await t.send('get', `${ASSESSMENTS}/${exam.assessmentId}/grades`, t.maria)).status).toBe(404);
  });

  it('comes back sooner in exam mode, like any review', async () => {
    const { deckId } = await t.createDeck();
    await t.query('UPDATE deck_assignment SET exam_date = CURRENT_DATE + 5 WHERE deck_id = $1', [deckId]);
    const exam = (await received(t.luis, deckId))!;
    await phone.present(t.luis, exam, { answers: { 1: true } });
    const [state] = await statesOf(3, deckId);
    expect(Number(state.days)).toBe(1);
  });

  it('is only one per deck, and still arrives with its questions', async () => {
    const { deckId } = await t.createDeck();
    const exam = (await received(t.luis, deckId))!;
    expect(await phone.present(t.luis, exam, { answers: { 1: true }, finishedAt: null })).toBe('applied');
    expect((await received(t.luis, deckId))!.questions).toEqual(exam.questions);
    for (const number of [1, 2]) expect((await phone.push(t.luis, attemptChanges(exam, { number })))[0].reason).toBe(TAKEN);
    expect(await statesOf(3, deckId)).toEqual([]); // it counts when it ends
  });

  it('is not offered to who already studied the deck, but one started offline counts', async () => {
    const { deckId } = await t.createDeck();
    const exam = (await received(t.luis, deckId))!;
    const { cardId } = exam.questions[0];
    const at = inHours(-3);
    const failed = {
      ...{ review_id: randomUUID(), card_id: cardId, occurred_at: at, source: 'review', rating: 1, applied_rating: 1 },
      ...{ response_time_ms: 5000, elapsed_days: 0, new_stability: 0.4, new_difficulty: 7.19 },
    };
    await phone.push(t.luis, [{ table: 'review_log', op: 'insert', recordId: failed.review_id, payload: failed }]);
    expect(await received(t.luis, deckId)).toBeUndefined();
    expect(await received(t.carla, deckId)).toBeDefined();
    const [before] = await statesOf(3, deckId);
    expect(await phone.present(t.luis, exam, { answers: { 1: false, 2: true } })).toBe('applied');
    const states = await statesOf(3, deckId);
    expect(states).toHaveLength(2);
    expect(states.find((s) => s.cardId === cardId)).toEqual(before); // a wrong answer does not take progress away
  });
});

describe('an edit of the deck', () => {
  it('gives a new sample to who has not started, and the old one still works for who was answering it offline', async () => {
    const deck = await t.createDeck([5]);
    const old = (await received(t.luis, deck.deckId))!;
    const [fixed, deleted] = old.questions.map((q: Row) => deck.cards.find((c: Row) => c.cardId === q.cardId));
    // Its answer was one of the wrong options: it is corrected in place, but not in the question somebody is answering.
    const wrong = fixed.options.find((o: Row) => !o.isCorrect);
    const options = inputOf(fixed).options.map((o: Row) => ({ ...o, isCorrect: o.text === wrong.text }));
    const corrected = { ...inputOf(fixed), options };
    const extra = { type: 'basic', front: 'Nueva', back: 'Otra', unitId: 2 };
    await edit(deck.deckId, { cards: [corrected, extra], deletedCardIds: [deleted.cardId] });

    const next = (await received(t.carla, deck.deckId))!;
    expect(next.assessmentId).not.toBe(old.assessmentId);
    expect(next.questions).toHaveLength(5);
    expect(next.questions.every((q: Row) => q.card.is_active && q.reviewCardId === q.cardId)).toBe(true);
    expect(next.questions.find((q: Row) => q.cardId === fixed.cardId).options.find((o: Row) => o.isCorrect)).toEqual({ ...wrong, isCorrect: true });

    expect(await phone.present(t.luis, old, { answers: answersOf(3, true) })).toBe('applied');
    const kept = (await received(t.luis, deck.deckId))!;
    expect(kept.assessmentId).toBe(old.assessmentId);
    expect(kept.questions[0]).toMatchObject({ reviewCardId: fixed.cardId, card: { front: fixed.front, is_active: false } });
    expect(inputOf({ options: kept.questions[0].options }).options).toEqual(inputOf(fixed).options);
    expect((await statesOf(3, deck.deckId)).map((s) => s.cardId)).toContain(fixed.cardId);
    expect(await phone.present(t.luis, next, { answers: answersOf(3, true) })).toBe(TAKEN);

    // The right answers of the question he saw, with the option ids he had.
    const attempt = await phone.pulled(t.luis, old.assessmentId);
    expect(attempt).toMatchObject([{ mastery_pct: 60 }]);
    const log = (await t.send('get', '/admin/institutions/1/audit', await t.tokenOf(1))).body.entries as Row[];
    expect(log.map((e) => e.action)).toContain('card_deleted');
    expect(log.map((e) => e.action)).not.toContain('card_kept');
    // It stays as it is after another edit.
    await edit(deck.deckId, { cards: [{ ...corrected, front: 'Otra vez' }] });
    expect(await phone.pulled(t.luis, old.assessmentId)).toEqual(attempt);
  });

  it('lets the author take the options away from a card somebody already answered, whose answers stay as they were', async () => {
    const deck = await t.createDeck([7]);
    const sample = (await received(t.luis, deck.deckId))!;
    expect(await phone.present(t.luis, sample, { answers: answersOf(7, true, { 2: false, 4: null }) })).toBe('applied');
    const answers = () =>
      t.query(
        `SELECT q.position, o.text, o.is_correct, o.card_id = q.card_id AS "ofItsCard" FROM answer a JOIN question q USING (question_id)
           LEFT JOIN card_option o ON o.option_id = a.selected_option_id WHERE q.assessment_id = $1 ORDER BY q.position`,
        [sample.assessmentId],
      );
    const before = await answers();
    expect(before.map((a) => a.is_correct)).toEqual([true, false, true, null, true, true, true]);
    const inputs = sample.questions.map((q: Row) => inputOf(deck.cards.find((c: Row) => c.cardId === q.cardId)));
    const bare = (card: Row, changes: object) => ({ ...card, options: [], ...changes });
    await edit(deck.deckId, {
      cards: [
        bare(inputs[0], { type: 'ordering', back: 'Uno|Dos' }), // answered right
        bare(inputs[1], { type: 'ordering', back: 'Uno|Dos' }), // answered wrong
        bare(inputs[2], { back: 'x'.repeat(300) }), // too long to be an option
      ],
    });
    expect(await answers()).toEqual(before);
    expect(await phone.pulled(t.luis, sample.assessmentId)).toMatchObject([{ mastery_pct: 71.43 }]);
  });

  it('keeps the sample when its cards did not change, and takes it away with too few cards', async () => {
    const deck = await t.createDeck([5]);
    const before = (await received(t.luis, deck.deckId))!;
    await edit(deck.deckId, { name: 'Otro nombre', cards: [inputOf(deck.cards[0])] });
    expect((await received(t.luis, deck.deckId))!.assessmentId).toBe(before.assessmentId);
    await edit(deck.deckId, { deletedCardIds: [deck.cards[0].cardId] });
    expect(await received(t.luis, deck.deckId)).toBeUndefined();
  });

  it('does not show to whoever sees the deck later what it had while it was private', async () => {
    const deck = await t.createDeck([6], false);
    await edit(deck.deckId, { visibility: 'private' });
    const old = (await received(t.maria, deck.deckId))!;
    const started = attemptChanges(old, { answers: { 1: true }, finishedAt: null });
    await phone.push(t.maria, started);
    await edit(deck.deckId, { deletedCardIds: [old.questions[0].cardId], visibility: 'section' });
    await t.query('INSERT INTO deck_assignment (deck_id, section_id) VALUES ($1, 1)', [deck.deckId]);
    expect(await phone.present(t.luis, old, { answers: { 1: true } })).toBe('No tienes acceso a esa evaluación.');
    expect((await received(t.luis, deck.deckId))!.assessmentId).not.toBe(old.assessmentId);
    // Who had started it finishes it, as it was.
    const second = deck.cards.find((c: Row) => c.cardId === old.questions[1].cardId);
    await edit(deck.deckId, { cards: [{ ...inputOf(second), front: 'Corregida' }] });
    const kept = (await received(t.maria, deck.deckId))!;
    expect([kept.assessmentId, kept.questions[1].card.front]).toEqual([old.assessmentId, second.front]);
    const end = { attempt_id: started[0].recordId, finished_at: inHours(0) };
    expect(await phone.push(t.maria, [{ table: 'attempt', op: 'update', recordId: end.attempt_id, payload: end }])).toMatchObject([{ status: 'applied' }]);
  });

  it('stops asking a card the moderation hides', async () => {
    const deck = await t.createDeck([6]);
    const admin = await t.tokenOf(1);
    const { cardId } = deck.cards[0];
    const hide = await t.send('post', `/admin/institutions/1/moderation/cards/${cardId}/hide`, admin);
    expect(hide.status).toBe(200);
    const cardsOf = async () => (await received(t.luis, deck.deckId))!.questions.map((q: Row) => q.cardId);
    expect(await cardsOf()).toHaveLength(5);
    expect(await cardsOf()).not.toContain(cardId);
    expect((await t.send('post', `/admin/institutions/1/moderation/cards/${cardId}/restore`, admin)).status).toBe(200);
    expect(await cardsOf()).toContain(cardId);
  });
});

describe('the memory of a card', () => {
  const at = new Date('2026-12-01T15:00:00.000Z');
  const right = { source: 'diagnostic', rating: 3, responseTimeMs: 9000, at } as const;

  it('starts in review with the stability of a first Good', () => {
    const { memory, intervalDays, retrievability } = applyLogged(NEW_CARD, right, () => 0.9);
    expect(memory).toMatchObject({ status: 'review', stability: 3.17, difficulty: 5.28, format: 'choice', avgResponseMs: 9000, lapses: 0 });
    expect({ intervalDays, retrievability, dueAt: memory.dueAt }).toEqual({ intervalDays: 3, retrievability: null, dueAt: new Date('2026-12-04T15:00:00.000Z') });
    expect(applyLogged(NEW_CARD, { ...right, source: 'assessment' }, () => 0.9).memory.status).toBe('learning');
  });

  it('is the same whatever the order in which the phones send their reviews', () => {
    const logged = (over: Partial<LoggedReview>, before: CardMemory): LoggedReview => {
      const review = { ...right, ...over };
      const { memory, appliedRating, elapsedDays, retrievability } = applyLogged(before, review, () => 0.9);
      const values = { newStability: memory.stability!, newDifficulty: memory.difficulty!, hadMemory: retrievability !== null };
      return { ...review, appliedRating, elapsedDays, ...values, added: false };
    };
    const first = logged({}, NEW_CARD);
    const memory = replay(null, [{ ...first, added: true }], () => 0.9);
    const second = logged({ source: 'review', at: new Date('2026-12-04T15:00:00.000Z') }, memory);
    const inOrder = replay(memory, [first, { ...second, added: true }], () => 0.9);
    const late = replay(replay(null, [{ ...second, added: true }], () => 0.9), [{ ...first, added: true }, second], () => 0.9);
    expect(inOrder.status).toBe('review');
    expect(late).toEqual(inOrder);
  });
});
