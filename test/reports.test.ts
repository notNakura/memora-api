// Error reports and problem cards (screen 29, CU-16, CU-26, RF-15, RF-23, RF-43). People: test/fixtures/assessments.ts;
// María wrote deck 1 (cards 1-3), assigned to Sección 1, and Carla deck 2 (card 4). Pedro (1) and Ana (6) administrate.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type Row, setupAssessments } from './fixtures/assessments.js';
import { phoneOf } from './fixtures/attempts.js';

const REPORTS = '/institutions/1/reports';
let t: Awaited<ReturnType<typeof setupAssessments>>;
let phone: ReturnType<typeof phoneOf>;

const change = (cardId: number, reason: string, more: Row = {}) => ({
  ...{ table: 'error_report', op: 'insert', recordId: '-1' },
  payload: { card_id: cardId, reason, reported_at: '2026-12-01T10:00:00.000Z', ...more },
});
const report = async (token: string, ...args: Parameters<typeof change>) => (await phone.push(token, [change(...args)]))[0] as Row;
const list = async (token: string) => (await t.send('get', REPORTS, token)).body as { reports: Row[]; problemCards: Row[] };
const notices = () => t.query(`SELECT user_id, body, link FROM notification WHERE type = 'report_update' ORDER BY user_id, link`);
const fails = (cardId: number, studentId: number, lapses: number) =>
  t.query(
    `INSERT INTO card_state (student_id, card_id, lapses) VALUES ($1, $2, $3)
     ON CONFLICT (student_id, card_id) DO UPDATE SET lapses = EXCLUDED.lapses`,
    [studentId, cardId, lapses],
  );

beforeAll(async () => {
  t = await setupAssessments();
  phone = phoneOf(t);
});
beforeEach(async () => {
  await t.query('DELETE FROM error_report');
  await t.query(`DELETE FROM notification WHERE type = 'report_update'`);
  await t.query('UPDATE card_state SET lapses = 0');
});
afterAll(() => t.close());

describe('the list', () => {
  it('groups the open reports of each card for its author, without saying who reported', async () => {
    await report(t.luis, 3, 'missing_answer', { description: 'Falta «clave principal»' });
    await report(t.luis, 3, 'confusing');
    const last = await report(t.carla, 3, 'confusing', { reported_at: '2099-01-01T00:00:00Z' });
    await report(t.carla, 1, 'inappropriate');
    await t.query(`UPDATE error_report SET reported_at = LOCALTIMESTAMP - INTERVAL '2 days' WHERE description IS NOT NULL`);

    const res = await t.send('get', REPORTS, t.maria);
    expect(res.status).toBe(200);
    expect(res.body.reports).toEqual([
      expect.objectContaining({ cardId: 1, reporterCount: 1, canDismiss: false }),
      {
        ...{ cardId: 3, type: 'cloze', front: 'Una clave ____ identifica de forma única cada fila.', back: 'primaria', version: 1 },
        ...{ updatedAt: expect.any(String), deck: { deckId: 1, name: 'Modelo Entidad-Relación' }, isOwn: true },
        ...{ reporterCount: 2, lastReportId: last.serverId, canDismiss: true },
        reports: [
          { reason: 'confusing', description: null, reportedAt: expect.any(String), daysAgo: 0 }, // a clock that is ahead
          { reason: 'confusing', description: null, reportedAt: '2026-12-01T10:00:00', daysAgo: expect.any(Number) },
          { reason: 'missing_answer', description: 'Falta «clave principal»', reportedAt: expect.any(String), daysAgo: 2 },
        ],
      },
    ]);
    expect(JSON.stringify(res.body)).not.toMatch(/Luis|Carla|reporter_?id/i);
  });

  it('brings the cards failed 8 times or more, with how many students fail them', async () => {
    await fails(2, 3, 8);
    await fails(2, 4, 12);
    await fails(1, 3, 7);
    await fails(4, 3, 9);
    const { reports, problemCards } = await list(t.maria);
    expect(reports).toEqual([]);
    expect(problemCards).toEqual([
      {
        ...{ cardId: 2, type: 'basic', front: '¿Qué indica la cardinalidad 1:N?', back: expect.any(String), version: 1 },
        ...{ updatedAt: expect.any(String), deck: { deckId: 1, name: 'Modelo Entidad-Relación' }, isOwn: true, studentCount: 2 },
      },
    ]);
    // Carla is a student: she attends the cards of her own deck.
    expect((await list(t.carla)).problemCards).toMatchObject([{ cardId: 4, isOwn: true, studentCount: 1 }]);
  });

  it('lets a teacher read, and only read, those of the decks assigned to their active sections', async () => {
    await report(t.luis, 4, 'wrong_answer');
    await fails(4, 3, 8);
    const seen = async (token: string) => {
      const { reports, problemCards } = await list(token);
      return [...reports, ...problemCards].map((c) => [c.cardId, c.isOwn, c.canDismiss]);
    };
    expect(await seen(t.maria)).toEqual([]); // shared with her section, but not assigned
    await t.query('INSERT INTO deck_assignment (deck_id, section_id) VALUES (2, 1)');
    expect(await seen(t.maria)).toEqual([[4, false, false], [4, false, undefined]]);
    expect(await seen(t.luis)).toEqual([]); // studies in that section
    expect(await seen(t.colleague)).toEqual([]); // teaches another one
    for (const [off, on] of [
      ['UPDATE section SET is_archived = TRUE WHERE section_id = 1', 'UPDATE section SET is_archived = FALSE WHERE section_id = 1'],
      ['UPDATE deck SET is_hidden = TRUE WHERE deck_id = 2', 'UPDATE deck SET is_hidden = FALSE WHERE deck_id = 2'],
      [`UPDATE membership SET role = 'student' WHERE user_id = 2 AND institution_id = 1`, `UPDATE membership SET role = 'teacher' WHERE user_id = 2 AND institution_id = 1`],
    ]) {
      await t.query(off);
      expect(await seen(t.maria)).toEqual([]);
      expect(await seen(t.carla)).toHaveLength(2);
      await t.query(on);
    }
    await t.query('DELETE FROM deck_assignment WHERE deck_id = 2');
  });

  it('stays inside the active institution and leaves out deleted cards', async () => {
    await report(t.luis, 1, 'confusing');
    expect((await t.send('get', REPORTS, t.outsider)).body.error.code).toBe('NOT_A_MEMBER');
    expect((await t.send('get', REPORTS, await t.tokenOf(1))).body.error.code).toBe('ROLE_REQUIRED');
    await t.query(`INSERT INTO membership (user_id, institution_id, role) VALUES (2, 2, 'teacher')`);
    expect((await t.send('get', '/institutions/2/reports', t.maria)).body).toEqual({ reports: [], problemCards: [] });
    await t.query('UPDATE card SET is_active = FALSE WHERE card_id = 1');
    expect((await list(t.maria)).reports).toEqual([]);
    await t.query('UPDATE card SET is_active = TRUE WHERE card_id = 1');
  });
});

