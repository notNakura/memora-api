// Images of the cards: upload, who downloads them, limits and cleanup. People and sections: test/fixtures/assessments.ts.
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { deleteUnusedImages, PERSON_MEGABYTES } from '../src/images/usage.js';
import { inHours, type Row, setupAssessments } from './fixtures/assessments.js';
import { exif, jpeg, png } from './fixtures/images.js';

let t: Awaited<ReturnType<typeof setupAssessments>>;
beforeAll(async () => {
  t = await setupAssessments();
});
afterAll(() => t.close());

const upload = (token: string, file: Buffer | string, path = '/institutions/1/images', app = t.ctx.app) =>
  request(app).post(path).set('Authorization', `Bearer ${token}`).set('Content-Type', 'image/png').send(file);
let shade = 0;
/** A new image each time. */
const newImage = async (token: string) => {
  shade += 1;
  const res = await upload(token, png({ shade }));
  expect(res.status).toBe(201);
  return res.body.image.imageId as string;
};
const statusOf = async (imageId: string, token: string) => (await t.send('get', `/images/${imageId}`, token)).status;
const setImage = (cardId: number, imageId: string) =>
  t.query(`UPDATE card SET type = 'image_occlusion', image_zones = '[]', image_id = $2 WHERE card_id = $1`, [cardId, imageId]);
/** A deck of the caller whose first card has a new image. */
const deckWithImage = async (token: string, visibility = 'section') => {
  const cards = ['A', 'B'].map((front) => ({ type: 'basic', front, back: front }));
  const { deck } = (await t.send('post', '/institutions/1/decks', token, { subjectId: 1, name: 'Mapa', visibility, cards })).body as Row;
  const imageId = await newImage(token);
  await setImage(deck.cards[0].cardId, imageId);
  return { deckId: deck.deckId as number, cardId: deck.cards[0].cardId as number, imageId };
};
const exists = async (imageId: string) => (await t.query('SELECT 1 FROM card_image WHERE image_id = $1', [imageId])).length === 1;
/** The cleanup two days later. */
const cleanLater = async () => {
  await t.query(`UPDATE card_image SET uploaded_at = uploaded_at - INTERVAL '2 days'`);
  return deleteUnusedImages(t.ctx.pool);
};

