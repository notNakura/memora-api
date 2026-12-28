// Attempts that arrive by /sync/push: graded by the server, valid by when they started (CU-13, RF-19, RNF-11).
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ASSESSMENTS, inHours, type Row, setupAssessments } from './fixtures/assessments.js';
import { answersOf, attemptChanges, phoneOf } from './fixtures/attempts.js';

const LATE = 'La evaluación ya había cerrado cuando empezaste el intento.';
const EARLY = 'La evaluación todavía no había abierto cuando empezaste el intento.';
const NO_ACCESS = 'No tienes acceso a esa evaluación.';
const NOT_FOUND = 'No encontramos el registro relacionado con este cambio.';
const INVALID = 'Los datos de este cambio no son válidos.';
const NO_RETAKE = 'Todavía no tienes un segundo intento en esta evaluación.';
const FINISHED = 'Ese intento ya había terminado: no admite más respuestas.';

let t: Awaited<ReturnType<typeof setupAssessments>>;
let phone: ReturnType<typeof phoneOf>;
let deck: Row;
const teacher = (method: 'post' | 'patch' | 'delete', assessmentId: number, action: string, body?: object) =>
  t.send(method, `${ASSESSMENTS}/${assessmentId}${action && `/${action}`}`, t.maria, body);
const attemptRow = async (attemptId: string) =>
  (await t.query('SELECT mastery_pct::float8 AS mastery, grade::float8 AS grade, finished_at, synced_at FROM attempt WHERE attempt_id = $1', [attemptId]))[0];
const snapshot = async (attemptId: string) => [
  await t.query('SELECT * FROM attempt WHERE attempt_id = $1', [attemptId]),
  await t.query('SELECT * FROM answer WHERE attempt_id = $1 ORDER BY question_id', [attemptId]),
];

beforeAll(async () => {
  t = await setupAssessments();
  phone = phoneOf(t);
  deck = await t.createDeck();
});
afterAll(() => t.close());

describe('grading', () => {
  it('computes the right answers, the mastery and the grade, whatever the phone says', async () => {
    const exam = await phone.publish(deck.deckId);
    const attemptId = randomUUID();
    const changes = attemptChanges(exam, { attemptId, answers: { 1: true, 2: true, 3: true, 4: false, 5: null } }); // 6 is missing
    for (const c of changes) Object.assign(c.payload, c.table === 'answer' ? { is_correct: true } : { mastery_pct: 100, grade: 20 });
    expect((await phone.push(t.luis, changes)).every((r) => r.status === 'applied')).toBe(true);
    expect(await attemptRow(attemptId)).toMatchObject({ mastery: 50, grade: 10, synced_at: expect.any(Date) });
    const answers = await t.query('SELECT is_correct FROM answer JOIN question USING (question_id) WHERE attempt_id = $1 ORDER BY position', [attemptId]);
    expect(answers.map((a) => a.is_correct)).toEqual([true, true, true, false, false]);
  });

  it('weighs the points of each question and rounds to two decimals', async () => {
    const exam = await phone.publish(deck.deckId, { questionCount: 3 });
    const [luis, carla] = [randomUUID(), randomUUID()];
    await phone.present(t.luis, exam, { attemptId: luis, answers: answersOf(3, true, { 3: false }) });
    expect(await attemptRow(luis)).toMatchObject({ mastery: 66.67, grade: 13.33 });
    await t.query('UPDATE question SET points = 4 WHERE question_id = $1', [exam.questions[2].questionId]);
    await phone.present(t.carla, exam, { attemptId: carla, answers: answersOf(3, true, { 3: false }) });
    expect(await attemptRow(carla)).toMatchObject({ mastery: 33.33, grade: 6.67 });
  });

  it('waits for the attempt to end, and takes it whole in a single change', async () => {
    const exam = await phone.publish(deck.deckId);
    const attemptId = randomUUID();
    const [start, ...rest] = attemptChanges(exam, { attemptId, answers: answersOf(6, true) });
    await phone.push(t.luis, [start, ...rest.slice(0, 3)]);
    expect(await attemptRow(attemptId)).toMatchObject({ mastery: null, grade: null, finished_at: null });
    await phone.push(t.luis, rest.slice(3));
    expect(await attemptRow(attemptId)).toMatchObject({ mastery: 100, grade: 20 });

    const once = randomUUID();
    const [insert, ...answers] = attemptChanges(exam, { attemptId: once, answers: answersOf(6, true), finishedAt: null });
    insert.payload.finished_at = insert.payload.started_at;
    await phone.push(t.carla, [insert, ...answers]);
    expect(await attemptRow(once)).toMatchObject({ mastery: 100 });
  });

  it('changes nothing when the same attempt arrives again, nor when more answers or another end arrive later', async () => {
    const exam = await phone.publish(deck.deckId);
    const attemptId = randomUUID();
    const changes = attemptChanges(exam, { attemptId, answers: answersOf(4, false) });
    await phone.push(t.luis, changes);
    const before = await snapshot(attemptId);
    expect((await phone.push(t.luis, changes)).map((r) => r.status)).toEqual(changes.map(() => 'duplicate'));

    const [start, ...better] = attemptChanges(exam, { attemptId, answers: answersOf(6, true), finishedAt: inHours(1) });
    const results = await phone.push(t.luis, [{ ...start, payload: { ...start.payload, finished_at: inHours(1), grade: 20 } }, ...better]);
    expect(results.map((r) => r.reason ?? r.status)).toEqual([...Array(5).fill('duplicate'), FINISHED, FINISHED, 'duplicate']);
    expect(await snapshot(attemptId)).toEqual(before);
  });

  it('refuses options of another card, questions of another assessment, impossible dates and other people’s attempts', async () => {
    const [exam, other] = [await phone.publish(deck.deckId), await phone.publish(deck.deckId)];
    const attemptId = randomUUID();
    const [start, first] = attemptChanges(exam, { attemptId, answers: { 1: true }, finishedAt: null });
    await phone.push(t.luis, [start]);
    const answer = (more: object) => ({ ...first, payload: { ...first.payload, ...more } });
    const end = (finished_at: unknown) => ({ table: 'attempt', op: 'update', recordId: attemptId, payload: { attempt_id: attemptId, finished_at } });
    const refused = await phone.push(t.luis, [
      answer({ selected_option_id: exam.questions[1].options[0].optionId }),
      answer({ question_id: other.questions[0].questionId }),
      ...['mañana', '2026-12-28T10:00:00+05:00'].map(end),
    ]);
    expect(refused.map((r) => r.reason)).toEqual([INVALID, NOT_FOUND, INVALID, INVALID]);
    expect((await phone.push(t.carla, [first, end(inHours(0))])).map((r) => r.reason)).toEqual([NOT_FOUND, NOT_FOUND]);
    expect((await phone.push(t.carla, [start]))[0].reason).toBe('Ese intento ya se había registrado.');
    expect(await t.query('SELECT 1 FROM answer WHERE attempt_id = $1', [attemptId])).toEqual([]);
  });
});

