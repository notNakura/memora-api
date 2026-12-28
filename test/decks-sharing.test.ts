// Decks beyond the editor (RF-07, RF-25, RF-29, RF-55, CU-21): catalog, detail, copy, creation without duplicates, and
// what /sync accepts and delivers. Sample data: María (2) teaches Sección 1 of SI3 (subject 1, units 1-3); Luis (3)
// and Carla (4) are enrolled in it. Deck 1 is María's and is assigned to it; deck 2 is Carla's, endorsed by María.
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTokenService } from '../src/auth/tokens.js';
import { createTestContext, signUpComplete } from './helpers.js';

type Row = Record<string, any>;
let ctx: Awaited<ReturnType<typeof createTestContext>>;
let maria: string;
let luis: string;
let carla: string;
/** Student of institution 1 in Sección 2 of the same subject. */
let otherSection: string;
/** Student of institution 2 only, with a deck there that its whole institution sees. */
let outsider: string;
let outsiderDeck: number;

const DECKS = '/institutions/1/decks';
const tokenOf = async (userId: number) => {
  const { rows } = await ctx.pool.query('SELECT password_hash FROM app_user WHERE user_id = $1', [userId]);
  const tokens = createTokenService(ctx.config.jwtSecret, { access: '15m', refresh: '30d' });
  return (await tokens.issue(userId, rows[0].password_hash)).accessToken;
};
const get = (path: string, token: string) => request(ctx.app).get(path).set('Authorization', `Bearer ${token}`);
const send = (method: 'post' | 'patch' | 'delete', path: string, token: string, body?: object) =>
  request(ctx.app)[method](path).set('Authorization', `Bearer ${token}`).send(body);
const pull = async (token: string) => (await get('/sync/pull', token)).body.tables as Record<string, Row[]>;
const push = async (token: string, table: string, payload: object, op = 'insert') => {
  const changes = [{ id: 1, table, op, recordId: '1', payload }];
  const res = await send('post', '/sync/push', token, { device: 'Android – test', changes });
  expect(res.status).toBe(200);
  return res.body.results[0] as Row;
};
const catalog = async (token: string, query = '') => {
  const res = await get(`${DECKS}?limit=50&${query}`, token);
  expect(res.status).toBe(200);
  return res.body.decks as Row[];
};
const idsOf = (decks: Row[]) => decks.map((d) => d.deckId);
const count = async (sql: string, params: unknown[] = []) => (await ctx.pool.query(sql, params)).rowCount;
const showName = (userId: number, show: boolean) =>
  ctx.pool.query('UPDATE app_user SET show_name_publicly = $2 WHERE user_id = $1', [userId, show]);

const card = {
  type: 'basic',
  front: '¿Qué es una tupla?',
  back: 'Una fila',
  unitId: 2,
  options: [
    { text: 'Una fila', isCorrect: true },
    { text: 'Una columna', isCorrect: false },
  ],
};
const deck = { subjectId: 1, name: 'Relacional', visibility: 'private', cards: [card] };
const create = async (token: string, body: object = {}): Promise<Row> => {
  const res = await send('post', DECKS, token, { ...deck, ...body });
  expect(res.status).toBe(201);
  return res.body.deck;
};

beforeAll(async () => {
  ctx = await createTestContext();
  [maria, luis, carla] = await Promise.all([2, 3, 4].map(tokenOf));
  const second = await signUpComplete(ctx);
  const other = await signUpComplete(ctx);
  otherSection = second.accessToken;
  outsider = other.accessToken;
  const { rows } = await ctx.pool.query(
    `WITH m AS (INSERT INTO membership (user_id, institution_id, role) VALUES (${second.id}, 1, 'student'), (${other.id}, 2, 'student')),
          s AS (INSERT INTO section (subject_id, term_id, teacher_id, name, join_code) VALUES (1, 1, NULL, 'Sección 2', 'SK3B27')
                RETURNING section_id),
          e AS (INSERT INTO enrollment (section_id, student_id) SELECT section_id, ${second.id} FROM s),
          su AS (INSERT INTO subject (area_id, code, name) VALUES (3, 'ING1', 'Inglés 1') RETURNING subject_id),
          d AS (INSERT INTO deck (author_id, subject_id, name, visibility)
                SELECT ${other.id}, subject_id, 'Verbos', 'institution' FROM su RETURNING deck_id)
     INSERT INTO card (deck_id, front, back) SELECT deck_id, 'To be', 'Ser' FROM d RETURNING deck_id`,
  );
  outsiderDeck = rows[0].deck_id;
});
afterAll(() => ctx.close());

