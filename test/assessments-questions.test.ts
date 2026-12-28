// Review of the questions of a draft (screen 31, CU-12 step 8, RF-40). People: test/fixtures/assessments.ts.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ASSESSMENTS, type Row, setupAssessments } from './fixtures/assessments.js';

let t: Awaited<ReturnType<typeof setupAssessments>>;
let deck: Row;
let draft: Row;
const call = (method: Parameters<typeof t.send>[0], path: string, body?: object, token = t.maria) =>
  t.send(method, `${ASSESSMENTS}/${draft.assessmentId}/${path}`, token, body);
const ids = (assessment: Row) => assessment.questions.map((q: Row) => q.questionId);
const cardIds = (list: Row[]) => list.map((c) => c.cardId);
const reload = async () => (await t.send('get', `${ASSESSMENTS}/${draft.assessmentId}`, t.maria)).body.assessment as Row;

beforeAll(async () => {
  t = await setupAssessments();
  deck = await t.createDeck();
});
beforeEach(async () => {
  draft = await t.createDraft(deck.deckId);
});
afterAll(() => t.close());

it('edits the wording without touching the card, and goes back to it', async () => {
  const [, second] = draft.questions;
  const cards = () => t.query('SELECT * FROM card ORDER BY card_id');
  const before = await cards();
  const edited = await call('patch', `questions/${second.questionId}`, { prompt: '  ¿Otra redacción?  ' });
  expect(edited.body.assessment.questions[1]).toEqual({ ...second, prompt: '¿Otra redacción?', isPromptEdited: true });
  expect(await cards()).toEqual(before);
  for (const prompt of [null, second.cardFront]) {
    await call('patch', `questions/${second.questionId}`, { prompt: 'Otra' });
    expect((await call('patch', `questions/${second.questionId}`, { prompt })).body.assessment).toEqual(draft);
  }
  for (const prompt of ['', ' ', undefined, 'a\0b', 'x'.repeat(2001)]) {
    expect((await call('patch', `questions/${second.questionId}`, { prompt })).body.error.fields).toHaveProperty('prompt');
  }
});

it('reorders the questions, only with the whole list', async () => {
  const order = ids(draft).reverse();
  const res = await call('put', 'questions/order', { questionIds: order });
  expect(ids(res.body.assessment)).toEqual(order);
  expect(res.body.assessment.questions.map((q: Row) => q.position)).toEqual([1, 2, 3, 4, 5, 6]);
  for (const questionIds of [order.slice(1), [...order, 1], [...order.slice(1), 1], [...order.slice(1), order[1]], []]) {
    expect((await call('put', 'questions/order', { questionIds })).body.error.fields).toHaveProperty('questionIds');
  }
  expect(ids(await reload())).toEqual(order);
});

it('removes questions and adds others of the deck at the end', async () => {
  const [first, ...rest] = ids(draft);
  const removed = await call('delete', `questions/${first}`);
  expect(ids(removed.body.assessment)).toEqual(rest);
  expect(removed.body.assessment.questions.map((q: Row) => q.position)).toEqual([1, 2, 3, 4, 5]);
  expect((await call('delete', `questions/${first}`)).body.error.code).toBe('QUESTION_NOT_FOUND');

  const { cards } = (await call('get', 'available-cards')).body;
  expect(cards).toHaveLength(7); // 12 that can be a question, 5 already in
  expect(cards).toContainEqual({ cardId: draft.questions[0].cardId, unitId: 1, front: draft.questions[0].cardFront, back: expect.any(String) });
  const added = await call('post', 'questions', { cardIds: [cards[3].cardId, cards[0].cardId] });
  expect(added.status).toBe(201);
  expect(cardIds(added.body.assessment.questions).slice(5)).toEqual([cards[3].cardId, cards[0].cardId]);
  expect(added.body.assessment.questions.map((q: Row) => q.position)).toEqual([1, 2, 3, 4, 5, 6, 7]);

  // Already in, of another deck, to put in order, missing, and twice in the same request.
  const steps = deck.cards.find((c: Row) => c.type === 'ordering').cardId;
  for (const bad of [[cards[0].cardId], [cards[1].cardId, 1], [steps], [99999], [cards[1].cardId, cards[1].cardId], []]) {
    expect((await call('post', 'questions', { cardIds: bad })).body.error.fields).toHaveProperty('cardIds');
  }
  expect((await reload()).questionCount).toBe(7);
});

it('marks a question whose card its author deleted', async () => {
  const own = await t.createDeck([5, 0, 0]);
  draft = await t.createDraft(own.deckId, { questionCount: 5 });
  const [{ cardId }] = draft.questions;
  const patch = await t.send('patch', `/institutions/1/decks/${own.deckId}`, t.maria, { deletedCardIds: [cardId] });
  expect(patch.status).toBe(200);
  expect((await reload()).questions.map((q: Row) => q.isUsable)).toEqual([false, true, true, true, true]);
});

it('neither shows nor adds cards of a deck that is no longer assigned to the section', async () => {
  const own = await t.createDeck([6, 0, 0]);
  draft = await t.createDraft(own.deckId, { questionCount: 4 });
  const { cards } = (await call('get', 'available-cards')).body;
  await t.query('DELETE FROM deck_assignment WHERE deck_id = $1', [own.deckId]);
  expect((await call('post', 'questions', { cardIds: [cards[0].cardId] })).body.error.code).toBe('DECK_NOT_ASSIGNED');
  expect((await call('get', 'available-cards')).body.error.code).toBe('DECK_NOT_ASSIGNED');
});

describe('permissions', () => {
  const attempts = (token: string, assessmentId: number, institutionId = 1) => {
    const path = `/institutions/${institutionId}/assessments/${assessmentId}`;
    const question = `${path}/questions/${draft.questions[0].questionId}`;
    return [
      t.send('get', `${path}/available-cards`, token),
      t.send('post', `${path}/questions`, token, { cardIds: [1] }),
      t.send('put', `${path}/questions/order`, token, { questionIds: ids(draft).reverse() }),
      t.send('patch', question, token, { prompt: 'Ajena' }),
      t.send('delete', question, token),
    ];
  };
  const codes = async (...args: Parameters<typeof attempts>) =>
    [...new Set((await Promise.all(attempts(...args))).map((r) => r.body.error?.code))];

  it('belongs to the teacher of the section, inside the active institution', async () => {
    expect(await codes(t.colleague, draft.assessmentId)).toEqual(['ASSESSMENT_NOT_FOUND']);
    expect(await codes(t.outsider, draft.assessmentId, 2)).toEqual(['ASSESSMENT_NOT_FOUND']);
    expect(await codes(t.outsider, draft.assessmentId)).toEqual(['NOT_A_MEMBER']);
    expect(await codes(t.luis, draft.assessmentId)).toEqual(['ROLE_REQUIRED']);
    expect(await reload()).toEqual(draft);
  });

  it('does not reach a question through another assessment of the same teacher', async () => {
    const other = await t.createDraft(deck.deckId);
    const path = `${ASSESSMENTS}/${other.assessmentId}/questions/${draft.questions[0].questionId}`;
    expect((await t.send('patch', path, t.maria, { prompt: 'Ajena' })).body.error.code).toBe('QUESTION_NOT_FOUND');
    expect((await t.send('delete', path, t.maria)).body.error.code).toBe('QUESTION_NOT_FOUND');
    expect(await reload()).toEqual(draft);
  });
});
