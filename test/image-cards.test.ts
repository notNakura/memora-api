// Image cards with covered zones in the deck editor (RF-05). The images alone: test/images.test.ts.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { deleteUnusedImages, MAX_DECK_IMAGES, PERSON_MEGABYTES } from '../src/images/usage.js';
import { ASSESSMENTS, inHours, type Row, setupAssessments } from './fixtures/assessments.js';
import { png } from './fixtures/images.js';

const DECKS = '/institutions/1/decks';
let t: Awaited<ReturnType<typeof setupAssessments>>;
beforeAll(async () => {
  t = await setupAssessments();
});
afterAll(() => t.close());

let shade = 0;
const upload = async (token: string) => {
  shade += 1;
  const res = await t.send('post', '/institutions/1/images', token).set('Content-Type', 'image/png').send(png({ shade }));
  expect(res.status).toBe(201);
  return res.body.image.imageId as string;
};
const nucleus = { x: 0.1, y: 0.2, width: 0.25, height: 0.1, text: 'Núcleo' };
const membrane = { x: 0.5, y: 0.6, width: 0.5, height: 0.4, text: 'Membrana' };
const imageCard = (imageId: string | null, more: object = {}) => ({
  ...{ type: 'image_occlusion', front: 'Partes de la célula', unitId: 1, imageId, zones: [nucleus, membrane] },
  ...more,
});
const basic = (front: string) => ({ type: 'basic', front, back: `R ${front}` });
const post = (token: string, cards: object[], more: object = {}) =>
  t.send('post', DECKS, token, { subjectId: 1, name: 'Célula', visibility: 'section', cards, ...more });
const create = async (token: string, cards: object[], more: object = {}) => {
  const res = await post(token, cards, more);
  expect(res.status).toBe(201);
  return res.body.deck as Row;
};
const patch = (token: string, deckId: number, body: object) => t.send('patch', `${DECKS}/${deckId}`, token, body);
const inPhone = async (token: string, cardId: number) => (await t.pull(token)).card.find((c) => c.card_id === cardId);
const statusOf = async (imageId: string, token: string) => (await t.send('get', `/images/${imageId}`, token)).status;