describe('GET /institutions/:institutionId/decks', () => {
  it('lists what the caller can see with author, subject, card count and endorsement', async () => {
    const found = await catalog(luis);
    expect(idsOf(found)).toEqual([2, 1]);
    const cards = await count('SELECT 1 FROM card WHERE deck_id = 2 AND is_active');
    expect(found[0]).toEqual({
      ...{ deckId: 2, name: 'Normalización – resumen', description: 'Mazo hecho por una estudiante', visibility: 'section' },
      ...{ subject: { subjectId: 1, name: 'Sistemas de Información III' }, authorName: 'Carla Rojas', isOwn: false },
      ...{ cardCount: cards, isEndorsed: true },
    });
    expect(found[1]).toMatchObject({ authorName: 'María Hernández', isEndorsed: false });
    expect((await catalog(carla)).map((d) => d.isOwn)).toEqual([true, false]);
  });

  it('shows each deck, its detail and its copy only to the people its visibility reaches', async () => {
    const reach: Record<string, boolean[]> = {};
    for (const visibility of ['private', 'section', 'institution']) {
      const { deckId } = await create(carla, { visibility });
      reach[visibility] = [];
      for (const token of [carla, luis, maria, otherSection]) {
        const seen = idsOf(await catalog(token)).includes(deckId);
        reach[visibility].push(seen);
        expect((await get(`${DECKS}/${deckId}`, token)).status).toBe(seen ? 200 : 404);
        expect((await send('post', `${DECKS}/${deckId}/copy`, token)).status).toBe(seen ? 201 : 404);
      }
    }
    // Author, same section, its teacher, another section of the subject.
    expect(reach).toEqual({
      private: [true, false, false, false],
      section: [true, true, true, false],
      institution: [true, true, true, true],
    });
  });

  it('keeps institutions apart', async () => {
    // Luis also belongs to institution 2: its decks appear only when it is the active one.
    expect(idsOf(await catalog(luis))).not.toContain(outsiderDeck);
    const there = await get('/institutions/2/decks', luis);
    expect(idsOf(there.body.decks)).toEqual([outsiderDeck]);
    for (const [path, token] of [[`${DECKS}/${outsiderDeck}`, luis], ['/institutions/2/decks/1', luis]] as const) {
      expect((await get(path, token)).body.error.code).toBe('DECK_NOT_FOUND');
      expect((await send('post', `${path}/copy`, token)).body.error.code).toBe('DECK_NOT_FOUND');
    }
    for (const path of [DECKS, `${DECKS}/1`]) expect((await get(path, outsider)).body.error.code).toBe('NOT_A_MEMBER');
    expect((await send('post', `${DECKS}/1/copy`, outsider)).body.error.code).toBe('NOT_A_MEMBER');
    expect((await get(DECKS, await tokenOf(1))).body.error.code).toBe('ROLE_REQUIRED'); // only administrator
    expect((await request(ctx.app).get(DECKS)).status).toBe(401);
  });

  it('searches by deck, subject and author without accents, never by a hidden author', async () => {
    expect(idsOf(await catalog(luis, 'q=NORMALIZACION'))).toContain(2);
    expect(await catalog(luis, `q=${encodeURIComponent('%')}`)).toEqual([]);
    expect(await catalog(luis, 'q=informacion iii')).toEqual(await catalog(luis));
    expect(idsOf(await catalog(luis, 'q=carla rojas'))).toContain(2);
    await showName(4, false);
    expect(await catalog(luis, 'q=carla rojas')).toEqual([]);
    expect((await catalog(luis)).find((d) => d.deckId === 2)!.authorName).toBeNull();
    await showName(4, true);
  });

  it('pages newest first without repeating or skipping decks when others are created meanwhile', async () => {
    for (let i = 0; i < 5; i += 1) await create(maria, { name: `Página ${i}`, visibility: 'institution' });
    const all = idsOf(await catalog(luis));
    const seen: number[] = [];
    let before: number | null = null;
    do {
      const page: request.Response = await get(`${DECKS}?limit=2${before ? `&before=${before}` : ''}`, luis);
      seen.push(...idsOf(page.body.decks));
      before = page.body.nextBefore;
      await create(maria, { name: 'Recién creado', visibility: 'institution' });
    } while (before);
    expect(seen).toEqual(all);
    for (const query of ['limit=0', 'limit=51', 'before=x', 'q=%00', 'q=a&q=b']) {
      expect((await get(`${DECKS}?${query}`, luis)).status).toBe(400);
    }
  });
});

