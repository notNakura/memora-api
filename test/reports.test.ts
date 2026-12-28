// Error reports and problem cards (screen 29, CU-16, CU-26, RF-15, RF-23, RF-43). People: test/fixtures/assessments.ts;
// María wrote deck 1 (cards 1-3), assigned to Sección 1, and Carla deck 2 (card 4). Pedro (1) and Ana (6) administrate.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { localDay } from '../src/sync/local-day.js';
import { type Row, setupAssessments } from './fixtures/assessments.js';
import { phoneOf } from './fixtures/attempts.js';

/** Only the day: the time would tell who reported. */
const DAY = /^\d{4}-\d{2}-\d{2}$/;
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
    await report(t.luis, 3, 'confusing', { reported_at: '2026-12-01T03:59:59.123Z' }); // still November 30 in Venezuela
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
          { reason: 'confusing', description: null, reportedAt: localDay(new Date()), daysAgo: 0 }, // a clock that is ahead
          { reason: 'confusing', description: null, reportedAt: '2026-11-30', daysAgo: expect.any(Number) },
          { reason: 'missing_answer', description: 'Falta «clave principal»', reportedAt: expect.stringMatching(DAY), daysAgo: 2 },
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
    expect((await notices()).map((n) => [n.user_id, n.link])).toEqual([[1, 'moderacion/institucion/1'], [4, 'reportes?tarjeta=4']]);
    await t.query(`UPDATE deck SET visibility = 'private' WHERE deck_id = 2`);
    await report(t.carla, 4, 'inappropriate'); // her own card: nobody else can see it
    await t.query(`UPDATE deck SET visibility = 'section' WHERE deck_id = 2`);
    expect(await notices()).toHaveLength(2);
  });

  it('tells an author who also administrates only once, with a link to where they can attend it', async () => {
    const link = async (reason: string) => {
      await t.query(`DELETE FROM notification WHERE type = 'report_update'`);
      await report(t.luis, 4, reason);
      return (await notices()).filter((n) => n.user_id === 4).map((n) => n.link);
    };
    await t.query(`INSERT INTO membership (user_id, institution_id, role) VALUES (4, 1, 'institution_admin')`);
    expect(await link('inappropriate')).toEqual(['moderacion/institucion/1']); // the author cannot dismiss it from the list
    expect(await link('confusing')).toEqual(['reportes?tarjeta=4']);
    // Without another role the list of reports answers ROLE_REQUIRED.
    await t.query(`UPDATE membership SET status = 'removed' WHERE user_id = 4 AND role = 'student'`);
    expect(await link('wrong_answer')).toEqual([null]);
    await t.query(`UPDATE membership SET status = 'active' WHERE user_id = 4 AND role = 'student'`);
    await t.query(`DELETE FROM membership WHERE user_id = 4 AND role = 'institution_admin'`);
  });

  it('is rejected for good, without notices, when the card is no longer in the deck', async () => {
    const before = await report(t.luis, 1, 'confusing');
    await t.query(`DELETE FROM notification WHERE type = 'report_update'`);
    await t.query('UPDATE card SET is_active = FALSE WHERE card_id = 1');
    // The rest of the queue goes on, and what had already arrived is still settled.
    const sent = await phone.push(t.luis, [change(1, 'wrong_answer'), change(1, 'confusing'), change(3, 'confusing')]);
    await t.query('UPDATE card SET is_active = TRUE WHERE card_id = 1');
    expect(sent).toMatchObject([
      { status: 'rejected', reason: 'Esa tarjeta ya no está en el mazo.' },
      { status: 'duplicate', serverId: before.serverId },
      { status: 'applied' },
    ]);
    expect((await notices()).map((n) => n.link)).toEqual(['reportes?tarjeta=3']);
    expect(await t.query('SELECT card_id FROM error_report ORDER BY report_id')).toEqual([{ card_id: 1 }, { card_id: 3 }]);
  });

  it('waits for the edit that is deleting the card', async () => {
    const author = await t.ctx.pool.connect();
    await author.query('BEGIN; SELECT 1 FROM deck WHERE deck_id = 1 FOR UPDATE; UPDATE card SET is_active = FALSE WHERE card_id = 1');
    const sent = report(t.luis, 1, 'confusing');
    await Promise.race([sent, new Promise((done) => setTimeout(done, 300))]);
    await author.query('COMMIT');
    author.release();
    expect((await sent).status).toBe('rejected');
    await t.query('UPDATE card SET is_active = TRUE WHERE card_id = 1');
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

describe('attending the reports', () => {
  const dismiss = (cardId: number, body: object, token = t.maria) => t.send('post', `${REPORTS}/cards/${cardId}/dismiss`, token, body);
  const statuses = async (cardId: number) => (await t.query('SELECT status FROM error_report WHERE card_id = $1 ORDER BY report_id', [cardId])).map((r) => r.status);
  const answers = () => t.query(`SELECT user_id, body, link FROM notification WHERE title = 'Respuesta a tu reporte' ORDER BY user_id`);
  /** What the editor of the phone sends when nothing changed. */
  const cardOf = async (deckId: number, cardId: number, token = t.maria) => {
    const { body } = await t.send('get', `/institutions/1/teacher/decks/${deckId}/cards`, token);
    const { type, front, back, unit, options } = body.cards.find((c: Row) => c.cardId === cardId);
    return { cardId, type, front, back, unitId: unit?.unitId ?? null, options: options.map(({ text, isCorrect }: Row) => ({ text, isCorrect })) };
  };
  const save = (deckId: number, body: object, token = t.maria) => t.send('patch', `/institutions/1/decks/${deckId}`, token, body);
  const front = '¿Qué indica la cardinalidad 1:N?';

  beforeAll(() => t.query(`UPDATE card SET front = 'Tarjeta 1' WHERE card_id = 1; UPDATE deck SET name = 'Modelo' WHERE deck_id = 1`));

  it('dismisses what the author read, answers each person once and does the same when it is repeated', async () => {
    await report(t.luis, 2, 'confusing');
    await report(t.luis, 2, 'wrong_answer');
    const { serverId: lastReportId } = await report(t.carla, 2, 'confusing');
    await report(t.luis, 2, 'missing_answer'); // after the list was read
    for (let i = 0; i < 2; i += 1) {
      expect((await dismiss(2, { lastReportId, response: ' Está bien así. ' })).status).toBe(204);
      expect(await statuses(2)).toEqual(['dismissed', 'dismissed', 'dismissed', 'open']);
      const body = `Tu reporte de «${front}»: Está bien así.`;
      expect(await answers()).toEqual([{ user_id: 3, body, link: null }, { user_id: 4, body, link: null }]);
    }
    const [row] = await t.query('SELECT reviewer_id, resolution, resolved_at FROM error_report WHERE report_id = $1', [lastReportId]);
    expect(row).toEqual({ reviewer_id: 2, resolution: 'Está bien así.', resolved_at: expect.any(Date) });
    // The phone sends an old report again: it stays closed.
    expect((await report(t.carla, 2, 'confusing')).status).toBe('duplicate');
    expect((await list(t.maria)).reports).toMatchObject([{ cardId: 2, reporterCount: 1 }]);
  });

  it('answers once when it is dismissed twice at the same time', async () => {
    const { serverId: lastReportId } = await report(t.luis, 2, 'confusing');
    const both = await Promise.all([dismiss(2, { lastReportId }), dismiss(2, { lastReportId })]);
    expect(both.map((r) => r.status)).toEqual([204, 204]);
    expect(await answers()).toHaveLength(1);
  });

  it('leaves the inappropriate content to the administrator, who answers too', async () => {
    const { serverId: alone } = await report(t.luis, 1, 'inappropriate');
    expect((await dismiss(1, { lastReportId: alone })).body.error.code).toBe('REPORT_FOR_ADMIN');
    const { serverId: lastReportId } = await report(t.carla, 1, 'confusing');
    expect((await list(t.maria)).reports).toMatchObject([{ cardId: 1, canDismiss: true }]);
    expect((await dismiss(1, { lastReportId })).status).toBe(204);
    expect((await save(1, { cards: [{ ...(await cardOf(1, 1)), front: 'Otra pregunta' }] })).status).toBe(200);
    expect(await statuses(1)).toEqual(['open', 'dismissed']);

    await report(t.carla, 1, 'wrong_answer');
    const pedro = await t.tokenOf(1);
    const keep = () => t.send('post', '/admin/institutions/1/moderation/decks/1/keep', pedro);
    expect([(await keep()).status, (await keep()).status]).toEqual([200, 200]);
    expect(await statuses(1)).toEqual(['dismissed', 'dismissed', 'open']);
    expect((await answers()).map((n) => [n.user_id, n.body])).toEqual([
      [3, 'Tu reporte de «Otra pregunta»: Mazo revisado y mantenido.'],
      [4, 'Tu reporte de «Tarjeta 1»: Se revisó y la tarjeta queda igual.'],
    ]);
  });

  it('closes them when the author corrects the card, and nobody loses their progress', async () => {
    const card = await cardOf(1, 2);
    await fails(2, 3, 9);
    const progress = () => t.query('SELECT * FROM card_state WHERE card_id = 2 ORDER BY student_id');
    const before = await progress();
    await report(t.luis, 2, 'wrong_answer');
    await report(t.carla, 3, 'confusing');

    // Moving it to another unit does not correct it.
    await save(1, { cards: [{ ...card, unitId: 1 }] });
    expect(await statuses(2)).toEqual(['open']);
    for (let i = 0; i < 2; i += 1) {
      expect((await save(1, { cards: [{ ...card, back: 'Una con muchas' }] })).status).toBe(200);
      expect(await statuses(2)).toEqual(['fixed']);
      expect(await answers()).toEqual([{ user_id: 3, body: `Tu reporte de «${front}»: Se corrigió la tarjeta.`, link: null }]);
    }
    expect(await t.query('SELECT reviewer_id FROM error_report WHERE card_id = 2')).toEqual([{ reviewer_id: 2 }]);
    expect(await progress()).toEqual(before);
    expect(await statuses(3)).toEqual(['open']);
  });

  it('does not show a card to who can no longer see it', async () => {
    const card = await cardOf(2, 4, t.maria);
    await report(t.luis, 4, 'confusing');
    await report(t.carla, 1, 'confusing');
    await t.query(`UPDATE membership SET status = 'removed' WHERE user_id = 4 AND institution_id = 1`);
    const { serverId: lastReportId } = await report(t.luis, 1, 'confusing');
    await dismiss(1, { lastReportId });
    await t.query(`UPDATE membership SET status = 'active' WHERE user_id = 4 AND institution_id = 1`);
    expect((await answers()).map((n) => n.user_id)).toEqual([3]);
    await save(2, { visibility: 'private', cards: [{ ...card, front: 'Ahora es solo mía' }] }, t.carla);
    expect((await answers()).map((n) => n.body)).toContain('Tu reporte: Se corrigió la tarjeta.');
    await save(2, { visibility: 'section', cards: [card] }, t.carla);
  });

  it.each([
    ['left the section', `UPDATE enrollment SET status = 'removed', ended_at = LOCALTIMESTAMP WHERE student_id = 3`, `UPDATE enrollment SET status = 'active', ended_at = NULL WHERE student_id = 3`],
    ['lost the deck to the moderation', 'UPDATE deck SET is_hidden = TRUE WHERE deck_id = 2', 'UPDATE deck SET is_hidden = FALSE WHERE deck_id = 2'],
  ])('does not quote the corrected card to who %s', async (_, lose, recover) => {
    const card = await cardOf(2, 4);
    await report(t.luis, 4, 'confusing');
    await report(t.maria, 4, 'confusing');
    await t.query(lose);
    const tables = await t.pull(t.luis);
    expect((await save(2, { cards: [{ ...card, front: 'Texto nuevo' }] }, t.carla)).status).toBe(200);
    await t.query(recover);
    expect(tables.card.map((c) => c.card_id)).not.toContain(4);
    const seen = lose.includes('enrollment') ? 'Tu reporte de «Texto nuevo»: Se corrigió la tarjeta.' : 'Tu reporte: Se corrigió la tarjeta.';
    expect((await answers()).map((n) => [n.user_id, n.body])).toEqual([[2, seen], [3, 'Tu reporte: Se corrigió la tarjeta.']]);
    await save(2, { cards: [card] }, t.carla);
  });

  it('closes them when the whole deck is deleted, except the inappropriate content', async () => {
    const body = { subjectId: 1, name: 'Para borrar', visibility: 'section', cards: ['A', 'B'].map((f) => ({ type: 'basic', front: f, back: f })) };
    const { deckId, cards } = (await t.send('post', '/institutions/1/decks', t.carla, body)).body.deck;
    const [a, b] = cards.map((c: Row) => c.cardId);
    await report(t.luis, a, 'confusing');
    await report(t.luis, b, 'wrong_answer');
    await report(t.luis, b, 'inappropriate');
    const remove = () => t.send('delete', `/institutions/1/decks/${deckId}`, t.carla);
    expect([(await remove()).status, (await remove()).status]).toEqual([204, 404]);
    expect([await statuses(a), await statuses(b)]).toEqual([['fixed'], ['fixed', 'open']]);
    // One notice, not two that say the same: they can no longer see the cards.
    expect(await answers()).toEqual([{ user_id: 3, body: 'Tu reporte: Su autor eliminó el mazo.', link: null }]);
    expect((await report(t.luis, a, 'missing_answer')).status).toBe('rejected');
  });

  it('does not take completed options for a correction, and closes them when the card is deleted', async () => {
    await t.query('DELETE FROM card_option WHERE card_id = 2');
    const card = await cardOf(1, 2);
    expect(card.options).toEqual([]);
    await report(t.luis, 2, 'confusing');
    await report(t.luis, 2, 'inappropriate');
    await save(1, { cards: [card] });
    expect(await statuses(2)).toEqual(['open', 'open']);
    expect((await save(1, { deletedCardIds: [2] })).status).toBe(200);
    expect(await statuses(2)).toEqual(['fixed', 'open']);
    await t.query('UPDATE card SET is_active = TRUE WHERE card_id = 2');
  });

  it('belongs to the author, inside the active institution and while it is not suspended', async () => {
    await t.query('INSERT INTO deck_assignment (deck_id, section_id) VALUES (2, 1)');
    const { serverId: lastReportId } = await report(t.luis, 4, 'confusing');
    const code = async (...args: Parameters<typeof dismiss>) => (await dismiss(...args)).body.error?.code;
    // The teacher of the section only reads them; nobody can tell a card of others from a missing one.
    for (const token of [t.maria, t.luis, t.colleague]) expect(await code(4, { lastReportId }, token)).toBe('REPORT_NOT_FOUND');
    expect(await code(4, { lastReportId: lastReportId - 1 }, t.carla)).toBe('REPORT_NOT_FOUND');
    expect(await code(3, { lastReportId }, t.carla)).toBe('REPORT_NOT_FOUND');
    expect(await code(4, { lastReportId }, t.outsider)).toBe('NOT_A_MEMBER');
    const other = await t.send('post', `/institutions/2/reports/cards/3/dismiss`, t.maria, { lastReportId });
    expect(other.body.error.code).toBe('REPORT_NOT_FOUND');
    for (const [field, body] of [
      ['lastReportId', {}],
      ['lastReportId', { lastReportId: 'x' }],
      ['response', { lastReportId, response: 'x'.repeat(121) }],
      ['response', { lastReportId, response: 'a\0b' }],
    ] as const) {
      expect((await dismiss(4, body, t.carla)).body.error.fields).toHaveProperty(field);
    }
    await t.query(`UPDATE institution SET status = 'suspended' WHERE institution_id = 1`);
    expect(await code(4, { lastReportId }, t.carla)).toBe('INSTITUTION_SUSPENDED');
    await t.query(`UPDATE institution SET status = 'active' WHERE institution_id = 1`);
    expect(await statuses(4)).toEqual(['open']);
    expect((await dismiss(4, { lastReportId, response: 'x'.repeat(120) }, t.carla)).status).toBe(204);
  });
});
