// The four options of each card (docs/06_importacion_csv.md): completed when the deck is saved, coherent after an edit.
// Sample data: María (2) is the author of deck 1, whose cards 1 and 2 were used in an assessment and card 3 has no options.
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTokenService } from '../src/auth/tokens.js';
import { completeOptions } from '../src/decks/options.js';
import { createTestContext } from './helpers.js';

type Row = Record<string, any>;
let ctx: Awaited<ReturnType<typeof createTestContext>>;
let maria: string;

const DECKS = '/institutions/1/decks';
const send = (method: 'post' | 'patch', path: string, body?: object) =>
  request(ctx.app)[method](path).set('Authorization', `Bearer ${maria}`).send(body);
const card = (back: string, more: object = {}) => ({ type: 'basic', front: `¿${back}?`, back, unitId: 1, ...more });
const create = async (cards: object[]) => {
  const res = await send('post', DECKS, { subjectId: 1, name: 'Opciones', visibility: 'private', cards });
  expect(res.status).toBe(201);
  return res.body.deck as Row;
};
const edit = async (deckId: number, cards: object[], more: object = {}) => {
  const res = await send('patch', `${DECKS}/${deckId}`, { cards, ...more });
  expect(res.status).toBe(200);
  return res.body.deck as Row;
};
const plain = (c: Row) => c.options.map((o: Row) => (o.isCorrect ? `*${o.text}` : o.text));
/** The card as the editor sends it back. */
const sent = ({ cardId, type, front, back, unitId, options }: Row) => ({
  ...{ cardId, type, front, back, unitId },
  options: options.map(({ text, isCorrect }: Row) => ({ text, isCorrect })),
});

beforeAll(async () => {
  ctx = await createTestContext();
  const { rows } = await ctx.pool.query('SELECT password_hash FROM app_user WHERE user_id = 2');
  const tokens = createTokenService(ctx.config.jwtSecret, { access: '15m', refresh: '30d' });
  maria = (await tokens.issue(2, rows[0].password_hash)).accessToken;
});
afterAll(() => ctx.close());

describe('completeOptions', () => {
  let asked = 0;
  const of = (back: string, options: string[] = [], type = 'basic', unitId: number | null = 1) => ({
    ...{ type, unitId, back, front: `Pregunta ${(asked += 1)}` },
    options: options.map((text, i) => ({ text, isCorrect: i === 0 })),
  });
  const texts = (cards: Parameters<typeof completeOptions>[0]) => completeOptions(cards).map((o) => o.map((x) => x.text));

  it('takes different answers of the cards that follow, those of the same unit first', () => {
    expect(texts([of('A'), of('B', [], 'cloze', 2), of('C'), of('D'), of('E')])).toEqual([
      ['A', 'C', 'D', 'E'],
      ['B', 'C', 'D', 'E'],
      ['C', 'D', 'E', 'A'],
      ['D', 'E', 'A', 'C'],
      ['E', 'A', 'C', 'D'],
    ]);
  });

  it('ignores case and spaces, answers that do not fit and cards to put in order', () => {
    const cards = [of('Uno a N'), of('uno  A n'), of(' UNOAN'), of('x'.repeat(256)), of('P|Q', [], 'ordering'), of('B'), of('C')];
    expect(texts(cards)).toEqual([[], [], [], [], [], [], []]);
    const enough = texts([...cards, of('D')]);
    expect(enough[0]).toEqual(['Uno a N', 'B', 'C', 'D']);
    expect(enough.slice(3, 5)).toEqual([[], []]);
    expect(texts([of('é'.repeat(255)), of('B'), of('C'), of('D')])[0]).toHaveLength(4);
  });

  it('keeps what the author wrote and only adds what is missing', () => {
    const cards = [of('A', ['a', 'c']), of('B'), of('C'), of('D'), of('E')];
    expect(completeOptions(cards)[0]).toEqual([
      { text: 'a', isCorrect: true },
      { text: 'c', isCorrect: false },
      { text: 'B', isCorrect: false },
      { text: 'D', isCorrect: false },
    ]);
  });
});

describe('two cards with the same question', () => {
  it('never offer the answer of the other one as wrong', () => {
    const card = (front: string, back: string) => ({ type: 'basic', unitId: 1, front, back, options: [] });
    const cards = [card('¿Qué garantiza una PK?', 'Unicidad'), card('¿qué garantiza  una pk?', 'No nulos'), ...['A', 'B', 'C'].map((x) => card(x, x))];
    // Nor through a third card that has that same answer.
    const options = completeOptions([...cards, card('Otra', 'no nulos')]).map((o) => o.map((x) => x.text));
    expect(options.slice(0, 2)).toEqual([['Unicidad', 'A', 'B', 'C'], ['No nulos', 'A', 'B', 'C']]);
    expect(completeOptions(cards.slice(0, 4))[0]).toEqual([]); // there are not enough different answers
  });
});

