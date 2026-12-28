// Decks beyond the editor (RF-07, RF-25, RF-55): creation without duplicates, and what /sync accepts and delivers.
// Sample data: María (2) teaches Sección 1 of SI3 (subject 1, units 1-3); Luis (3) and Carla (4) are enrolled in it.
// Deck 1 is María's and is assigned to it; deck 2 is Carla's, endorsed by María.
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
/** Deck of institution 2 that its whole institution sees. */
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

  it('refuses an identifier spent on a deck of another institution or a deleted one', async () => {
    const clientId = randomUUID();
    const { deckId } = await create(luis, { clientId });
    const code = async (path: string) => (await send('post', path, luis, { ...deck, clientId })).body.error?.code;
    expect(await code('/institutions/2/decks')).toBe('CLIENT_ID_USED');
    await send('delete', `${DECKS}/${deckId}`, luis);
    expect(await code(DECKS)).toBe('CLIENT_ID_USED');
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
