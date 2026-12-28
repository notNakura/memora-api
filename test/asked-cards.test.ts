// Editing a card that an assessment asked: the question stays as it was, the card is corrected (follow-up of #19).
// People and sections: test/fixtures/assessments.ts.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ASSESSMENTS, inHours, type Row, setupAssessments } from './fixtures/assessments.js';
import { answersOf, attemptChanges, phoneOf } from './fixtures/attempts.js';

let t: Awaited<ReturnType<typeof setupAssessments>>;
let phone: ReturnType<typeof phoneOf>;
beforeAll(async () => {
  t = await setupAssessments();
  phone = phoneOf(t);
});
afterAll(() => t.close());

const publish = async (body: object = {}) => phone.publish((await t.createDeck()).deckId, body);
const detail = async (assessmentId: number) => (await t.send('get', `${ASSESSMENTS}/${assessmentId}`, t.maria)).body.assessment as Row;
/** Rewrites the card of a question, with new options unless they are given. */
const rewrite = async (exam: Row, position: number, more: object = {}) => {
  const { cardId, unitId } = exam.questions[position - 1];
  const options = ['Nueva', 'X', 'Y', 'Z'].map((text, i) => ({ text, isCorrect: i === 0 }));
  const card = { cardId, unitId, type: 'basic', front: 'Corregida', back: 'Nueva', options, ...more };
  return t.send('patch', `/institutions/1/decks/${exam.deckId}`, t.maria, { cards: [card] });
};
const progressOf = (cardId: number) =>
  t.query('SELECT student_id, lapses, stability::float8 FROM card_state WHERE card_id = $1 AND student_id IN (3, 4) ORDER BY student_id', [cardId]);

describe('a card asked in an assessment that opened', () => {
  it('is corrected for everyone, while the question keeps its text, its options and its grades', async () => {
    const exam = await publish();
    const offline = attemptChanges(exam, { startedAt: inHours(-1), answers: answersOf(6, true, { 1: false }) }); // Carla's, not sent yet
    await phone.present(t.luis, exam, { answers: answersOf(6, true) });
    const graded = await phone.pulled(t.luis, exam.assessmentId);

    const saved = await rewrite(exam, 1);
    expect(saved.status).toBe(200);
    const { cardId } = exam.questions[0];
    expect(saved.body.deck.cards.map((c: Row) => c.cardId)).toContain(cardId);
    expect(saved.body.deck.cards.find((c: Row) => c.cardId === cardId)).toMatchObject({ front: 'Corregida', version: 2 });
    expect(saved.body.deck.cards).toHaveLength(13); // the copy is not a card of the deck

    const [question, ...others] = (await detail(exam.assessmentId)).questions;
    expect(question).toEqual({ ...exam.questions[0], cardId: expect.any(Number), isUsable: true });
    expect(question.cardId).not.toBe(cardId);
    expect(others).toEqual(exam.questions.slice(1));
    expect(await phone.pulled(t.luis, exam.assessmentId)).toEqual(graded);

    // The attempt made offline over the old version is graded with it, and it counts for the card they go on studying.
    expect((await phone.push(t.carla, offline)).every((r) => r.status === 'applied')).toBe(true);
    expect((await phone.pulled(t.carla, exam.assessmentId))[0].mastery_pct).toBe(83.33);
    expect(await progressOf(cardId)).toMatchObject([{ student_id: 3, lapses: 0 }, { student_id: 4, lapses: 1 }]);
    expect(await progressOf(question.cardId)).toEqual([]);

    // A second edit does not touch the question again.
    await rewrite(exam, 1, { front: 'Otra vez' });
    expect((await detail(exam.assessmentId)).questions[0]).toEqual(question);
  });

  it('is the one the reinforcement plan asks to review', async () => {
    const exam = await publish();
    await rewrite(exam, 1);
    await phone.present(t.luis, exam, { answers: answersOf(6, true, { 1: false }) }); // 83.33 % of 80 %
    await phone.present(t.carla, exam, { answers: answersOf(6, true, { 1: false, 2: false }) });
    const cards = await t.query(
      `SELECT x.card_id FROM plan_card x JOIN reinforcement_plan USING (plan_id) JOIN attempt USING (attempt_id)
        WHERE assessment_id = $1 ORDER BY day`,
      [exam.assessmentId],
    );
    expect(cards.map((c) => c.card_id)).toEqual([exam.questions[0].cardId, exam.questions[1].cardId]);
  });

  it('reaches the phone of the section with both versions, and nobody else gets the old one', async () => {
    const exam = await publish();
    await t.query(`UPDATE deck SET visibility = 'institution' WHERE deck_id = $1`, [exam.deckId]);
    await t.query(
      `INSERT INTO deck_subscription (student_id, deck_id) SELECT user_id, $1 FROM membership WHERE institution_id = 1 AND role = 'teacher' AND status = 'active'
       ON CONFLICT DO NOTHING`,
      [exam.deckId],
    );
    await rewrite(exam, 1);
    const { cardId } = exam.questions[0];
    const of = async (token: string) => {
      const tables = await t.pull(token);
      const question = tables.question.find((q) => q.question_id === exam.questions[0].questionId);
      const copies = tables.card.filter((c) => c.deck_id === exam.deckId && !c.is_active);
      return { question, copies, options: tables.card_option.filter((o) => copies.some((c) => c.card_id === o.card_id)) };
    };
    const luis = await of(t.luis);
    expect(luis.question).toMatchObject({ card_id: luis.copies[0].card_id, review_card_id: cardId });
    expect(luis.options.map((o) => o.option_id).sort()).toEqual(exam.questions[0].options.map((o: Row) => o.optionId).sort());
    const colleague = await of(t.colleague); // studies the deck from another section
    expect((await t.pull(t.colleague)).card.some((c) => c.card_id === cardId)).toBe(true);
    expect(colleague).toEqual({ question: undefined, copies: [], options: [] });
  });
});

