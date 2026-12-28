// Notices about assessments, grades and endorsements (CU-30, RF-51). People and sections: test/fixtures/assessments.ts.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { localMoment } from '../src/sync/local-day.js';
import { ASSESSMENTS, inHours, type Row, setupAssessments } from './fixtures/assessments.js';
import { answersOf, attemptChanges, phoneOf } from './fixtures/attempts.js';

const [LUIS, CARLA] = [3, 4];
let t: Awaited<ReturnType<typeof setupAssessments>>;
let phone: ReturnType<typeof phoneOf>;
let deckId: number;

const notices = (type: string) =>
  t.query('SELECT user_id, title, body, link FROM notification WHERE type = $1 ORDER BY user_id, notification_id', [type]);
const told = async (type: string) => (await notices(type)).map((n) => n.user_id);
const exam = (body: object = {}) => phone.publish(deckId, body);
const act = (id: number, action: string, body?: object) => t.send('post', `${ASSESSMENTS}/${id}/${action}`, t.maria, body);
const grant = (id: number, studentId: number, body: object) =>
  t.query(
    `INSERT INTO assessment_exception (assessment_id, student_id, granted_by, new_closes_at, reason) VALUES ($1, $2, 2, $3, 'Reposo')
     ON CONFLICT (assessment_id, student_id) DO UPDATE SET new_closes_at = EXCLUDED.new_closes_at`,
    [id, studentId, (body as Row).newClosesAt],
  );
/** Runs `work` while Luis is out of the section, out of the institution, or the institution is suspended. */
const whileOut = async (work: () => Promise<unknown>) => {
  for (const [off, on] of [
    [`UPDATE enrollment SET status = 'left', ended_at = LOCALTIMESTAMP WHERE student_id = 3`, `UPDATE enrollment SET status = 'active', ended_at = NULL WHERE student_id = 3`],
    [`UPDATE membership SET status = 'removed' WHERE user_id = 3 AND institution_id = 1`, `UPDATE membership SET status = 'active' WHERE user_id = 3 AND institution_id = 1`],
    [`UPDATE institution SET status = 'suspended' WHERE institution_id = 1`, `UPDATE institution SET status = 'active' WHERE institution_id = 1`],
  ]) {
    await t.query(off);
    await work();
    await t.query(on);
  }
};

beforeAll(async () => {
  t = await setupAssessments();
  phone = phoneOf(t);
  deckId = (await t.createDeck()).deckId;
});
beforeEach(async () => {
  await t.query('DELETE FROM notification');
  // What another test left open would also be about to close.
  await t.query(`UPDATE assessment SET opens_at = '2020-01-01', closes_at = '2020-01-02' WHERE status <> 'draft'`);
  await t.query('DELETE FROM assessment_exception');
});
afterAll(() => t.close());

it.each([
  ['2027-01-02T03:59:59Z', 'el 1 de enero a las 11:59 p. m.'],
  ['2026-12-28T04:00:00Z', 'el 28 de diciembre a las 12:00 a. m.'],
  ['2026-12-28T17:05:00Z', 'el 28 de diciembre a la 1:05 p. m.'],
])('%s is %s in Venezuela', (at, text) => expect(localMoment(new Date(at))).toBe(text));

describe('a new assessment', () => {
  it('tells the active students of the section, once, when it opens and closes', async () => {
    const dates = { opensAt: '2098-12-31T12:00:00Z', closesAt: '2099-01-02T03:30:00Z' };
    const { assessmentId } = await exam(dates);
    const body = '«Parcial 1» de Sistemas de Información III: abre el 31 de diciembre a las 8:00 a. m. y cierra el 1 de enero a las 11:30 p. m.';
    const notice = { title: 'Nueva evaluación', body, link: `evaluacion/${assessmentId}` };
    expect(await notices('new_assessment')).toEqual([{ user_id: LUIS, ...notice }, { user_id: CARLA, ...notice }]);
    expect((await t.pull(t.luis)).notification).toMatchObject([{ type: 'new_assessment', ...notice }]);

    expect((await act(assessmentId, 'publish')).status).toBe(409);
    await act(assessmentId, 'close');
    expect((await act(assessmentId, 'reopen', { closesAt: inHours(72) })).status).toBe(200);
    expect(await told('new_assessment')).toEqual([LUIS, CARLA]);
  });

  it('says only when it closes if it is already open, and fits with the longest names', async () => {
    await exam({ closesAt: '2099-01-02T03:30:00Z' });
    expect((await notices('new_assessment'))[0].body).toBe('«Parcial 1» de Sistemas de Información III: cierra el 1 de enero a las 11:30 p. m.');
    await t.query(`UPDATE subject SET name = repeat('m', 100) WHERE subject_id = 1`);
    await exam({ title: 'p'.repeat(120), opensAt: '2098-09-30T16:00:00Z', closesAt: '2099-09-30T16:00:00Z' });
    await t.query(`UPDATE subject SET name = 'Sistemas de Información III' WHERE subject_id = 1`);
    expect((await notices('new_assessment')).at(-1)!.body).toMatch(/12:00 p\. m\.$/);
  });

  it('does not reach whoever left the section or the institution', async () => {
    await t.query(`UPDATE enrollment SET status = 'left', ended_at = LOCALTIMESTAMP WHERE student_id = 3`);
    await t.query(`UPDATE membership SET status = 'removed' WHERE user_id = 4`);
    await exam();
    await t.query(`UPDATE enrollment SET status = 'active', ended_at = NULL WHERE student_id = 3`);
    await t.query(`UPDATE membership SET status = 'active' WHERE user_id = 4`);
    expect(await notices('new_assessment')).toEqual([]);
  });
});

