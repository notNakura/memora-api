// The grades of an assessment and their CSV file (RF-39, CU-24). People and sections: test/fixtures/assessments.ts.
import { afterAll, beforeAll, expect, it } from 'vitest';
import { countingAttempt, type GradedAttempt } from '../src/assessments/grades.service.js';
import { ASSESSMENTS, inHours, type Row, setupAssessments, stored } from './fixtures/assessments.js';
import { answersOf, attemptChanges, phoneOf } from './fixtures/attempts.js';

const [LUIS, CARLA] = [3, 4];
let t: Awaited<ReturnType<typeof setupAssessments>>;
let phone: ReturnType<typeof phoneOf>;
let deck: Row;
const get = (assessmentId: number, file = 'grades', token = t.maria) => t.send('get', `${ASSESSMENTS}/${assessmentId}/${file}`, token);
const studentOf = (body: Row, id: number) => body.students.find((s: Row) => s.studentId === id);

beforeAll(async () => {
  t = await setupAssessments();
  phone = phoneOf(t);
  deck = await t.createDeck();
});
afterAll(() => t.close());

it('lists every active student with their attempts and what the teacher granted, and sums them up', async () => {
  const exam = await phone.publish(deck.deckId);
  const empty = await get(exam.assessmentId);
  expect(empty.status).toBe(200);
  expect(empty.body.summary).toEqual({ studentCount: 2, submittedCount: 0, reachedCount: 0, averageGrade: null });
  expect(empty.body.students.map((s: Row) => s.studentId).sort()).toEqual([LUIS, CARLA]);

  await t.send('put', `${ASSESSMENTS}/${exam.assessmentId}/exceptions/${CARLA}`, t.maria, { extraTimeSec: 600, reason: 'Reposo' });
  await phone.present(t.luis, exam, { answers: answersOf(6, true) });
  await phone.present(t.carla, exam, { answers: answersOf(3, true) });
  const { body } = await get(exam.assessmentId);
  expect(body.assessment).toMatchObject({ assessmentId: exam.assessmentId, title: 'Parcial 1', minMastery: 80, showGrade: false });
  expect(body.summary).toEqual({ studentCount: 2, submittedCount: 2, reachedCount: 1, averageGrade: 15 });
  expect(studentOf(body, LUIS)).toEqual({
    ...{ studentId: LUIS, name: expect.stringContaining('Luis'), isEnrolled: true, countingAttempt: 1, reachedMinimum: true },
    ...{ unfinishedAttempt: null, hasPendingPlan: false, extraTimeSec: 0, newClosesAt: null },
    attempts: [{ attemptNumber: 1, masteryPct: 100, grade: 20, finishedAt: expect.any(String), isLateSync: false }],
  });
  expect(studentOf(body, CARLA)).toMatchObject({ reachedMinimum: false, hasPendingPlan: true, extraTimeSec: 600, attempts: [{ masteryPct: 50, grade: 10 }] });
});

it('an unfinished attempt is not a grade; the second one counts when it is better', async () => {
  const exam = await phone.publish(deck.deckId, { createsPlan: false });
  await phone.present(t.luis, exam, { finishedAt: null, answers: { 1: true } });
  expect(await phone.present(t.carla, exam, { answers: answersOf(3, true) })).toBe('applied');
  expect(await phone.present(t.carla, exam, { number: 2, answers: answersOf(6, true) })).toBe('applied');
  const { body } = await get(exam.assessmentId);
  expect(studentOf(body, LUIS)).toMatchObject({ attempts: [], countingAttempt: null, reachedMinimum: false });
  expect(studentOf(body, CARLA)).toMatchObject({ countingAttempt: 2, reachedMinimum: true, attempts: [{ grade: 10 }, { grade: 20 }] });
  expect(body.summary).toEqual({ studentCount: 2, submittedCount: 1, reachedCount: 1, averageGrade: 20 });
});

