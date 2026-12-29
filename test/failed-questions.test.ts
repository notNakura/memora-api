// What the student failed is sent only when they have no attempt left (memora-app#150), and an option marked when the time
// ran out is an answer like any other.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ASSESSMENTS, inHours, type Row, setupAssessments } from './fixtures/assessments.js';
import { answersOf, attemptChanges, type AttemptOptions, phoneOf } from './fixtures/attempts.js';

const CARLA = 4;
const SEEN = 'Llegó después de que viste las respuestas correctas del primero.';
const effects = { createsPlan: false };
let t: Awaited<ReturnType<typeof setupAssessments>>;
let phone: ReturnType<typeof phoneOf>;
let deck: Row;

const download = async (token: string, query = '?failedQuestions=true') =>
  (await t.send('get', `/sync/pull${query}`, token)).body.tables as Record<string, Row[]>;
/** Positions of the failed questions the phone receives, by attempt. */
const failedOf = async (token: string, exam: Row) => {
  const found: Record<string, number[]> = {};
  for (const row of (await download(token)).failed_question) {
    const question = exam.questions.find((q: Row) => q.questionId === row.question_id);
    if (question) (found[row.attempt_id] ??= []).push(question.position);
  }
  return found;
};
const present = async (token: string, exam: Row, options: AttemptOptions) => {
  const attemptId = randomUUID();
  expect(await phone.present(token, exam, { attemptId, ...options })).toBe('applied');
  return attemptId;
};
const teacher = (exam: Row, action: string, body?: object) => t.send('post', `${ASSESSMENTS}/${exam.assessmentId}/${action}`, t.maria, body);
const setClosing = (exam: Row, closesAt: string) => t.query('UPDATE assessment SET closes_at = $2 WHERE assessment_id = $1', [exam.assessmentId, closesAt]);
const FAILED = answersOf(3, true, { 4: false, 5: null }); // 6 has no answer at all

beforeAll(async () => {
  t = await setupAssessments();
  phone = phoneOf(t);
  deck = await t.createDeck();
});
afterAll(() => t.close());

describe('the failed questions', () => {
  it('arrive with the goal reached, without a second attempt or after the second one, with what was chosen', async () => {
    const [exam, single] = [await phone.publish(deck.deckId, effects), await phone.publish(deck.deckId, { ...effects, allowsRetake: false })];
    const reached = await present(t.carla, exam, { answers: answersOf(6, true, { 2: false }) });
    expect(await failedOf(t.carla, exam)).toEqual({ [reached]: [2] });

    const only = await present(t.luis, single, { answers: FAILED });
    expect(await failedOf(t.luis, single)).toEqual({ [only]: [4, 5, 6] });
    const chosen = (await download(t.luis)).failed_question.filter((f) => f.attempt_id === only).map((f) => f.selected_option_id);
    expect(chosen).toEqual([single.questions[3].options.find((o: Row) => !o.isCorrect).optionId, null, null]);

    const first = await present(t.luis, exam, { answers: FAILED });
    expect(await failedOf(t.luis, exam)).toEqual({});
    const second = await present(t.luis, exam, { number: 2, answers: answersOf(6, false, { 1: true }) });
    expect(await failedOf(t.luis, exam)).toEqual({ [first]: [4, 5, 6], [second]: [2, 3, 4, 5, 6] });
    // Never the ones of another person.
    expect(await failedOf(t.carla, exam)).toEqual({ [reached]: [2] });
  });

  it('wait while the second attempt is possible or in progress, also with a plan and after the closing', async () => {
    const exam = await phone.publish(deck.deckId);
    await present(t.luis, exam, { startedAt: inHours(-2), answers: FAILED });
    expect(await failedOf(t.luis, exam)).toEqual({}); // its plan is pending

    const open = await phone.publish(deck.deckId, effects);
    await present(t.luis, open, { startedAt: inHours(-2), answers: FAILED });
    await present(t.luis, open, { number: 2, startedAt: inHours(-1), finishedAt: null });
    await teacher(open, 'close');
    expect(await failedOf(t.luis, open)).toEqual({}); // it started before: it can still be ended
  });

  it('arrive when it closes for that person, whatever date the others have', async () => {
    const exam = await phone.publish(deck.deckId, effects);
    const [luis, carla] = [
      await present(t.luis, exam, { startedAt: inHours(-2), answers: FAILED }),
      await present(t.carla, exam, { startedAt: inHours(-2), answers: FAILED }),
    ];
    await t.send('put', `${ASSESSMENTS}/${exam.assessmentId}/exceptions/${CARLA}`, t.maria, { newClosesAt: inHours(72), reason: 'Reposo' });
    expect((await t.query('SELECT 1 FROM assessment_exception WHERE assessment_id = $1', [exam.assessmentId]))).toHaveLength(1);
    await teacher(exam, 'close');
    expect(await failedOf(t.luis, exam)).toEqual({ [luis]: [4, 5, 6] });
    expect(await failedOf(t.carla, exam)).toEqual({});
    await t.query('UPDATE assessment_exception SET new_closes_at = $2 WHERE assessment_id = $1', [exam.assessmentId, inHours(-1)]);
    expect(await failedOf(t.carla, exam)).toEqual({ [carla]: [4, 5, 6] });
  });

  it('are only for the application that asks for them: the others receive the same as before', async () => {
    const exam = await phone.publish(deck.deckId, { ...effects, allowsRetake: false });
    await present(t.luis, exam, { answers: FAILED });
    for (const query of ['', '?failedQuestions=false']) {
      const tables = await download(t.luis, query);
      expect(tables).not.toHaveProperty('failed_question');
      expect(tables).not.toHaveProperty('answer');
    }
    expect((await t.send('get', '/sync/pull?failedQuestions=si', t.luis)).status).toBe(400);
  });
});