describe('an assessment about to close', () => {
  it('tells who has not presented it, one day before and only once, even with two phones at the same time', async () => {
    const { assessmentId } = await exam({ closesAt: inHours(25) });
    await t.pull(t.luis);
    expect(await told('assessment_closing')).toEqual([]);

    const closesAt = inHours(23);
    await t.query('UPDATE assessment SET closes_at = $2 WHERE assessment_id = $1', [assessmentId, closesAt]);
    await phone.present(t.carla, { assessmentId, questions: [] });
    await phone.push(t.luis, attemptChanges({ assessmentId, questions: [] }, { finishedAt: null })); // still answering
    const pulls = await Promise.all([t.luis, t.luis, t.luis, t.luis, t.carla, t.maria].map(t.pull));
    const body = `«Parcial 1» de Sistemas de Información III cierra ${localMoment(new Date(closesAt))} Todavía no la has presentado.`;
    const notice = { title: 'Evaluación por cerrar', body, link: `evaluacion/${assessmentId}` };
    expect(await notices('assessment_closing')).toEqual([{ user_id: LUIS, ...notice }]);
    for (const { notification } of pulls.slice(0, 4)) expect(notification.filter((n) => n.type === 'assessment_closing')).toHaveLength(1);

    await act(assessmentId, 'close');
    await act(assessmentId, 'reopen', { closesAt: inHours(5) });
    await t.pull(t.luis);
    expect(await told('assessment_closing')).toEqual([LUIS]);
  });

  it('follows the date of whoever has an exception, also when the teacher already closed it', async () => {
    const { assessmentId } = await exam({ closesAt: inHours(10) });
    await grant(assessmentId, CARLA, { newClosesAt: inHours(40) });
    await Promise.all([t.pull(t.luis), t.pull(t.carla)]);
    expect(await told('assessment_closing')).toEqual([LUIS]);
    await act(assessmentId, 'close');
    const newClosesAt = inHours(20);
    await grant(assessmentId, CARLA, { newClosesAt });
    await t.pull(t.carla);
    const [, carla] = await notices('assessment_closing');
    expect(carla).toMatchObject({ user_id: CARLA, body: expect.stringContaining(`cierra ${localMoment(new Date(newClosesAt))} Todavía`) });
  });

  it('says when it opens if it has not yet, and nothing about drafts or closed ones', async () => {
    await t.createDraft(deckId, { closesAt: inHours(5) });
    await act((await exam({ closesAt: inHours(5) })).assessmentId, 'close');
    const [opensAt, closesAt] = [inHours(3), inHours(5)];
    await exam({ opensAt, closesAt });
    await t.pull(t.luis);
    const dates = `abre ${localMoment(new Date(opensAt))} y cierra ${localMoment(new Date(closesAt))}`;
    expect((await notices('assessment_closing')).map((n) => n.body)).toEqual([`«Parcial 1» de Sistemas de Información III ${dates}`]);
  });

  it('does not reach whoever is out', async () => {
    await exam({ closesAt: inHours(5) });
    await whileOut(() => t.pull(t.luis));
    expect(await told('assessment_closing')).toEqual([]);
    await t.pull(t.luis);
    expect(await told('assessment_closing')).toEqual([LUIS]);
  });
});