it('the attempt with the highest mastery counts, and the last one between equals', () => {
  const attempts = (...pct: number[]) => pct.map((masteryPct, i) => ({ attemptNumber: i + 1, masteryPct }) as GradedAttempt);
  expect(countingAttempt(attempts(60, 40))?.attemptNumber).toBe(1);
  expect(countingAttempt(attempts(60, 60))?.attemptNumber).toBe(2);
  expect(countingAttempt([])).toBeNull();
});

it('marks what arrived after the closing date, unless the student had a later one', async () => {
  const exam = await phone.publish(deck.deckId, { closesAt: inHours(1) });
  const startedAt = inHours(-2);
  await t.query(`UPDATE assessment SET closes_at = (now() AT TIME ZONE 'UTC') - INTERVAL '1 hour' WHERE assessment_id = $1`, [exam.assessmentId]);
  const newClosesAt = inHours(24);
  await t.send('put', `${ASSESSMENTS}/${exam.assessmentId}/exceptions/${CARLA}`, t.maria, { newClosesAt, reason: 'Reposo' });
  for (const token of [t.luis, t.carla]) expect(await phone.present(token, exam, { startedAt, answers: answersOf(6, true) })).toBe('applied');
  const { body } = await get(exam.assessmentId);
  expect(studentOf(body, LUIS).attempts).toMatchObject([{ isLateSync: true, grade: 20 }]);
  expect(studentOf(body, CARLA)).toMatchObject({ newClosesAt: stored(newClosesAt), attempts: [{ isLateSync: false }] });
});

it('marks an attempt whose start arrived before the closing date and whose end arrived after it', async () => {
  const exam = await phone.publish(deck.deckId);
  const changes = attemptChanges(exam, { answers: answersOf(6, true) });
  await phone.push(t.luis, changes.slice(0, 1));
  await phone.present(t.carla, exam, { answers: answersOf(6, true) });
  expect((await t.send('post', `${ASSESSMENTS}/${exam.assessmentId}/close`, t.maria)).status).toBe(200);
  await phone.push(t.luis, changes.slice(1));
  const { body } = await get(exam.assessmentId);
  expect(studentOf(body, LUIS).attempts).toMatchObject([{ grade: 20, isLateSync: true }]);
  expect(studentOf(body, CARLA).attempts).toMatchObject([{ grade: 20, isLateSync: false }]);
});

it('exports one line per student that Excel opens in Spanish and never runs as a formula', async () => {
  const exam = await phone.publish(deck.deckId);
  await phone.present(t.carla, exam, { answers: answersOf(5, true) });
  const before = await t.query('SELECT user_id, national_id, first_names, last_names FROM app_user WHERE user_id = ANY($1)', [[LUIS, CARLA]]);
  await t.query(`UPDATE app_user SET first_names = '=HYPERLINK("x";1)', last_names = 'Zeta' WHERE user_id = $1`, [LUIS]);
  const res = await get(exam.assessmentId, 'grades.csv');
  for (const u of before) {
    await t.query('UPDATE app_user SET first_names = $2, last_names = $3 WHERE user_id = $1', [u.user_id, u.first_names, u.last_names]);
  }
  expect(res.status).toBe(200);
  expect(res.headers['content-type']).toBe('text/csv; charset=utf-8');
  expect(res.headers['content-disposition']).toBe(`attachment; filename=notas-evaluacion-${exam.assessmentId}.csv`);
  const idOf = (id: number) => before.find((u) => u.user_id === id)!;
  const carla = idOf(CARLA);
  expect(res.text.replace(/^\uFEFF/, '').split('\r\n')).toEqual([
    'Cédula;Nombre;Nota (sobre 20);Dominio (%);Intento',
    `${carla.national_id};${carla.first_names} ${carla.last_names};16,67;83,33;1`,
    `${idOf(LUIS).national_id};"'=HYPERLINK(""x"";1) Zeta";;;`,
    '',
  ]);
  expect(res.text.startsWith('\uFEFF')).toBe(true);
});