describe('a phone whose clock was set back during the attempt', () => {
  it.each(['in two changes', 'in one'])('ends it when it started and gets its grade, sent %s', async (way) => {
    const exam = await phone.publish(deck.deckId);
    const attemptId = randomUUID();
    const [startedAt, finishedAt] = [inHours(0), inHours(-26)];
    const changes = attemptChanges(exam, { attemptId, startedAt, finishedAt, answers: answersOf(6, true, { 1: false }) });
    if (way === 'in one') changes[0].payload.finished_at = changes.pop()!.payload.finished_at;
    expect(new Set((await phone.push(t.luis, changes)).map((r) => r.status))).toEqual(new Set(['applied']));
    const [attempt] = await phone.pulled(t.luis, exam.assessmentId);
    expect(attempt).toMatchObject({ mastery_pct: 83.33, finished_at: attempt.started_at });
    // Sent again, with the clock already right, it stays as it was.
    const again = { table: 'attempt', op: 'update', recordId: attemptId, payload: { attempt_id: attemptId, finished_at: inHours(1) } };
    expect((await phone.push(t.luis, [...changes, again])).map((r) => r.status)).toEqual([...changes, again].map(() => 'duplicate'));
    expect(await phone.pulled(t.luis, exam.assessmentId)).toEqual([attempt]);
  });
});