describe('GET /institutions/:institutionId/decks/:deckId', () => {
  it('returns the units with their active cards, a preview and who endorsed it', async () => {
    const cards = [{ ...card, unitId: null }, card, card, { ...card, unitId: 1 }];
    const { deckId, cards: created } = await create(carla, { visibility: 'section', cards });
    await send('patch', `${DECKS}/${deckId}`, carla, { deletedCardIds: [created[1].cardId] });
    const res = await get(`${DECKS}/${deckId}`, luis);
    expect(res.body.deck).toMatchObject({ deckId, cardCount: 3, isEndorsed: false, endorsedBy: null, sourceDeckId: null });
    expect(res.body.deck.units.map((u: Row) => [u.unitId, u.number, u.cardCount])).toEqual([[1, 1, 1], [2, 2, 1], [null, null, 1]]);
    expect(res.body.deck.preview.map((c: Row) => c.cardId)).toEqual([0, 2, 3].map((i) => created[i].cardId));
    expect(res.body.deck.preview[0]).toEqual({ cardId: created[0].cardId, type: 'basic', front: card.front, back: card.back, imageId: null, zones: [] });

    expect((await get(`${DECKS}/2`, luis)).body.deck.endorsedBy).toBe('María Hernández');
    await showName(2, false);
    expect((await get(`${DECKS}/2`, luis)).body.deck).toMatchObject({ isEndorsed: true, endorsedBy: null });
    await showName(2, true);
  });
});

describe('POST /institutions/:institutionId/decks/:deckId/copy', () => {
  const snapshot = async (deckId: number) => [
    (await ctx.pool.query('SELECT * FROM deck WHERE deck_id = $1', [deckId])).rows,
    (await ctx.pool.query('SELECT * FROM card WHERE deck_id = $1 ORDER BY card_id', [deckId])).rows,
    (await ctx.pool.query('SELECT o.* FROM card_option o JOIN card c USING (card_id) WHERE deck_id = $1 ORDER BY option_id', [deckId])).rows,
  ];

  it('creates a private deck of the caller with the active cards and leaves the original as it was', async () => {
    const images = `WITH i AS (INSERT INTO card_image (owner_id, mime_type, width, height, sha256, data) VALUES (4, 'image/png', 1, 1, '', '') RETURNING image_id)
      UPDATE card SET type = 'image_occlusion', image_zones = '[]', image_id = (SELECT image_id FROM i) WHERE card_id = $1`;
    const source = await create(carla, { visibility: 'section', cards: [card, card, { ...card, front: 'Otra', unitId: null }] });
    await ctx.pool.query(images, [source.cards[2].cardId]);
    await send('patch', `${DECKS}/${source.deckId}`, carla, { deletedCardIds: [source.cards[1].cardId] });
    const before = await snapshot(source.deckId);

    const res = await send('post', `${DECKS}/${source.deckId}/copy`, luis);
    expect(res.status).toBe(201);
    const copy = res.body.deck;
    expect(copy).toMatchObject({ sourceDeckId: source.deckId, name: 'Relacional', visibility: 'private', subjectId: 1 });
    expect(copy.deckId).not.toBe(source.deckId);
    expect(copy.cards).toMatchObject([
      { ...card, version: 1 },
      { ...card, front: 'Otra', unitId: null, type: 'image_occlusion' },
    ]);
    expect(await count(`SELECT 1 FROM card WHERE deck_id = $1 AND image_id IS NOT NULL`, [copy.deckId])).toBe(1);
    const states = 'SELECT 1 FROM card_state WHERE student_id = 3 AND status = $2 AND card_id = ANY($1)';
    expect(await count(states, [copy.cards.map((c: Row) => c.cardId), 'new'])).toBe(2);
    expect(await snapshot(source.deckId)).toEqual(before);

    // The caller edits the copy; the original does not change and its author does not see the copy.
    const cards = [{ ...card, cardId: copy.cards[0].cardId, front: 'Editada' }];
    expect((await send('patch', `${DECKS}/${copy.deckId}`, luis, { cards })).status).toBe(200);
    expect(await snapshot(source.deckId)).toEqual(before);
    expect(idsOf(await catalog(carla))).not.toContain(copy.deckId);
  });

  it('does not copy hidden, deleted or suspended decks', async () => {
    const { deckId } = await create(carla, { visibility: 'institution' });
    const copy = async (token: string) => (await send('post', `${DECKS}/${deckId}/copy`, token)).body.error?.code;
    await ctx.pool.query('UPDATE deck SET is_hidden = TRUE WHERE deck_id = $1', [deckId]);
    expect([await copy(luis), await copy(carla)]).toEqual(['DECK_NOT_FOUND', 'DECK_HIDDEN']);
    await ctx.pool.query('UPDATE deck SET is_hidden = FALSE, is_deleted = TRUE WHERE deck_id = $1', [deckId]);
    expect([await copy(luis), await copy(carla)]).toEqual(['DECK_NOT_FOUND', 'DECK_NOT_FOUND']);
    await ctx.pool.query('UPDATE deck SET is_deleted = FALSE WHERE deck_id = $1', [deckId]);
    await ctx.pool.query(`UPDATE institution SET status = 'suspended' WHERE institution_id = 1`);
    expect(await copy(luis)).toBe('INSTITUTION_SUSPENDED');
    expect(idsOf(await catalog(luis))).toContain(deckId);
    await ctx.pool.query(`UPDATE institution SET status = 'active' WHERE institution_id = 1`);
  });
});