describe('a graded attempt', () => {
  it('tells the student their grade, once, only when the teacher shows it', async () => {
    const [shown, hidden] = [await exam({ showGrade: true, questionCount: 8 }), await exam({ showGrade: false })];
    const changes = attemptChanges(shown, { answers: answersOf(8, true, { 1: false }) });
    await phone.push(t.luis, changes);
    await phone.push(t.luis, changes);
    await phone.present(t.luis, hidden, { answers: answersOf(6, true) });
    const link = `resultados/${changes[0].recordId}`;
    expect(await notices('grade_published')).toEqual([{ user_id: LUIS, title: 'Nota publicada', body: 'Parcial 1 · 17,5 de 20 puntos.', link }]);
  });

  it('tells which one is the second attempt', async () => {
    const shown = await exam({ showGrade: true, createsPlan: false, title: 'e'.repeat(120) });
    await phone.present(t.luis, shown, { answers: {} });
    await phone.present(t.luis, shown, { answers: answersOf(6, true), number: 2 });
    expect((await notices('grade_published')).map((n) => n.body.replace(/e+/, ''))).toEqual([' · 0 de 20 puntos.', ' (segundo intento) · 20 de 20 puntos.']);
  });

  it('is graded without a notice when the student is out', async () => {
    let graded = 0;
    await whileOut(async () => {
      const shown = await exam({ showGrade: true }).catch(() => null);
      if (!shown) return; // nothing is published in a suspended institution
      // Started before leaving; the end arrives later.
      await t.query(`INSERT INTO attempt (assessment_id, student_id, started_at) VALUES ($1, 3, LOCALTIMESTAMP)`, [shown.assessmentId]);
      const [{ attempt_id }] = await t.query('SELECT attempt_id FROM attempt WHERE assessment_id = $1', [shown.assessmentId]);
      await phone.push(t.luis, [{ table: 'attempt', op: 'update', recordId: attempt_id, payload: { attempt_id, finished_at: inHours(0) } }]);
      graded += (await t.query('SELECT 1 FROM attempt WHERE attempt_id = $1 AND grade IS NOT NULL', [attempt_id])).length;
    });
    expect(graded).toBe(2);
    expect(await notices('grade_published')).toEqual([]);
  });
});

describe('an endorsement', () => {
  const share = async (name = 'Consultas SQL') => {
    const cards = [{ type: 'basic', front: '¿Qué es una tupla?', back: 'Una fila' }];
    const res = await t.send('post', '/institutions/1/decks', t.luis, { subjectId: 1, name, visibility: 'section', cards });
    return res.body.deck.deckId as number;
  };
  const decide = async (id: number, body: object) =>
    (await t.send('post', `/institutions/1/teacher/sections/1/endorsements/${id}/decision`, t.maria, body)).status;

  it('tells the author the decision and the comment, once', async () => {
    const [plain, praised, rejected] = [await share(), await share(), await share()];
    expect(await decide(plain, { decision: 'approve' })).toBe(200);
    expect(await decide(plain, { decision: 'approve' })).toBe(409);
    await t.query('UPDATE app_user SET show_name_publicly = FALSE WHERE user_id = 2');
    await decide(praised, { decision: 'approve', comment: 'Muy claro.' });
    await t.query('UPDATE app_user SET show_name_publicly = TRUE WHERE user_id = 2');
    await decide(rejected, { decision: 'reject', comment: 'Falta la unidad 3.' });
    expect(await notices('endorsement_update')).toEqual([
      { user_id: LUIS, title: 'Tu mazo fue avalado', body: 'Prof. María Hernández avaló «Consultas SQL».', link: `mazo/${plain}` },
      { user_id: LUIS, title: 'Tu mazo fue avalado', body: 'Avalaron «Consultas SQL»: Muy claro.', link: `mazo/${praised}` },
      { user_id: LUIS, title: 'Tu mazo no fue avalado', body: 'Prof. María Hernández no avaló «Consultas SQL»: Falta la unidad 3.', link: `mazo/${rejected}` },
    ]);
  });

  it('shortens a long comment, and does not reach an author who left the section', async () => {
    const [long, left] = [await share('n'.repeat(100)), await share()];
    expect(await decide(long, { decision: 'reject', comment: '😀'.repeat(150) })).toBe(200);
    expect((await notices('endorsement_update'))[0].body).toMatch(/😀…$/u);
    await t.query(`UPDATE deck SET visibility = 'institution' WHERE deck_id = $1`, [left]); // the teacher still sees it
    await t.query(`UPDATE enrollment SET status = 'left', ended_at = LOCALTIMESTAMP WHERE student_id = 3`);
    expect(await decide(left, { decision: 'approve' })).toBe(200);
    await t.query(`UPDATE enrollment SET status = 'active', ended_at = NULL WHERE student_id = 3`);
    expect(await notices('endorsement_update')).toHaveLength(1);
  });
});

it('a failure creating the closing notice does not stop the download', async () => {
  await exam({ closesAt: inHours(20) });
  const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  await t.query(`ALTER TABLE notification ADD CONSTRAINT no_closing CHECK (type <> 'assessment_closing') NOT VALID`);
  try {
    expect((await t.send('get', '/sync/pull', t.luis)).status).toBe(200);
    expect(log).toHaveBeenCalledWith('Closing notices failed:', expect.anything());
  } finally {
    await t.query('ALTER TABLE notification DROP CONSTRAINT no_closing');
    log.mockRestore();
  }
  expect((await t.send('get', '/sync/pull', t.luis)).status).toBe(200);
  expect(await told('assessment_closing')).toEqual([LUIS]);
});