describe('when an attempt is valid', () => {
  it('starts between the opening and the closing, however late it arrives', async () => {
    const exam = await phone.publish(deck.deckId, { opensAt: inHours(-3) });
    await teacher('post', exam.assessmentId, 'close');
    expect(await phone.present(t.carla, exam, { startedAt: inHours(-4) })).toBe(EARLY);
    expect(await phone.present(t.carla, exam, { startedAt: inHours(0.1) })).toBe(LATE);
    expect(await phone.present(t.luis, exam, { startedAt: inHours(-1), finishedAt: inHours(1), answers: answersOf(6, true) })).toBe('applied');
  });

  it('uses the latest of the closing date and the one granted to the student', async () => {
    const exam = await phone.publish(deck.deckId);
    const dates = (closes: string, granted: string) =>
      t.query(
        `WITH a AS (UPDATE assessment SET closes_at = $2 WHERE assessment_id = $1)
         INSERT INTO assessment_exception (assessment_id, student_id, granted_by, new_closes_at, reason) VALUES ($1, 4, 2, $3, 'Reposo')
         ON CONFLICT (assessment_id, student_id) DO UPDATE SET new_closes_at = EXCLUDED.new_closes_at`,
        [exam.assessmentId, closes, granted],
      );
    await dates(inHours(-2), inHours(1));
    expect(await phone.present(t.luis, exam)).toBe(LATE); // it was not granted to Luis
    expect(await phone.present(t.carla, exam, { startedAt: inHours(2) })).toBe(LATE);
    await dates(inHours(5), inHours(1)); // the teacher reopened it for everyone, for longer
    expect(await phone.present(t.carla, exam, { startedAt: inHours(2) })).toBe('applied');
  });

  it('is of an active student of the section', async () => {
    const exam = await phone.publish(deck.deckId);
    for (const token of [t.ricardo, t.colleague, t.outsider, t.maria]) expect(await phone.present(token, exam)).toBe(NO_ACCESS);
    expect(await t.query('SELECT 1 FROM attempt WHERE assessment_id = $1', [exam.assessmentId])).toEqual([]);
  });

  it('is the second one only if the assessment allows it and the first one did not reach the minimum', async () => {
    const effects = { createsPlan: false };
    const [exam, single] = [await phone.publish(deck.deckId, effects), await phone.publish(deck.deckId, { ...effects, allowsRetake: false })];
    expect(await phone.present(t.luis, exam, { number: 2 })).toBe(NO_RETAKE);
    // The phone was offline for both: they arrive together.
    const both = [
      ...attemptChanges(exam, { answers: answersOf(4, true) }),
      ...attemptChanges(exam, { number: 2, answers: answersOf(6, true) }),
    ];
    expect((await phone.push(t.luis, both)).every((r) => r.status === 'applied')).toBe(true);
    expect((await phone.pulled(t.luis, exam.assessmentId)).map((a) => a.mastery_pct)).toEqual([66.67, 100]);
    expect(await phone.present(t.luis, exam, { number: 3 })).toBe(INVALID);

    expect(await phone.present(t.carla, exam, { answers: answersOf(5, true) })).toBe('applied'); // 83 % of 80 %
    expect(await phone.present(t.carla, exam, { number: 2 })).toBe(NO_RETAKE);
    expect(await phone.present(t.luis, single)).toBe('applied');
    expect(await phone.present(t.luis, single, { number: 2 })).toBe(NO_RETAKE);
  });

  it('takes its number only as 1 or 2, not as a text that the database would read as 2', async () => {
    const exam = await phone.publish(deck.deckId, { allowsRetake: false, createsPlan: false });
    expect(await phone.present(t.luis, exam)).toBe('applied');
    for (const number of ['0_2', '2', '0x2', ' 2', 2.4, [2], true]) {
      const [start] = attemptChanges(exam);
      start!.payload.attempt_number = number;
      expect(await phone.push(t.luis, [start!])).toMatchObject([{ status: 'rejected', reason: INVALID }]);
    }
    expect(await phone.pulled(t.luis, exam.assessmentId)).toHaveLength(1);
  });
});

describe('a diagnostic', () => {
  it('is only for whoever may study its deck, with the rule of the reviews', async () => {
    const diagnosticOf = async (visibility: string) => {
      const own = await t.createDeck([4, 0, 0], false);
      await t.query('UPDATE deck SET visibility = $2 WHERE deck_id = $1', [own.deckId, visibility]);
      const [{ id }] = await t.query(
        `INSERT INTO assessment (deck_id, type, status, title) VALUES ($1, 'diagnostic', 'published', 'Diagnóstica') RETURNING assessment_id AS id`,
        [own.deckId],
      );
      await t.query(`INSERT INTO question (assessment_id, card_id, position) SELECT $1, card_id, row_number() OVER () FROM card WHERE deck_id = $2 AND type = 'basic'`, [id, own.deckId]);
      const rows: Row[] = await t.query('SELECT question_id AS "questionId", position, card_id FROM question WHERE assessment_id = $1', [id]);
      const optionsOf = (cardId: number) => own.cards.find((c: Row) => c.cardId === cardId).options;
      return { assessmentId: id, questions: rows.map((q): Row => ({ ...q, options: optionsOf(q.card_id) })) };
    };
    const [hidden, shared, open] = await Promise.all(['private', 'section', 'institution'].map(diagnosticOf));
    const answers = answersOf(4, true);
    const NOT_VISIBLE = 'Ese mazo ya no está disponible para ti.';
    expect(await phone.present(t.luis, hidden, { answers })).toBe(NOT_VISIBLE);
    expect(await phone.present(t.luis, shared, { answers })).toBe('applied');
    expect(await phone.present(t.colleague, open, { answers })).toBe('applied');
    for (const exam of [hidden, shared, open]) expect(await phone.present(t.outsider, exam, { answers })).toBe(NOT_VISIBLE);
    const sources = await t.query(`SELECT DISTINCT source, rating FROM review_log WHERE card_id = $1`, [shared.questions[0].card_id]);
    expect(sources).toEqual([{ source: 'diagnostic', rating: 3 }]);
  });
});

