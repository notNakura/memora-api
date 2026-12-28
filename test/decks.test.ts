// Deck editor (RF-05, RF-07, RF-31): /institutions/:institutionId/decks and what /sync/pull delivers.
// Sample data: María (2) teaches Sección 1 of SI3 (subject 1); Luis (3) and Carla (4) are enrolled in it.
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
let otherSection: { id: number; accessToken: string };

const tokenOf = async (userId: number) => {
  const { rows } = await ctx.pool.query('SELECT password_hash FROM app_user WHERE user_id = $1', [userId]);
  const tokens = createTokenService(ctx.config.jwtSecret, { access: '15m', refresh: '30d' });
  return (await tokens.issue(userId, rows[0].password_hash)).accessToken;
};
const send = (method: 'post' | 'patch' | 'delete', path: string, token: string, body?: object) =>
  request(ctx.app)[method](path).set('Authorization', `Bearer ${token}`).send(body);
const create = (token: string, body: object, institutionId = 1) =>
  send('post', `/institutions/${institutionId}/decks`, token, body);
const pull = async (token: string) =>
  (await request(ctx.app).get('/sync/pull').set('Authorization', `Bearer ${token}`)).body.tables as Record<string, Row[]>;
const count = async (sql: string, params: unknown[] = []) => (await ctx.pool.query(sql, params)).rowCount;

const basic = {
  type: 'basic',
  front: '¿Qué es una tupla?',
  back: 'Una fila',
  unitId: 1,
  options: [
    { text: 'Una fila', isCorrect: true },
    { text: 'Una columna', isCorrect: false },
    { text: 'Un índice', isCorrect: false },
  ],
};
const cloze = { type: 'cloze', front: 'Una clave ____ apunta a otra tabla.', back: 'foránea' };
const ordering = { type: 'ordering', front: 'Ordena el diseño', back: 'Conceptual|Lógico|Físico' };
const deck = { subjectId: 1, name: 'Relacional', description: 'Repaso', visibility: 'private', cards: [basic, cloze, ordering] };

beforeAll(async () => {
  ctx = await createTestContext();
  [maria, luis, carla] = await Promise.all([2, 3, 4].map(tokenOf));
  otherSection = await signUpComplete(ctx);
  await ctx.pool.query(
    `INSERT INTO membership (user_id, institution_id, role) VALUES (${otherSection.id}, 1, 'student');
     INSERT INTO section (subject_id, term_id, teacher_id, name, join_code) VALUES (1, 1, NULL, 'Sección 2', 'SK3B27');
     INSERT INTO enrollment (section_id, student_id) VALUES (2, ${otherSection.id});
     INSERT INTO subject (area_id, code, name) VALUES (3, 'ING1', 'Inglés 1');`,
  );
});
afterAll(() => ctx.close());