describe('saving a deck', () => {
  it('completes new cards and those that were waiting for more answers', async () => {
    const few = await create([card('Fila'), card('Columna'), card('Índice')]);
    expect(few.cards.map(plain)).toEqual([[], [], []]);
    const deck = await edit(few.deckId, [card('Vista')]);
    expect(deck.cards.map(plain)).toEqual([
      ['*Fila', 'Columna', 'Índice', 'Vista'],
      ['*Columna', 'Índice', 'Vista', 'Fila'],
      ['*Índice', 'Vista', 'Fila', 'Columna'],
      ['*Vista', 'Fila', 'Columna', 'Índice'],
    ]);
    expect(deck.cards.map((c: Row) => c.version)).toEqual([1, 1, 1, 1]); // completing is not an edit
    expect(await edit(few.deckId, deck.cards.map(sent))).toMatchObject({ cards: deck.cards });
  });

  it('keeps the options coherent when the author changes the answer', async () => {
    const deck = await create(['Fila', 'Columna', 'Índice', 'Vista', 'Tabla'].map((back) => card(back)));
    const [first] = deck.cards;
    expect(plain(first)).toEqual(['*Fila', 'Columna', 'Índice', 'Vista']);
    // The editor sends the options it downloaded: the correct one follows, and the wrong one equal to it is replaced.
    const followed = (await edit(deck.deckId, [{ ...sent(first), back: 'columna' }])).cards[0];
    expect(plain(followed).sort()).toEqual(['*columna', 'Tabla', 'Vista', 'Índice']);
    expect(followed.options.map((o: Row) => o.optionId)).toEqual(first.options.map((o: Row) => o.optionId));
    // Without options they are built again; a correct option written by the author is respected.
    expect(plain((await edit(deck.deckId, [{ ...sent(followed), back: 'Tupla', options: [] }])).cards[0])).toContain('*Tupla');
    const own = [{ text: 'Registro', isCorrect: true }, { text: 'Clave', isCorrect: false }];
    const written = (await edit(deck.deckId, [{ ...sent(first), back: 'Una tupla', options: own }])).cards[0];
    expect(plain(written)).toHaveLength(4);
    expect(plain(written)).toEqual(expect.arrayContaining(['*Registro', 'Clave']));
    // An answer that does not fit in an option leaves the card without them.
    const long = { ...sent(written), back: 'y'.repeat(300), options: [] };
    expect(plain((await edit(deck.deckId, [long])).cards[0])).toEqual([]);
  });

  it('leaves the option ids with the question of an assessment that opened, and keeps the progress of everyone', async () => {
    const progress = async () => (await ctx.pool.query('SELECT * FROM card_state WHERE card_id < 5 ORDER BY 1, 2')).rows;
    const before = await progress();
    const { rows } = await ctx.pool.query('SELECT card_id AS "cardId", type, front, back, unit_id AS "unitId" FROM card WHERE card_id = 2');
    const deck = await edit(1, [{ ...rows[0], back: 'Uno a muchos', options: [] }, card('Un atributo')]);
    const used = deck.cards.find((c: Row) => c.cardId === 2)!;
    const asked = await ctx.pool.query('SELECT o.option_id FROM question q JOIN card_option o USING (card_id) WHERE q.question_id = 2 ORDER BY 1');
    expect(asked.rows.map((o) => o.option_id)).toEqual([5, 6, 7, 8]);
    expect(plain(used)[0]).toBe('*Uno a muchos');
    const cloze = deck.cards.find((c: Row) => c.cardId === 3)!;
    expect([plain(cloze)[0], cloze.options.length, cloze.version]).toEqual(['*primaria', 4, 1]);
    expect(await progress()).toEqual(before);
  });

  it('completes the copy of an older deck without writing in the original', async () => {
    await ctx.pool.query('DELETE FROM card_option WHERE card_id = 3');
    const { deck } = (await send('post', `${DECKS}/1/copy`)).body;
    expect(deck.cards.map((c: Row) => c.options.length)).toEqual([4, 4, 4, 4]);
    expect((await ctx.pool.query('SELECT 1 FROM card_option WHERE card_id = 3')).rowCount).toBe(0);
  });
});