describe('an image card', () => {
  it('is created like the others and reaches the phone with its image and its zones', async () => {
    const imageId = await upload(t.carla);
    const deck = await create(t.carla, [imageCard(imageId), ...['A', 'B', 'C', 'D'].map(basic)]);
    const [card, ...others] = deck.cards;
    expect(card).toMatchObject({ ...imageCard(imageId), back: 'Núcleo · Membrana', version: 1, options: [] });
    // Its text is never a wrong option of another card.
    expect(others.map((c: Row) => [c.imageId, c.zones, c.options.length])).toEqual(others.map(() => [null, [], 4]));
    expect(JSON.stringify(others)).not.toContain('Núcleo');

    await t.query('INSERT INTO deck_subscription (student_id, deck_id) VALUES (3, $1)', [deck.deckId]);
    expect(await inPhone(t.luis, card.cardId)).toMatchObject({ image_id: imageId, image_zones: [nucleus, membrane], back: 'Núcleo · Membrana' });
    expect(await statusOf(imageId, t.luis)).toBe(200);
    expect(await t.query('SELECT status FROM card_state WHERE card_id = $1', [card.cardId])).toEqual([{ status: 'new' }]);

    // Who may add the deck and the teacher who endorses it read it whole.
    const expected = { cardId: card.cardId, imageId, zones: [nucleus, membrane] };
    expect((await t.send('get', `${DECKS}/${deck.deckId}`, t.luis)).body.deck.preview[0]).toMatchObject(expected);
    const read = await t.send('get', `/institutions/1/teacher/decks/${deck.deckId}/cards`, t.maria);
    expect(read.body.cards[0]).toMatchObject(expected);
    expect(await statusOf(imageId, t.maria)).toBe(200);
  });

  it('is edited like the others: the progress stays and only a real change is a new version', async () => {
    const [first, second] = [await upload(t.carla), await upload(t.carla)];
    const { deckId, cards } = await create(t.carla, [imageCard(first), basic('A')]);
    const { cardId } = cards[0];
    await t.query(`INSERT INTO card_state (student_id, card_id, status, stability, difficulty) VALUES (3, $1, 'review', 9, 5)`, [cardId]);
    const save = async (more: object) => {
      const res = await patch(t.carla, deckId, { cards: [{ cardId, ...imageCard(first), ...more }] });
      expect(res.status).toBe(200);
      return res.body.deck.cards[0];
    };
    expect((await save({})).version).toBe(1);
    expect((await save({ imageId: first.toUpperCase() })).version).toBe(1);
    expect((await save({ zones: [{ ...nucleus, x: 0.100004 }, membrane] })).version).toBe(1); // less than a pixel
    expect(await save({ zones: [{ ...nucleus, x: 0.3 }] })).toMatchObject({ version: 2, zones: [{ ...nucleus, x: 0.3 }], back: 'Núcleo' });
    expect(await save({ imageId: second })).toMatchObject({ version: 3, imageId: second });
    expect(await statusOf(first, t.luis)).toBe(404);
    expect(await t.query('SELECT status FROM card_state WHERE card_id = $1 AND student_id = 3', [cardId])).toEqual([{ status: 'review' }]);

    const plain = { ...basic('Ya sin imagen'), imageId: null, zones: [] };
    expect(await save(plain)).toMatchObject({ type: 'basic', imageId: null, zones: [], back: plain.back });
    expect(await save({})).toMatchObject({ type: 'image_occlusion', imageId: first, options: [] });
  });

  it('says in Spanish what is wrong with it', async () => {
    const imageId = await upload(t.carla);
    const wrong: [object, string, string][] = [
      [{ imageId: null }, 'imageId', 'elige una imagen.'],
      [{ imageId: 'https://ejemplo.test/a.png' }, 'imageId', 'la imagen no es válida.'],
      [{ zones: [] }, 'zones', 'tapa al menos una zona de la imagen.'],
      [{ zones: Array(21).fill(nucleus) }, 'zones', 'puedes tapar hasta 20 zonas.'],
      [{ zones: [{ ...nucleus, x: -0.1 }] }, 'zones', 'hay una zona tapada fuera de la imagen.'],
      [{ zones: [{ ...nucleus, x: 0.9 }] }, 'zones', 'hay una zona tapada fuera de la imagen.'],
      [{ zones: [{ ...nucleus, width: 0 }] }, 'zones', 'hay una zona tapada demasiado pequeña.'],
      [{ zones: [{ ...nucleus, y: '0.2' }] }, 'zones', 'una zona tapada no es válida.'],
      [{ zones: [{ ...nucleus, text: ' ' }] }, 'zones', 'escribe el texto de cada zona tapada.'],
      [{ zones: [{ ...nucleus, text: 'x'.repeat(101) }] }, 'zones', 'el texto de cada zona puede tener hasta 100 caracteres.'],
      [{ zones: Array(20).fill({ ...nucleus, text: 'x'.repeat(100) }) }, 'zones', 'los textos de las zonas son demasiado largos en total: acorta algunos.'],
      [{ options: [{ text: 'Sí', isCorrect: true }, { text: 'No', isCorrect: false }] }, 'options', 'las tarjetas de imagen no llevan opciones: el texto va en cada zona.'],
      [basic('Otra'), 'imageId', 'solo las tarjetas de imagen con zonas tapadas llevan una imagen.'],
      [{ type: 'basic', imageId: null, zones: [] }, 'back', 'falta el reverso.'],
    ];
    const res = await post(t.carla, wrong.map(([more]) => imageCard(imageId, more)));
    expect(res.status).toBe(400);
    expect(res.body.error.fields).toEqual(Object.fromEntries(wrong.map(([, key, message], i) => [`cards.${i}.${key}`, `Tarjeta ${i + 1}: ${message}`])));
    // Up to the edge, in spite of the decimals.
    const edge = { ...nucleus, x: 0.7, width: 0.30000000000000004 };
    expect((await create(t.carla, [imageCard(imageId, { zones: [edge] })])).cards[0].zones[0].width).toBe(0.3);
  });

  it('only takes an image its author uploaded or can see', async () => {
    const imageId = await upload(t.carla);
    const refused = async (token: string, id: string) => {
      const res = await post(token, [basic('A'), imageCard(id)]);
      expect([res.status, res.body.error?.fields]).toEqual([400, { 'cards.1.imageId': 'Tarjeta 2: no encontramos su imagen: súbela de nuevo.' }]);
    };
    await refused(t.luis, imageId); // not used yet: only Carla knows it
    await refused(t.luis, '00000000-0000-4000-8000-000000000000');
    const { deckId } = await create(t.carla, [imageCard(imageId)], { visibility: 'private' });
    await refused(t.luis, imageId);
    const own = await create(t.luis, [basic('A')]);
    expect((await patch(t.luis, own.deckId, { cards: [imageCard(imageId)] })).status).toBe(400);
    await patch(t.carla, deckId, { visibility: 'section' });
    expect((await patch(t.luis, own.deckId, { cards: [imageCard(imageId)] })).status).toBe(200);

    // The one deleted because nobody used it in a day answers the same, and the phone uploads it again.
    const late = await upload(t.luis);
    await t.query(`UPDATE card_image SET uploaded_at = uploaded_at - INTERVAL '2 days'`);
    await deleteUnusedImages(t.ctx.pool);
    await refused(t.luis, late);
    expect(await statusOf(imageId, t.luis)).toBe(200);
  });
});