describe('once they were shown because it closed', () => {
  /** Luis failed the first one, it closed and the phone was told what he failed. */
  const shown = async () => {
    const exam = await phone.publish(deck.deckId, effects);
    const first = await present(t.luis, exam, { startedAt: inHours(-3), answers: FAILED });
    await setClosing(exam, inHours(-1));
    expect(await failedOf(t.luis, exam)).toEqual({ [first]: [4, 5, 6] });
    return { exam, first };
  };
  const second = (exam: Row, startedAt: string) => phone.present(t.luis, exam, { number: 2, startedAt, answers: answersOf(6, true) });

  it('a second attempt that says it started before is refused, and the first one stays as it was', async () => {
    const { exam, first } = await shown();
    expect((await phone.push(t.luis, attemptChanges(exam, { number: 2, startedAt: inHours(-2) })))[0].reason).toBe(SEEN);
    expect(await failedOf(t.luis, exam)).toEqual({ [first]: [4, 5, 6] });
  });

  it('one that arrives before the download is accepted, as always', async () => {
    const exam = await phone.publish(deck.deckId, effects);
    await present(t.luis, exam, { startedAt: inHours(-3), answers: FAILED });
    await setClosing(exam, inHours(-1));
    await t.pull(t.luis); // the application of before is shown nothing, so nothing changes for it
    expect(await second(exam, inHours(-2))).toBe('applied');
  });

  it('reopening it hides them again and gives the second attempt; the next closing shows them again', async () => {
    const { exam, first } = await shown();
    expect((await teacher(exam, 'reopen', { closesAt: inHours(24) })).status).toBe(200);
    expect(await failedOf(t.luis, exam)).toEqual({});
    await setClosing(exam, inHours(-0.25));
    expect(await failedOf(t.luis, exam)).toEqual({ [first]: [4, 5, 6] });
    // Each closing has its own mark, and only one however many downloads there are.
    await download(t.luis);
    const marks = await t.query("SELECT institution_id FROM audit_log WHERE action = 'failures_shown' AND record_id = $1", [first]);
    expect(marks).toEqual([{ institution_id: null }, { institution_id: null }]);
    expect((await phone.push(t.luis, attemptChanges(exam, { number: 2, startedAt: inHours(-0.5) })))[0].reason).toBe(SEEN);
    await teacher(exam, 'reopen', { closesAt: inHours(24) });
    expect(await second(exam, inHours(0))).toBe('applied');
  });
});

describe('an option marked when the time ran out', () => {
  it('is graded as the phone does, with its question or with the whole assessment, and nothing is taken after the end', async () => {
    const exam = await phone.publish(deck.deckId, { ...effects, timePerQuestionSec: 60, totalTimeMin: 5 });
    const attemptId = randomUUID();
    const startedAt = inHours(-1);
    const end = new Date(Date.parse(startedAt) + 300_000).toISOString();
    const changes = attemptChanges(exam, { attemptId, startedAt, finishedAt: end, timeMs: 60_000, answers: answersOf(5, true, { 2: null }) });
    expect(new Set((await phone.push(t.luis, changes)).map((r) => r.status))).toEqual(new Set(['applied']));
    expect(await phone.pulled(t.luis, exam.assessmentId)).toMatchObject([{ mastery_pct: 66.67 }]);
    const late = attemptChanges(exam, { attemptId, answers: { 6: true }, finishedAt: null })[1];
    expect((await phone.push(t.luis, [late]))[0].reason).toBe('Ese intento ya había terminado: no admite más respuestas.');
  });
});