describe('retries with the same clientId', () => {
  it('returns the deck already created, also when the retries arrive together', async () => {
    const clientId = randomUUID();
    const body = { ...deck, clientId };
    const together = await Promise.all(Array.from({ length: 4 }, () => send('post', DECKS, luis, body)));
    expect(together.map((r) => r.status).sort()).toEqual([200, 200, 200, 201]);
    const { deckId } = together[0].body.deck;
    const retry = await send('post', DECKS, luis, body);
    expect(retry.status).toBe(200);
    expect(retry.body.deck).toMatchObject({ deckId, clientId });
    expect(new Set(together.map((r) => r.body.deck.deckId))).toEqual(new Set([deckId]));
    expect(await count('SELECT 1 FROM deck WHERE client_id = $1', [clientId])).toBe(1);
    expect(await count('SELECT 1 FROM card WHERE deck_id = $1', [deckId])).toBe(1);

    // The identifier belongs to its author: another person's is another deck, and nobody else receives it.
    const hers = await send('post', DECKS, carla, body);
    expect(hers.status).toBe(201);
    expect(hers.body.deck.deckId).not.toBe(deckId);
    expect((await pull(luis)).deck.every((d) => !('client_id' in d))).toBe(true);
    expect((await send('post', DECKS, luis, { ...deck, clientId: 'x' })).body.error.fields).toHaveProperty('clientId');
  });

  it('works for copies, and refuses an identifier spent on another deck or on a deleted one', async () => {
    const clientId = randomUUID();
    const first = await send('post', `${DECKS}/2/copy`, luis, { clientId });
    const again = await send('post', `${DECKS}/2/copy`, luis, { clientId });
    expect([first.status, again.status]).toEqual([201, 200]);
    expect(again.body).toEqual(first.body);
    const code = async (path: string, body: object) => (await send('post', path, luis, body)).body.error?.code;
    expect(await code(`${DECKS}/1/copy`, { clientId })).toBe('CLIENT_ID_USED');
    expect(await code(DECKS, { ...deck, clientId })).toBe('CLIENT_ID_USED');
    expect(await code('/institutions/2/decks', { ...deck, clientId })).toBe('CLIENT_ID_USED');
    await send('delete', `${DECKS}/${first.body.deck.deckId}`, luis);
    expect(await code(`${DECKS}/2/copy`, { clientId })).toBe('CLIENT_ID_USED');
    expect(await count('SELECT 1 FROM deck WHERE client_id = $1', [clientId])).toBe(1);
  });
});