describe('POST /institutions/:institutionId/images', () => {
  it('saves the image by what it is, without its hidden data, and gives it back as it was saved', async () => {
    const file = jpeg({ extra: [exif(6)] });
    const res = await upload(t.luis, file);
    expect(res.status).toBe(201);
    const { imageId, ...image } = res.body.image;
    expect(image).toEqual({ mimeType: 'image/jpeg', width: 16, height: 24, byteSize: jpeg().length + 36 });
    const back = await t.send('get', `/images/${imageId}`, t.luis);
    expect([back.status, back.headers['content-type'], back.headers['x-content-type-options'], back.headers['cache-control'], back.headers.etag])
      .toEqual([200, 'image/jpeg', 'nosniff', 'no-store', undefined]);
    expect(back.body).toHaveLength(image.byteSize);
    expect(back.body.includes('GPS')).toBe(false);

    // A retry gives the same one; another person has their own.
    const again = await upload(t.luis, file);
    expect([again.status, again.body.image.imageId]).toEqual([200, imageId]);
    expect((await upload(t.carla, file)).status).toBe(201);
  });

  it('refuses other files, large ones and people who cannot make decks', async () => {
    const answers = [
      await upload(t.luis, 'not an image'), await upload(t.luis, ''), await upload(t.luis, png().subarray(0, 60)),
      await upload(t.luis, png({ width: 5000 })), await upload(t.luis, Buffer.alloc(1024 * 1024 + 1)),
      await upload(t.outsider, png()), await upload(await t.tokenOf(1), png()), await upload('invalid', png()),
    ];
    expect(answers.map((r) => [r.status, r.body.error.code])).toEqual([
      [415, 'IMAGE_TYPE'], [415, 'IMAGE_TYPE'], [400, 'IMAGE_INVALID'], [400, 'IMAGE_DIMENSIONS'], [413, 'PAYLOAD_TOO_LARGE'],
      [403, 'NOT_A_MEMBER'], [403, 'ROLE_REQUIRED'], [401, answers[7].body.error.code],
    ]);
    await t.query(`UPDATE institution SET status = 'suspended' WHERE institution_id = 1`);
    expect((await upload(t.luis, png())).body.error.code).toBe('INSTITUTION_SUSPENDED');
    await t.query(`UPDATE institution SET status = 'active' WHERE institution_id = 1`);
  });

  it('has a limit of space per person, also with several uploads at once', async () => {
    const filled = (n: number, size: number) => t.query(
      `INSERT INTO card_image (owner_id, mime_type, width, height, sha256, data)
       SELECT 8, 'image/png', 1, 1, decode(md5($2::int || '-' || n), 'hex'), convert_to(repeat('x', $2::int), 'UTF8') FROM generate_series(1, $1) n`, [n, size]);
    await t.query(`UPDATE membership SET status = 'active' WHERE user_id = 8`);
    const uploads = async () => {
      const all = await Promise.all([1, 2, 3].map((n) => upload(t.ricardo, png({ shade: 5000 + n }))));
      return all.map((r) => r.body.error?.code ?? r.status).sort();
    };
    await filled(PERSON_MEGABYTES, 1024 * 1024 - 1);
    expect(await uploads()).toEqual([201, 'IMAGE_QUOTA', 'IMAGE_QUOTA']);
    // What nobody used is about to be deleted: it stops counting.
    await t.query(`UPDATE card_image SET uploaded_at = uploaded_at - INTERVAL '2 days' WHERE owner_id = 8`);
    expect(await uploads()).toEqual([200, 201, 201]);
    await t.query('DELETE FROM card_image WHERE owner_id = 8');
  });

  it('gives the space back at once when the card, its image or the deck goes, and only then', async () => {
    const { ricardo } = t;
    const send = (method: 'post' | 'patch' | 'delete', path: string, body?: object) => t.send(method, `/me/decks${path}`, ricardo, body);
    const fits = async () => {
      const res = await upload(ricardo, png({ shade: 6000 }), '/me/images');
      if (res.status === 201) await t.query('DELETE FROM card_image WHERE image_id = $1', [res.body.image.imageId]);
      return res.body.error?.code ?? res.status;
    };
    const zone = { x: 0, y: 0, width: 0.5, height: 0.5, text: 'Caracas' };
    const imageCard = (imageId: string) => ({ type: 'image_occlusion', front: 'Mapa', imageId, zones: [zone] });
    const basic = { type: 'basic', front: 'A', back: 'B' };
    const create = async (imageId: string) => (await send('post', '', { name: 'Mapas', cards: [imageCard(imageId), basic] })).body.deck as Row;

    const small = await newImage(ricardo);
    const [first, second, third] = [await newImage(ricardo), await newImage(ricardo), await newImage(ricardo)];
    // Each of the three takes the whole space.
    await t.query(`UPDATE card_image SET data = '' WHERE image_id = $1`, [small]);
    await t.query(`UPDATE card_image SET data = convert_to(repeat('x', $2::int), 'UTF8') WHERE image_id = ANY($1)`, [[first, second, third], PERSON_MEGABYTES * 1024 * 1024]);
    await t.query('UPDATE card_image SET uploaded_at = uploaded_at - INTERVAL \'2 days\' WHERE image_id = ANY($1)', [[second, third]]);
    const deleted = await create(first);
    expect(await fits()).toBe('IMAGE_QUOTA');
    // Whoever is at the limit still edits what they have, but adds nothing.
    const { cardId } = deleted.cards[0];
    expect((await send('patch', `/${deleted.deckId}`, { cards: [{ cardId, ...imageCard(first), front: 'Otro' }] })).status).toBe(200);
    expect((await send('patch', `/${deleted.deckId}`, { cards: [imageCard(second)] })).body.error.code).toBe('IMAGE_QUOTA');
    expect((await send('delete', `/${deleted.deckId}`)).status).toBe(204);
    expect(await fits()).toBe(201);

    const changed = await create(second);
    expect(await fits()).toBe('IMAGE_QUOTA');
    expect((await send('patch', `/${changed.deckId}`, { cards: [{ cardId: changed.cards[0].cardId, ...imageCard(small) }] })).status).toBe(200);
    expect(await fits()).toBe(201);
    const [card] = (await send('patch', `/${changed.deckId}`, { cards: [imageCard(third)] })).body.deck.cards.slice(-1);
    expect(await fits()).toBe('IMAGE_QUOTA');
    expect((await send('patch', `/${changed.deckId}`, { deletedCardIds: [card.cardId] })).status).toBe(200);
    expect(await fits()).toBe(201);
    await send('delete', `/${changed.deckId}`);
    await cleanLater();
    expect(await t.query('SELECT 1 FROM card_image WHERE owner_id = 8')).toEqual([]);
  });

  it('has a limit of requests per person', async () => {
    let now = Date.now();
    const app = createApp(t.ctx.config, t.ctx.pool, { now: () => now });
    const send = (token: string) => upload(token, 'x', undefined, app);
    for (let i = 0; i < 6; i += 1) {
      expect(new Set((await Promise.all(Array.from({ length: 50 }, () => send(t.luis)))).map((r) => r.status))).toEqual(new Set([415]));
    }
    expect((await send(t.luis)).status).toBe(429);
    expect((await send(t.carla)).status).toBe(415);
    now += 61 * 60_000;
    expect((await send(t.luis)).status).toBe(415);
  });
});