describe('the rest of the application', () => {
  it('copies it with its image and its zones', async () => {
    const imageId = await upload(t.carla);
    const deck = await create(t.carla, [imageCard(imageId)]);
    const copy = (await t.send('post', `${DECKS}/${deck.deckId}/copy`, t.luis)).body.deck as Row;
    expect(copy.cards).toMatchObject([imageCard(imageId)]);
    // Its author stops sharing the original: the copy keeps the image, and it can be edited.
    await patch(t.carla, deck.deckId, { visibility: 'private' });
    expect(await statusOf(imageId, t.luis)).toBe(200);
    const edited = { cardId: copy.cards[0].cardId, ...imageCard(imageId, { zones: [membrane] }) };
    expect((await patch(t.luis, copy.deckId, { cards: [edited] })).status).toBe(200);
    expect(await t.query('SELECT image_zones FROM card WHERE card_id = $1', [deck.cards[0].cardId])).toEqual([{ image_zones: [nucleus, membrane] }]);
  });

  it('is not a question of an assessment, which keeps what it asked when the card becomes one or changes', async () => {
    const [first, second] = [await upload(t.maria), await upload(t.maria)];
    const deck = await t.createDeck();
    await patch(t.maria, deck.deckId, { cards: [imageCard(first)] });
    const all = await t.createDraft(deck.deckId, { questionCount: 12 });
    expect(all.questions.map((q: Row) => q.cardFront)).not.toContain('Partes de la célula');

    const exam = await t.createDraft(deck.deckId);
    const [asked, other] = exam.questions;
    // No rule makes a question of an image card today, but if one had it, it would keep its image.
    await t.query(`UPDATE card SET type = 'image_occlusion', image_id = $2, image_zones = $3 WHERE card_id = $1`, [
      other.cardId, first, JSON.stringify([nucleus]),
    ]);
    await t.query(`UPDATE assessment SET status = 'published', opens_at = $2, closes_at = $3 WHERE assessment_id = $1`, [
      exam.assessmentId, inHours(-1), inHours(5),
    ]);
    const cards = [asked, other].map((q: Row) => ({ cardId: q.cardId, ...imageCard(second) }));
    expect((await patch(t.maria, deck.deckId, { cards })).status).toBe(200);
    const kept = (await t.send('get', `${ASSESSMENTS}/${exam.assessmentId}`, t.maria)).body.assessment.questions as Row[];
    expect(kept[0]).toMatchObject({ prompt: asked.prompt, options: asked.options });
    expect(await inPhone(t.luis, kept[0].cardId)).toMatchObject({ type: 'basic', image_id: null, image_zones: null });
    expect(await inPhone(t.luis, kept[1].cardId)).toMatchObject({ is_active: false, image_id: first, image_zones: [nucleus] });
    expect(await inPhone(t.luis, asked.cardId)).toMatchObject({ is_active: true, image_id: second });
    expect(await statusOf(first, t.luis)).toBe(200);
  });

  it('has a limit of images per deck, and the one of the person also counts what they copy', async () => {
    const images = await t.query(
      `INSERT INTO card_image (owner_id, mime_type, width, height, sha256, data)
       SELECT 4, 'image/png', 1, 1, decode(md5('deck' || n), 'hex'), '\\x00' FROM generate_series(1, $1::int) n RETURNING image_id`,
      [MAX_DECK_IMAGES + 1],
    );
    const cards = images.map((i) => imageCard(i.image_id));
    const refused = await post(t.carla, cards);
    expect([refused.status, refused.body.error.code]).toEqual([409, 'DECK_IMAGES']);
    // The same image in several cards counts once.
    const deck = await create(t.carla, [...cards.slice(1), cards[1], cards[1]]);
    const more = await patch(t.carla, deck.deckId, { cards: [cards[0]] });
    expect([more.status, more.body.error.code]).toEqual([409, 'DECK_IMAGES']);
    const swap = { cards: [cards[0]], deletedCardIds: [deck.cards.at(-3).cardId] };
    expect((await patch(t.carla, deck.deckId, swap)).status).toBe(200);

    await t.query(
      `INSERT INTO card_image (owner_id, mime_type, width, height, sha256, data)
       SELECT 3, 'image/png', 1, 1, decode(md5('person' || n), 'hex'), convert_to(repeat('x', 1024 * 1024), 'UTF8') FROM generate_series(1, $1::int) n`,
      [PERSON_MEGABYTES],
    );
    const copy = await t.send('post', `${DECKS}/${deck.deckId}/copy`, t.luis);
    expect([copy.status, copy.body.error.code]).toEqual([409, 'IMAGE_QUOTA']);
    // They can still save anything without images.
    expect((await post(t.luis, [basic('A')])).status).toBe(201);
  });
});