describe('decks in /sync', () => {
  it('delivers the author name with each deck, empty when they chose not to show it', async () => {
    const names = async () => Object.fromEntries((await pull(luis)).deck.map((d) => [d.deck_id, d.author_name]));
    expect(await names()).toMatchObject({ 1: 'María Hernández', 2: 'Carla Rojas' });
    await showName(4, false);
    expect(await names()).toMatchObject({ 1: 'María Hernández', 2: null });
    await showName(4, true);
  });

  it('rejects subscriptions and reports about decks the caller cannot see', async () => {
    const hidden = await create(carla);
    const open = await create(carla, { visibility: 'institution' });
    const { rows } = await ctx.pool.query('SELECT card_id FROM card WHERE deck_id = $1', [outsiderDeck]);
    const report = (cardId: number) => ({ card_id: cardId, reason: 'confusing', reported_at: '2026-12-01T10:00:00' });
    const unseen = { status: 'rejected', reason: 'Ese mazo ya no está disponible para ti.' };
    // A private deck and a deck of another institution, against one the caller can see.
    for (const [deckId, cardId] of [[hidden.deckId, hidden.cards[0].cardId], [outsiderDeck, rows[0].card_id]]) {
      expect(await push(otherSection, 'deck_subscription', { deck_id: deckId })).toMatchObject(unseen);
      expect(await push(otherSection, 'error_report', report(cardId))).toMatchObject(unseen);
      expect(await count('SELECT 1 FROM deck_subscription WHERE deck_id = $1', [deckId])).toBe(0);
      expect(await count('SELECT 1 FROM error_report WHERE card_id = $1', [cardId])).toBe(0);
    }
    expect((await push(otherSection, 'deck_subscription', { deck_id: open.deckId })).status).toBe('applied');
    expect((await push(otherSection, 'error_report', report(open.cards[0].cardId))).status).toBe('applied');

    // Once the author closes the deck, a resent report is still settled and the subscription can be removed.
    await send('patch', `${DECKS}/${open.deckId}`, carla, { visibility: 'private' });
    expect((await push(otherSection, 'error_report', report(open.cards[0].cardId))).status).toBe('duplicate');
    expect(await push(otherSection, 'deck_subscription', { deck_id: open.deckId, exam_date: '2027-01-10' }, 'update')).toMatchObject(unseen);
    expect((await push(otherSection, 'deck_subscription', { deck_id: open.deckId }, 'delete')).status).toBe('applied');
  });

  it('accepts a report about a card that only arrived in an assessment', async () => {
    const { deckId, cards } = await create(maria);
    const report = { card_id: cards[0].cardId, reason: 'confusing' };
    expect((await push(luis, 'error_report', report)).status).toBe('rejected');
    await ctx.pool.query(
      `INSERT INTO assessment (deck_id, section_id, type, status, title)
       SELECT $1, 1, type, status, 'Con mazo privado' FROM assessment WHERE assessment_id = 1`,
      [deckId],
    );
    expect((await push(luis, 'error_report', report)).status).toBe('applied');
  });
});

describe('observations of PR #6', () => {
  it('answers 400 to the null character in any text and rejects it in /sync/push', async () => {
    const bad = 'a\0b';
    const res = await send('post', DECKS, luis, {
      ...{ ...deck, name: bad, description: bad },
      cards: [{ ...card, front: bad, back: bad }, { ...card, options: [{ text: bad, isCorrect: true }, card.options[1]] }],
    });
    expect(res.status).toBe(400);
    const fields = ['name', 'description', 'cards.0.front', 'cards.0.back', 'cards.1.options'];
    expect(Object.keys(res.body.error.fields).sort()).toEqual([...fields].sort());
    expect(res.body.error.fields['cards.0.front']).toBe(
      'Tarjeta 1: hay un carácter que no se puede guardar: escribe el texto de nuevo.',
    );
    expect((await push(luis, 'error_report', { card_id: 1, reason: 'confusing', description: bad })).status).toBe('rejected');
  });

  it('rejects an edit that repeats a cardId and saves nothing', async () => {
    const { deckId, cards } = await create(luis);
    const same = { ...card, cardId: cards[0].cardId };
    const res = await send('patch', `${DECKS}/${deckId}`, luis, { cards: [{ ...same, front: 'Uno' }, { ...same, front: 'Dos' }] });
    expect(res.status).toBe(400);
    expect(res.body.error.fields).toEqual({ 'cards.1.cardId': 'Tarjeta 2: está repetida en la solicitud.' });
    expect(await count('SELECT 1 FROM card WHERE card_id = $1 AND front = $2 AND version = 1', [same.cardId, card.front])).toBe(1);
  });
});