describe('GET /images/:imageId', () => {
  it('is for whoever can see the deck, until they lose it', async () => {
    const { deckId, imageId } = await deckWithImage(t.carla);
    const reach = () => Promise.all([t.carla, t.luis, t.maria, t.colleague, t.outsider].map((token) => statusOf(imageId, token)));
    expect(await reach()).toEqual([200, 200, 200, 404, 404]);
    await t.query(`UPDATE deck SET visibility = 'institution' WHERE deck_id = $1`, [deckId]);
    expect(await reach()).toEqual([200, 200, 200, 200, 404]);
    await t.query(`UPDATE enrollment SET status = 'left', ended_at = LOCALTIMESTAMP WHERE student_id = 3 AND section_id = 1`);
    await t.query(`UPDATE deck SET visibility = 'section' WHERE deck_id = $1`, [deckId]);
    expect(await reach()).toEqual([200, 404, 200, 404, 404]);
    await t.query(`UPDATE enrollment SET status = 'active', ended_at = NULL WHERE student_id = 3 AND section_id = 1`);
    await t.query('UPDATE deck SET is_hidden = TRUE WHERE deck_id = $1', [deckId]);
    expect(await reach()).toEqual([200, 404, 404, 404, 404]);
    await t.query('UPDATE deck SET is_hidden = FALSE, is_deleted = TRUE WHERE deck_id = $1', [deckId]);
    expect(await reach()).toEqual([404, 404, 404, 404, 404]);
    expect((await request(t.ctx.app).get(`/images/${imageId}`)).status).toBe(401);
    for (const id of ['1', '%00', '00000000-0000-4000-8000-000000000000']) expect(await statusOf(id, t.carla)).toBe(404);
  });

  it('before a card uses it, is only for who uploaded it', async () => {
    const imageId = await newImage(t.carla);
    expect([await statusOf(imageId, t.carla), await statusOf(imageId, t.luis), await statusOf(imageId, t.maria)]).toEqual([200, 404, 404]);
  });

  it('is also for whoever has it in an assessment, and the download of the phone names it', async () => {
    const deck = await t.createDeck();
    await t.query('DELETE FROM assessment WHERE deck_id = $1', [deck.deckId]); // its diagnostic, which never asks an image
    const exam = await t.createDraft(deck.deckId);
    const imageId = await newImage(t.maria);
    const { cardId } = exam.questions[0];
    await setImage(cardId, imageId);
    const inPhone = async (token: string) => (await t.pull(token)).card.find((c) => c.card_id === cardId)?.image_id;
    await t.query(`UPDATE deck SET visibility = 'private' WHERE deck_id = $1`, [deck.deckId]);
    expect([await statusOf(imageId, t.luis), await inPhone(t.luis)]).toEqual([404, undefined]); // a draft
    await t.query(`UPDATE assessment SET status = 'published', opens_at = $2, closes_at = $3 WHERE assessment_id = $1`, [
      exam.assessmentId, inHours(-1), inHours(5),
    ]);
    expect([await statusOf(imageId, t.luis), await inPhone(t.luis)]).toEqual([200, imageId]);
    expect([await statusOf(imageId, t.colleague), await inPhone(t.colleague)]).toEqual([404, undefined]);

    // Deleted from the deck, even with the deck: the question still shows it.
    await t.query('UPDATE card SET is_active = FALSE WHERE card_id = $1', [cardId]);
    await t.query('UPDATE deck SET is_deleted = TRUE WHERE deck_id = $1', [deck.deckId]);
    await cleanLater();
    expect([await statusOf(imageId, t.luis), await inPhone(t.luis)]).toEqual([200, imageId]);
    await t.query('DELETE FROM assessment WHERE assessment_id = $1', [exam.assessmentId]);
    expect(await statusOf(imageId, t.luis)).toBe(404);
    await cleanLater();
    expect(await exists(imageId)).toBe(false);
  });
});