describe('POST /institutions/:institutionId/decks', () => {
  it('creates the deck, its cards in order, their options and the Nueva state of the author', async () => {
    const res = await create(luis, deck);
    expect(res.status).toBe(201);
    expect(res.body.deck).toMatchObject({ subjectId: 1, name: 'Relacional', description: 'Repaso', visibility: 'private' });
    expect(res.body.deck.cards).toMatchObject([
      // Completed with the answer of another card; the cloze has only one other answer to take, so it stays without them.
      { ...basic, options: [...basic.options, { text: 'foránea', isCorrect: false }], version: 1 },
      { ...cloze, unitId: null, options: [] },
      { ...ordering, options: [] },
    ]);
    const cardIds = res.body.deck.cards.map((c: Row) => c.cardId);
    const states = await ctx.pool.query('SELECT student_id, status FROM card_state WHERE card_id = ANY($1)', [cardIds]);
    expect(states.rows).toEqual(cardIds.map(() => ({ student_id: 3, status: 'new' })));

    const mine = await pull(luis);
    expect(mine.deck.map((d) => d.deck_id)).toContain(res.body.deck.deckId);
    expect(mine.card.filter((c) => c.deck_id === res.body.deck.deckId)).toHaveLength(3);
    expect(mine.card_option.filter((o) => o.card_id === cardIds[0])).toHaveLength(4);
  });

  it('names the card with the error in Spanish and saves nothing', async () => {
    const before = await count('SELECT 1 FROM deck');
    const res = await create(maria, {
      ...deck,
      name: ' ',
      cards: [
        basic,
        { ...basic, back: '' },
        { ...cloze, front: 'Sin espacio' },
        { ...ordering, back: 'Un paso' },
        { ...basic, options: basic.options.map((o) => ({ ...o, isCorrect: true })) },
        { ...basic, type: 'image_occlusion' },
      ],
    });
    expect(res.status).toBe(400);
    expect(res.body.error.fields).toMatchObject({
      name: 'Escribe el nombre del mazo.',
      'cards.1.back': 'Tarjeta 2: falta el reverso.',
      'cards.2.front': 'Tarjeta 3: marca el espacio por completar con ____.',
      'cards.3.back': 'Tarjeta 4: escribe al menos dos pasos separados por | y sin pasos vacíos.',
      'cards.4.options': 'Tarjeta 5: marca una sola opción correcta.',
      'cards.5.type': 'Tarjeta 6: las tarjetas de imagen con zonas tapadas todavía no están disponibles.',
    });
    const unit = await create(maria, { ...deck, cards: [basic, { ...basic, unitId: 999 }] });
    expect(unit.body.error.fields).toEqual({ 'cards.1.unitId': 'Tarjeta 2: la unidad no es de la materia del mazo.' });
    expect((await create(maria, { ...deck, cards: [] })).body.error.fields.cards).toBe('Agrega al menos una tarjeta.');
    expect(await count('SELECT 1 FROM deck')).toBe(before);
  });

  it('accepts a full deck of 500 cards, larger than the usual request limit', async () => {
    const cards = Array.from({ length: 500 }, (_, i) => ({ ...basic, front: `${i} ${'x'.repeat(300)}` }));
    const res = await create(maria, { ...deck, cards });
    expect(res.status).toBe(201);
    expect(res.body.deck.cards.map((c: Row) => c.front)).toEqual(cards.map((c) => c.front));
  });

  it('requires a subject of the caller and an active student or teacher membership', async () => {
    // Anatomía (2): same institution, no section of Luis. Inglés 1 (3): another institution.
    for (const subjectId of [2, 3, 999]) {
      const res = await create(luis, { ...deck, subjectId });
      expect(res.status).toBe(400);
      expect(res.body.error.fields).toHaveProperty('subjectId');
    }
    expect((await create(carla, deck, 2)).body.error.code).toBe('NOT_A_MEMBER');
    expect((await create(await tokenOf(8), deck)).body.error.code).toBe('NOT_A_MEMBER'); // pending
    expect((await create(await tokenOf(1), deck)).body.error.code).toBe('ROLE_REQUIRED'); // only administrator
  });
});

describe('visibility in /sync/pull', () => {
  const sees = async (token: string, deckId: number) => {
    const t = await pull(token);
    const seen = t.deck.some((d) => d.deck_id === deckId);
    expect(t.card.some((c) => c.deck_id === deckId)).toBe(seen);
    return seen;
  };

  it('delivers a studied deck only to the people its visibility reaches', async () => {
    const outsider = await signUpComplete(ctx);
    const reach: Record<string, boolean[]> = {};
    for (const visibility of ['private', 'section', 'institution']) {
      const { deckId } = (await create(carla, { ...deck, visibility })).body.deck;
      await ctx.pool.query('INSERT INTO deck_subscription (student_id, deck_id) SELECT unnest($1::int[]), $2', [
        [3, otherSection.id, outsider.id],
        deckId,
      ]);
      reach[visibility] = [];
      for (const token of [carla, luis, otherSection.accessToken, outsider.accessToken]) {
        reach[visibility].push(await sees(token, deckId));
      }
    }
    // Author, same section, another section of the subject, another institution.
    expect(reach).toEqual({
      private: [true, false, false, false],
      section: [true, true, false, false],
      institution: [true, true, true, false],
    });
  });

  it('delivers an assigned section deck to that section, even if its author is not in it', async () => {
    const { deckId } = (await create(maria, { ...deck, visibility: 'section' })).body.deck;
    expect(await sees(otherSection.accessToken, deckId)).toBe(false);
    await ctx.pool.query('INSERT INTO deck_assignment (deck_id, section_id) VALUES ($1, 2)', [deckId]);
    expect(await sees(otherSection.accessToken, deckId)).toBe(true);
    expect(await sees(luis, deckId)).toBe(false); // neither subscribed nor assigned to Sección 1
  });
});