describe('a new report', () => {
  it('tells the author, once even if the phone sends it again', async () => {
    const sent = await report(t.luis, 3, 'missing_answer');
    expect(sent.status).toBe('applied');
    expect(await report(t.luis, 3, 'missing_answer')).toMatchObject({ status: 'duplicate', serverId: sent.serverId });
    const body = 'Reportaron la tarjeta «Una clave ____ identifica de forma única cada fila.» del mazo «Modelo Entidad-Relación»: falta una respuesta válida.';
    expect(await notices()).toEqual([{ user_id: 2, body, link: 'reportes?tarjeta=3' }]);
  });

  it('also tells the administrators of the institution when it is inappropriate, unless the deck is private', async () => {
    await report(t.luis, 4, 'inappropriate');
    expect((await notices()).map((n) => [n.user_id, n.link])).toEqual([[1, 'moderacion'], [4, 'reportes?tarjeta=4']]);
    await t.query(`UPDATE deck SET visibility = 'private' WHERE deck_id = 2`);
    await report(t.carla, 4, 'inappropriate'); // her own card: nobody else can see it
    await t.query(`UPDATE deck SET visibility = 'section' WHERE deck_id = 2`);
    expect(await notices()).toHaveLength(2);
  });

  it('fits in the notice with the longest texts', async () => {
    await t.query(`UPDATE deck SET name = repeat('m', 100) WHERE deck_id = 1`);
    await t.query(`UPDATE card SET front = repeat('f', 2000) WHERE card_id = 1`);
    expect((await report(t.luis, 1, 'wrong_answer')).status).toBe('applied');
    expect(await notices()).toHaveLength(1);
  });

  it('is rejected, without notices, in a suspended institution or with a date that is not one', async () => {
    expect((await report(t.luis, 1, 'confusing', { reported_at: 'infinity' })).status).toBe('rejected');
    await t.query(`UPDATE institution SET status = 'suspended' WHERE institution_id = 1`);
    const sent = await report(t.luis, 1, 'confusing');
    await t.query(`UPDATE institution SET status = 'active' WHERE institution_id = 1`);
    expect(sent).toMatchObject({ status: 'rejected', reason: 'La institución está suspendida: no acepta cambios.' });
    expect(await notices()).toEqual([]);
    expect(await t.query('SELECT 1 FROM error_report')).toEqual([]);
  });
});