describe('the cleanup', () => {
  it('waits a day for the card of an upload', async () => {
    const imageId = await newImage(t.luis);
    await deleteUnusedImages(t.ctx.pool);
    expect(await exists(imageId)).toBe(true);
    await cleanLater();
    expect(await exists(imageId)).toBe(false);
  });

  it('keeps the image while a copy uses it, although its author deletes the deck', async () => {
    const { deckId, cardId, imageId } = await deckWithImage(t.carla);
    const copy = (await t.send('post', `/institutions/1/decks/${deckId}/copy`, t.luis)).body.deck as Row;
    expect((await t.pull(t.luis)).card.find((c) => c.card_id === copy.cards[0].cardId)?.image_id).toBe(imageId);
    expect((await t.send('delete', `/institutions/1/decks/${deckId}`, t.carla)).status).toBe(204);
    await cleanLater();
    expect(await t.query('SELECT image_id FROM card WHERE card_id = $1', [cardId])).toEqual([{ image_id: null }]);
    expect([await statusOf(imageId, t.luis), await statusOf(imageId, t.carla)]).toEqual([200, 404]);

    const gone = { deletedCardIds: [copy.cards[0].cardId] };
    expect((await t.send('patch', `/institutions/1/decks/${copy.deckId}`, t.luis, gone)).status).toBe(200);
    expect(await statusOf(imageId, t.luis)).toBe(404);
    await cleanLater();
    expect(await exists(imageId)).toBe(false);
  });

  it('keeps the image of a card hidden by the moderation, which comes back with it, but not of one its author deleted', async () => {
    const { deckId, cardId, imageId } = await deckWithImage(t.carla);
    const admin = await t.tokenOf(1);
    const moderate = async (action: string) => (await t.send('post', `/admin/institutions/1/moderation/cards/${cardId}/${action}`, admin)).status;
    expect(await moderate('hide')).toBe(200);
    expect([await statusOf(imageId, t.carla), (await t.pull(t.carla)).card.find((c) => c.card_id === cardId)?.image_id]).toEqual([404, null]);
    await cleanLater();
    expect(await moderate('restore')).toBe(200);
    expect(await statusOf(imageId, t.luis)).toBe(200);

    await t.send('patch', `/institutions/1/decks/${deckId}`, t.carla, { deletedCardIds: [cardId] });
    await cleanLater();
    expect(await exists(imageId)).toBe(false);
    expect(await moderate('restore')).toBe(404);
  });

  it('shows the image of a reported card to the administrator of its institution until it is settled', async () => {
    const { deckId, cardId, imageId } = await deckWithImage(t.carla);
    const admin = await t.tokenOf(1);
    const list = async () => (await t.send('get', '/admin/institutions/1/moderation', admin)).body.cards.find((c: Row) => c.cardId === cardId);
    const moderate = async (action: string) =>
      expect((await t.send('post', `/admin/institutions/1/moderation/cards/${cardId}/${action}`, admin)).status).toBe(200);
    const zone = { x: 0, y: 0, width: 0.5, height: 0.5, text: 'Caracas' };
    await t.query('UPDATE card SET image_zones = $2 WHERE card_id = $1', [cardId, JSON.stringify([zone])]);
    expect(await statusOf(imageId, admin)).toBe(404);

    await t.query(`INSERT INTO error_report (card_id, reporter_id, reason) VALUES ($1, 3, 'wrong_answer')`, [cardId]);
    expect(await statusOf(imageId, admin)).toBe(404); // that one is for its author
    await t.query(`INSERT INTO error_report (card_id, reporter_id, reason) VALUES ($1, 3, 'inappropriate')`, [cardId]);
    expect(await list()).toMatchObject({ type: 'image_occlusion', imageId, zones: [zone], isHidden: false });
    expect(await statusOf(imageId, admin)).toBe(200);
    // Neither an administrator of another institution, nor one who no longer is.
    const other = await t.tokenOf(8);
    await t.query(`INSERT INTO membership (user_id, institution_id, role) VALUES (8, 2, 'institution_admin')`);
    expect(await statusOf(imageId, other)).toBe(404);
    await t.query(`INSERT INTO membership (user_id, institution_id, role, status) VALUES (8, 1, 'institution_admin', 'removed')`);
    expect(await statusOf(imageId, other)).toBe(404);

    // The deck is read whole before deciding, so its other images too; not the one of a card its author deleted.
    const sibling = await deckWithImage(t.carla);
    await t.query('UPDATE card SET deck_id = $2 WHERE card_id = $1', [sibling.cardId, deckId]);
    expect([await statusOf(sibling.imageId, admin), await statusOf(sibling.imageId, other)]).toEqual([200, 404]);
    await t.query('UPDATE card SET is_active = FALSE WHERE card_id = $1', [sibling.cardId]);
    expect(await statusOf(sibling.imageId, admin)).toBe(404);

    await moderate('hide'); // it can still be restored
    expect([await list(), await statusOf(imageId, admin)]).toMatchObject([{ isHidden: true, imageId }, 200]);
    await moderate('restore');
    expect([await list(), await statusOf(imageId, admin)]).toEqual([undefined, 404]);

    // Its author deletes it: once the image is gone it cannot be restored, so it leaves the list.
    await t.send('patch', `/institutions/1/decks/${deckId}`, t.carla, { deletedCardIds: [cardId] });
    expect(await list()).toMatchObject({ isHidden: true, imageId });
    await cleanLater();
    expect(await list()).toBeUndefined();
  });

  it('neither deletes an image that is being used nor lets a card use a deleted one', async () => {
    const [used, unused] = [await newImage(t.luis), await newImage(t.luis)];
    const { cardId } = await deckWithImage(t.luis, 'private');
    const other = await t.ctx.pool.connect();
    try {
      await other.query('BEGIN');
      await other.query(`UPDATE card SET image_id = $2 WHERE card_id = $1`, [cardId, used]);
      await cleanLater(); // its date may change: only its key is locked
      await other.query('COMMIT');
    } finally {
      other.release();
    }
    expect([await exists(used), await exists(unused)]).toEqual([true, false]);
    await expect(setImage(cardId, unused)).rejects.toThrow(/foreign key/);
    await expect(t.query('DELETE FROM card_image WHERE image_id = $1', [used])).rejects.toThrow(/foreign key/);
  });
});