it('is only for the teacher of the section, in the active institution, once it is published', async () => {
  const exam = await phone.publish(deck.deckId);
  const draft = await t.createDraft(deck.deckId);
  for (const file of ['grades', 'grades.csv']) {
    expect((await get(exam.assessmentId, file, t.colleague)).body.error.code).toBe('ASSESSMENT_NOT_FOUND');
    expect((await get(exam.assessmentId, file, t.luis)).status).toBe(403);
    expect((await get(exam.assessmentId, file, t.outsider)).status).toBeGreaterThanOrEqual(403);
    expect((await t.send('get', `/institutions/2/assessments/${exam.assessmentId}/${file}`, t.outsider)).status).toBe(404);
    const res = await get(draft.assessmentId, file);
    expect([res.status, res.body.error.code]).toEqual([409, 'ASSESSMENT_NOT_PUBLISHED']);
  }
});

it('keeps who presented it and left the section, but not who left without presenting it', async () => {
  const exam = await phone.publish(deck.deckId);
  await phone.present(t.carla, exam, { answers: answersOf(6, true) });
  await t.query(`UPDATE enrollment SET status = 'left', ended_at = LOCALTIMESTAMP WHERE section_id = 1 AND student_id = ANY($1)`, [[LUIS, CARLA]]);
  const { body } = await get(exam.assessmentId);
  expect(body.students).toMatchObject([{ studentId: CARLA, isEnrolled: false, countingAttempt: 1 }]);
  expect(body.summary).toMatchObject({ studentCount: 1, submittedCount: 1 });
  // The list and the assessment itself say the same as the grades.
  const { body: list } = await t.send('get', ASSESSMENTS, t.maria);
  const { body: detail } = await t.send('get', `${ASSESSMENTS}/${exam.assessmentId}`, t.maria);
  for (const assessment of [list.assessments.find((a: Row) => a.assessmentId === exam.assessmentId), detail.assessment, body.assessment]) {
    expect(assessment).toMatchObject({ studentCount: 1, submittedCount: 1 });
  }
});

it('of an archived section only the grades can be read, and it is listed apart', async () => {
  const exam = await phone.publish(deck.deckId);
  const path = `${ASSESSMENTS}/${exam.assessmentId}`;
  const listed = async (query = '') =>
    (await t.send('get', `${ASSESSMENTS}${query}`, t.maria)).body.assessments.map((a: Row) => a.assessmentId).includes(exam.assessmentId);
  expect([await listed(), await listed('?archived=true')]).toEqual([true, false]);
  await t.query('UPDATE section SET is_archived = TRUE WHERE section_id = 1');
  try {
    expect([await listed(), await listed('?archived=true'), await listed('?archived=true&sectionId=1')]).toEqual([false, true, true]);
    const { status, body } = await get(exam.assessmentId);
    expect([status, body.assessment.isSectionArchived]).toEqual([200, true]);
    expect((await get(exam.assessmentId, 'grades.csv')).status).toBe(200);
    expect((await get(exam.assessmentId, 'grades', t.colleague)).status).toBe(404);
    expect((await t.send('get', `${ASSESSMENTS}?archived=true`, t.colleague)).body.assessments).toEqual([]);
    const writes = [
      t.send('patch', path, t.maria, { title: 'Otro' }),
      t.send('post', `${path}/close`, t.maria),
      t.send('post', `${path}/reopen`, t.maria, { closesAt: inHours(90) }),
      t.send('put', `${path}/exceptions/${CARLA}`, t.maria, { extraTimeSec: 60, reason: 'Reposo' }),
      t.send('delete', path, t.maria),
    ];
    expect((await Promise.all(writes)).map((r) => r.status)).toEqual([404, 404, 404, 404, 404]);
  } finally {
    await t.query('UPDATE section SET is_archived = FALSE WHERE section_id = 1');
  }
});