describe('PATCH and DELETE /institutions/:institutionId/decks/:deckId', () => {
  const pathOf = (deckId: number, institutionId = 1) => `/institutions/${institutionId}/decks/${deckId}`;
  const progress = async () => [
    (await ctx.pool.query('SELECT * FROM card_state ORDER BY student_id, card_id')).rows,
    (await ctx.pool.query('SELECT * FROM review_log ORDER BY review_id')).rows,
  ];

  it('edits the deck and only the cards that changed, without touching anyone progress', async () => {
    const before = await progress();
    const { rows } = await ctx.pool.query('SELECT version, updated_at FROM card WHERE card_id IN (1, 2) ORDER BY card_id');
    const card = { type: 'basic', unitId: 2, front: '¿Qué indica 1:N?', back: 'Uno a muchos' };
    const options = [
      { text: 'Que la relación es recursiva', isCorrect: false },
      { text: 'Uno a muchos', isCorrect: true },
      { text: 'Que ambas entidades son opcionales', isCorrect: false },
      { text: 'Otra incorrecta', isCorrect: false },
    ];
    const seed = (await pull(maria)).card.find((c) => c.card_id === 1)!;
    const seedOptions = (await pull(maria)).card_option.filter((o) => o.card_id === 1);
    const same = {
      ...{ cardId: 1, type: seed.type, unitId: seed.unit_id, front: seed.front, back: seed.back },
      options: seedOptions.map((o) => ({ text: o.text, isCorrect: o.is_correct })),
    };
    const res = await send('patch', pathOf(1), maria, {
      description: null,
      cards: [same, { cardId: 2, ...card, options }],
    });
    expect(res.status).toBe(200);
    expect(res.body.deck).toMatchObject({ name: 'Modelo Entidad-Relación', description: null, visibility: 'section' });
    expect(res.body.deck.cards[0].version).toBe(rows[0].version);
    expect(res.body.deck.cards[1]).toMatchObject({ ...card, version: rows[1].version + 1 });
    // Card 2 was asked in an assessment, which keeps its options 5 to 8 (test/asked-cards.test.ts): these are new.
    expect(res.body.deck.cards[1].options.map(({ text, isCorrect }: Row) => ({ text, isCorrect }))).toEqual(
      expect.arrayContaining(options),
    );
    const chosen = await ctx.pool.query('SELECT text FROM card_option WHERE option_id BETWEEN 5 AND 8 ORDER BY option_id');
    expect(chosen.rows.map((o) => o.text)).toContain('Que hay una sola tabla');
    // Edited again, with nobody asked about this version: the ids stay, and a correct option stays correct.
    const ids = res.body.deck.cards[1].options.map((o: Row) => o.optionId);
    const again = await send('patch', pathOf(1), maria, {
      cards: [{ cardId: 2, ...card, options: [{ text: 'Uno a varios', isCorrect: true }, ...options.filter((o) => !o.isCorrect)] }],
    });
    const edited = again.body.deck.cards[1].options;
    expect(edited.map((o: Row) => o.optionId)).toEqual(ids);
    expect(edited.find((o: Row) => o.isCorrect)).toEqual({ ...res.body.deck.cards[1].options.find((o: Row) => o.isCorrect), text: 'Uno a varios' });
    const after = await ctx.pool.query('SELECT updated_at FROM card WHERE card_id IN (1, 2) ORDER BY card_id');
    expect(after.rows[0].updated_at).toEqual(rows[0].updated_at);
    expect(after.rows[1].updated_at > rows[1].updated_at).toBe(true);
    expect(await progress()).toEqual(before);

    const steps = { ...card, type: 'ordering', back: 'Uno|Muchos', options: [] };
    const without = await send('patch', pathOf(1), maria, { cards: [{ cardId: 2, ...steps }] });
    expect(without.body.deck.cards[1]).toMatchObject({ type: 'ordering', options: [] });
  });

  it('adds and deletes cards in one save; deleting is logical and audited', async () => {
    const created = (await create(luis, deck)).body.deck;
    const [first, second, third] = created.cards.map((c: Row) => c.cardId);
    const res = await send('patch', pathOf(created.deckId), luis, {
      name: 'Relacional 2',
      visibility: 'section',
      cards: [{ ...cloze, front: 'Nueva ____' }, { cardId: first, ...basic, options: [] }],
      deletedCardIds: [second],
    });
    expect(res.status).toBe(200);
    expect(res.body.deck).toMatchObject({ name: 'Relacional 2', visibility: 'section', description: 'Repaso' });
    expect(res.body.deck.cards).toMatchObject([
      { cardId: first, version: 2, options: [] },
      { cardId: third, version: 1 },
      { front: 'Nueva ____', version: 1 },
    ]);
    const gone = await ctx.pool.query('SELECT is_active, version FROM card WHERE card_id = $1', [second]);
    expect(gone.rows).toEqual([{ is_active: false, version: 2 }]);
    expect(
      await count(`SELECT 1 FROM audit_log WHERE action = 'card_deleted' AND user_id = 3 AND institution_id = 1 AND record_id = $1`, [
        String(second),
      ]),
    ).toBe(1);

    const all = res.body.deck.cards.map((c: Row) => c.cardId);
    const empty = await send('patch', pathOf(created.deckId), luis, { name: 'No', deletedCardIds: all });
    expect(empty.body.error.fields.deletedCardIds).toContain('al menos una tarjeta');
    expect(await count(`SELECT 1 FROM deck WHERE deck_id = $1 AND name = 'Relacional 2'`, [created.deckId])).toBe(1);
    // Cards of another deck and deleted cards cannot be reached through this one.
    for (const cardId of [1, second]) {
      expect((await send('patch', pathOf(created.deckId), luis, { cards: [{ cardId, ...cloze }] })).status).toBe(400);
      expect((await send('patch', pathOf(created.deckId), luis, { deletedCardIds: [cardId] })).status).toBe(400);
    }
    expect((await send('patch', pathOf(created.deckId), luis, {})).status).toBe(400);
  });

  it('answers 404 to anyone but the author, and through another institution', async () => {
    const { deckId } = (await create(luis, { ...deck, visibility: 'institution' })).body.deck;
    for (const [token, institutionId] of [[carla, 1], [maria, 1], [luis, 2]] as const) {
      expect((await send('patch', pathOf(deckId, institutionId), token, { name: 'Ajeno' })).status).toBe(404);
      expect((await send('delete', pathOf(deckId, institutionId), token)).status).toBe(404);
    }
    expect(await count(`SELECT 1 FROM deck WHERE deck_id = $1 AND name = 'Relacional' AND NOT is_deleted`, [deckId])).toBe(1);
  });

  it('deletes the deck logically, audits it and stops delivering it', async () => {
    const { deckId } = (await create(carla, { ...deck, visibility: 'section' })).body.deck;
    await ctx.pool.query('INSERT INTO deck_subscription (student_id, deck_id) VALUES (3, $1)', [deckId]);
    expect((await pull(luis)).deck.some((d) => d.deck_id === deckId)).toBe(true);
    expect((await send('delete', pathOf(deckId), carla)).status).toBe(204);
    for (const token of [luis, carla]) expect((await pull(token)).deck.some((d) => d.deck_id === deckId)).toBe(false);
    expect(await count('SELECT 1 FROM deck WHERE deck_id = $1 AND is_deleted', [deckId])).toBe(1);
    expect(await count('SELECT 1 FROM card WHERE deck_id = $1', [deckId])).toBe(3);
    expect(
      await count(`SELECT 1 FROM audit_log WHERE action = 'deck_deleted' AND user_id = 4 AND institution_id = 1 AND record_id = $1`, [
        String(deckId),
      ]),
    ).toBe(1);
    expect((await send('delete', pathOf(deckId), carla)).status).toBe(404);
  });

  it('is read-only while the institution is suspended', async () => {
    const { deckId } = (await create(luis, deck)).body.deck;
    await ctx.pool.query(`UPDATE institution SET status = 'suspended' WHERE institution_id = 1`);
    const answers = [
      await create(luis, deck),
      await send('patch', pathOf(deckId), luis, { name: 'Otro' }),
      await send('delete', pathOf(deckId), luis),
    ];
    expect(answers.map((r) => r.body.error?.code)).toEqual(Array(3).fill('INSTITUTION_SUSPENDED'));
    expect((await pull(luis)).deck.some((d) => d.deck_id === deckId)).toBe(true);
    await ctx.pool.query(`UPDATE institution SET status = 'active' WHERE institution_id = 1`);
  });
});