describe('the moderation', () => {
  it('never shows nor touches the copy of a question: its reports are about the card that is still in use', async () => {
    const exam = await publish();
    await rewrite(exam, 1);
    const { cardId } = exam.questions[0];
    const copyId = (await detail(exam.assessmentId)).questions[0].cardId;
    const payload = { card_id: copyId, reporter_id: 3, reason: 'inappropriate', reported_at: inHours(-1) };
    const report = { table: 'error_report', op: 'insert', recordId: '-1', payload };
    const [first] = await phone.push(t.luis, [report]);
    expect(first.status).toBe('applied');
    expect((await phone.push(t.luis, [report]))[0]).toEqual({ ...first, status: 'duplicate' });
    expect(await t.query('SELECT card_id FROM error_report WHERE card_id IN ($1, $2)', [cardId, copyId])).toEqual([{ card_id: cardId }]);

    // Even with a report of its own, as one made before this rule.
    await t.query(`INSERT INTO error_report (card_id, reporter_id, reason) VALUES ($1, 4, 'inappropriate')`, [copyId]);
    const admin = await t.tokenOf(1);
    const moderation = '/admin/institutions/1/moderation';
    const { body } = await t.send('get', moderation, admin);
    expect(body.cards.filter((c: Row) => c.deckId === exam.deckId).map((c: Row) => [c.cardId, c.front])).toEqual([[cardId, 'Corregida']]);
    for (const action of ['restore', 'hide']) {
      const res = await t.send('post', `${moderation}/cards/${copyId}/${action}`, admin);
      expect([res.status, res.body.error.code]).toEqual([404, 'CARD_NOT_FOUND']);
    }
    expect(await t.query('SELECT is_active FROM card WHERE card_id = $1', [copyId])).toEqual([{ is_active: false }]);
    expect((await t.send('post', `${moderation}/cards/${cardId}/hide`, admin)).status).toBe(200);
  });
});

describe('a card asked in an assessment that has not opened', () => {
  it('changes in the question too, and keeps its four options without telling why', async () => {
    const exam = await publish({ opensAt: inHours(5) });
    expect((await rewrite(exam, 1)).status).toBe(200);
    const [question] = (await detail(exam.assessmentId)).questions;
    expect(question).toMatchObject({ cardId: exam.questions[0].cardId, prompt: 'Corregida' });
    expect(question.options.map((o: Row) => o.optionId)).toEqual(exam.questions[0].options.map((o: Row) => o.optionId));

    const refused = await rewrite(exam, 1, { back: 'y'.repeat(300), options: [] });
    expect(refused.status).toBe(400);
    const [message] = Object.values(refused.body.error.fields) as string[];
    expect(message).toContain('necesita sus cuatro opciones');
    expect(JSON.stringify(refused.body)).not.toMatch(/evaluaci|examen|reto|pregunta/i);
  });

  it('only moves of unit without leaving a copy', async () => {
    const exam = await publish();
    const { cardId, cardFront, options } = exam.questions[0];
    const same = options.map(({ text, isCorrect }: Row) => ({ text, isCorrect }));
    const back = same.find((o: Row) => o.isCorrect).text;
    expect((await rewrite(exam, 1, { front: cardFront, back, options: same, unitId: 3 })).status).toBe(200);
    expect((await detail(exam.assessmentId)).questions[0]).toMatchObject({ cardId, unitId: 3 });
  });
});
