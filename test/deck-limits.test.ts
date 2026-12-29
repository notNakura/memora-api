// How many decks a person may have and how often they may add them (#87). People: test/fixtures/assessments.ts.
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { PERSON_DECKS } from '../src/decks/decks.service.js';
import { type Row, setupAssessments } from './fixtures/assessments.js';

let t: Awaited<ReturnType<typeof setupAssessments>>;
beforeAll(async () => {
  t = await setupAssessments();
});
afterAll(() => t.close());

const DECKS = '/institutions/1/decks';
const cards = [{ type: 'basic', front: 'A', back: 'B' }];
const inSubject = (more: object = {}) => t.send('post', DECKS, t.luis, { subjectId: 1, name: 'Mazo', visibility: 'private', cards, ...more });
const personal = (more: object = {}) => t.send('post', '/me/decks', t.luis, { name: 'Propio', cards, ...more });
const answer = (res: { status: number; body: Row }) => res.body.error?.code ?? res.status;
/** Leaves Luis (3) with this many, half of them personal. */
const fill = async (decks: number) => {
  await t.query('UPDATE deck SET is_deleted = TRUE WHERE author_id = 3');
  await t.query(`INSERT INTO deck (author_id, subject_id, name) SELECT 3, CASE WHEN n % 2 = 0 THEN 1 END, 'Mazo ' || n FROM generate_series(1, $1::int) n`, [decks]);
};
const saved = async () => (await t.query('SELECT count(*)::int AS n FROM deck WHERE author_id = 3'))[0].n;

it('creates and copies up to the limit, with or without an institution, and deleting one makes room', async () => {
  const { deckId: source } = await t.createDeck();
  const copy = () => t.send('post', `${DECKS}/${source}/copy`, t.luis);
  await fill(PERSON_DECKS);
  const before = await saved();
  const refused = await inSubject();
  expect(refused.status).toBe(409);
  expect(refused.body.error).toMatchObject({ code: 'DECK_QUOTA', message: expect.stringContaining('200 mazos') });
  expect([answer(await personal()), answer(await copy())]).toEqual(['DECK_QUOTA', 'DECK_QUOTA']);
  expect(await saved()).toBe(before);

  for (const create of [inSubject, personal, copy]) {
    const [{ id }] = await t.query('SELECT max(deck_id) AS id FROM deck WHERE author_id = 3 AND subject_id IS NULL AND NOT is_deleted');
    expect((await t.send('delete', `/me/decks/${id}`, t.luis)).status).toBe(204);
    expect(answer(await create())).toBe(201);
    expect(answer(await create())).toBe('DECK_QUOTA');
  }
});

it('is not exceeded by several at once, and a retry of the last one still gets its deck', async () => {
  await fill(PERSON_DECKS - 1);
  expect((await Promise.all([inSubject(), personal(), personal()])).map(answer).sort()).toEqual([201, 'DECK_QUOTA', 'DECK_QUOTA']);

  await fill(PERSON_DECKS - 1);
  const clientId = randomUUID();
  const same = await Promise.all([1, 2, 3].map(() => personal({ clientId })));
  expect(same.map(answer).sort()).toEqual([200, 200, 201]);
  expect(new Set(same.map((r) => r.body.deck.deckId)).size).toBe(1);
  expect(answer(await personal({ clientId }))).toBe(200);
});

it('lets whoever is already over it keep and edit what they have', async () => {
  await fill(PERSON_DECKS + 5);
  const [{ id }] = await t.query('SELECT max(deck_id) AS id FROM deck WHERE author_id = 3 AND subject_id IS NULL AND NOT is_deleted');
  expect(answer(await t.send('patch', `/me/decks/${id}`, t.luis, { name: 'Otro', cards }))).toBe(200);
  expect(answer(await personal())).toBe('DECK_QUOTA');
});

it('has a limit of requests per person, which passes the drafts of a phone and then asks to wait', async () => {
  let now = Date.now();
  const app = createApp(t.ctx.config, t.ctx.pool, { now: () => now });
  const post = (path: string, token: string) => request(app).post(path).set('Authorization', `Bearer ${token}`).send({ name: 'Mazo', cards });
  await fill(0);
  const drafts = await Promise.all(Array.from({ length: 60 }, () => post('/me/decks', t.luis)));
  expect(new Set(drafts.map((r) => r.status))).toEqual(new Set([201]));
  for (const path of ['/me/decks', DECKS, `${DECKS}/1/copy`]) {
    const late = await post(path, t.luis);
    expect([late.status, late.headers['retry-after']]).toEqual([429, '3600']);
  }
  expect((await post('/me/decks', t.carla)).status).toBe(201);
  now += 61 * 60_000;
  expect((await post('/me/decks', t.luis)).status).toBe(201);
});