describe('what the student and the teacher see', () => {
  it('sends the grade by /sync/pull only when the teacher shows it', async () => {
    for (const showGrade of [false, true]) {
      const exam = await phone.publish(deck.deckId, { showGrade });
      await phone.present(t.luis, exam, { answers: answersOf(3, true) });
      const [attempt] = await phone.pulled(t.luis, exam.assessmentId);
      expect(attempt).toMatchObject({ mastery_pct: 50, grade: showGrade ? 10 : null });
      expect(await phone.pulled(t.carla, exam.assessmentId)).toEqual([]);
      const { body } = await t.send('get', '/institutions/1/teacher/sections/1/students/3', t.maria);
      expect(body.assessments.find((a: Row) => a.assessmentId === exam.assessmentId)).toMatchObject({ masteryPct: 50, grade: 10 });
    }
  });

  it('keeps the questions once it opens, before any attempt arrives, so no offline answer is lost', async () => {
    const exam = await phone.publish(deck.deckId);
    const question = `questions/${exam.questions[0].questionId}`;
    const calls = [
      teacher('delete', exam.assessmentId, question),
      teacher('patch', exam.assessmentId, question, { prompt: 'Otra' }),
      teacher('patch', exam.assessmentId, '', { opensAt: inHours(1) }),
    ];
    for (const res of await Promise.all(calls)) expect([res.status, res.body.error.code]).toEqual([409, 'ASSESSMENT_OPENED']);
    expect((await teacher('patch', exam.assessmentId, '', { opensAt: `${exam.opensAt}Z`, title: 'Igual' })).status).toBe(200);
    expect(await phone.present(t.luis, exam, { answers: answersOf(6, true) })).toBe('applied');
  });

  it('keeps the rules of the result once it opens, so an offline answer is graded with the ones the student saw', async () => {
    const exam = await phone.publish(deck.deckId);
    const offline = attemptChanges(exam, { startedAt: inHours(-1), answers: answersOf(5, true) }); // 83 % of 80 %
    for (const rule of [{ minMastery: 90 }, { createsPlan: false }, { allowsRetake: false }, { updatesCards: false }]) {
      const res = await teacher('patch', exam.assessmentId, '', { title: 'No', ...rule });
      expect([res.status, res.body.error.code]).toEqual([409, 'ASSESSMENT_OPENED']);
    }
    // The form sends everything: what did not change is not a problem, and showing the grade does not change it.
    const { minMastery, createsPlan, allowsRetake, updatesCards } = exam;
    const form = { minMastery, createsPlan, allowsRetake, updatesCards, showGrade: true, closesAt: inHours(72) };
    expect((await teacher('patch', exam.assessmentId, '', form)).body.assessment).toMatchObject({ title: exam.title, minMastery: 80, showGrade: true });
    await phone.push(t.luis, offline);
    const [attempt] = await phone.pulled(t.luis, exam.assessmentId);
    expect(attempt).toMatchObject({ mastery_pct: 83.33, grade: 16.67 });
    expect((await t.pull(t.luis)).reinforcement_plan.filter((p) => p.attempt_id === attempt.attempt_id)).toEqual([]);

    // Closing and reopening it is not a way around, and before it opens everything can change.
    await teacher('post', exam.assessmentId, 'close');
    await teacher('post', exam.assessmentId, 'reopen', { closesAt: inHours(9) });
    expect((await teacher('patch', exam.assessmentId, '', { minMastery: 90 })).status).toBe(409);
    const later = await phone.publish(deck.deckId, { opensAt: inHours(1) });
    expect((await teacher('patch', later.assessmentId, '', { minMastery: 90, createsPlan: false })).status).toBe(200);
  });
});
