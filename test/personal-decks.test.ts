// Personal decks (memora-app#149): without a subject, only for their author, who may not belong to any institution.
// People and sections: test/fixtures/assessments.ts. Pedro (1) administers institution 1 and Ana (6) one of its areas.
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMissingDiagnostics } from '../src/assessments/diagnostic.js';
import { addMissingBadges } from '../src/badges/badges.js';
import { requestEndorsements } from '../src/decks/endorsements.js';
import { type Row, setupAssessments } from './fixtures/assessments.js';
import { answersOf, attemptChanges, type Change, phoneOf } from './fixtures/attempts.js';
import { png } from './fixtures/images.js';
import { signUpComplete } from './helpers.js';

const HIDDEN = 'Ese mazo ya no está disponible para ti.';
const cards = Array.from({ length: 6 }, (_, i) => ({ type: 'basic', front: `Pregunta ${i}`, back: `Respuesta ${i}` }));

let t: Awaited<ReturnType<typeof setupAssessments>>;
let phone: ReturnType<typeof phoneOf>;
/** Without any membership. */
let sofia: { id: number; accessToken: string };
beforeAll(async () => {
  t = await setupAssessments();
  phone = phoneOf(t);
  await addMissingBadges(t.ctx.pool);
  sofia = await signUpComplete(t.ctx);
});
afterAll(() => t.close());

const create = async (token: string, body: object = {}) => {
  const res = await t.send('post', '/me/decks', token, { name: 'Mis verbos', cards, ...body });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.deck as Row;
};
/** What the application that knows about them downloads. */
const pullAll = async (token: string) => (await t.send('get', '/sync/pull?personalDecks=true', token)).body.tables as Record<string, Row[]>;
const review = (cardId: number, more: Row = {}): Change => {
  const id = randomUUID();
  return {
    ...{ table: 'review_log', op: 'insert', recordId: id },
    payload: {
      ...{ review_id: id, card_id: cardId, occurred_at: new Date().toISOString(), source: 'review', rating: 3, applied_rating: 3 },
      ...{ response_time_ms: 3000, elapsed_days: 0, new_stability: 3.17, new_difficulty: 5.3, ...more },
    },
  };
};
const upload = (token: string, path = '/me/images', shade = 0) =>
  request(t.ctx.app).post(path).set('Authorization', `Bearer ${token}`).set('Content-Type', 'image/png').send(png({ shade }));

describe('an account without any membership', () => {
  it('creates a deck, downloads it, reviews it and keeps a streak', async () => {
    const deck = await create(sofia.accessToken);
    expect(deck).toMatchObject({ subjectId: null, visibility: 'private', name: 'Mis verbos' });
    const cardId = deck.cards[0].cardId;

    const before = await pullAll(sofia.accessToken);
    expect([before.membership, before.institution, before.subject]).toEqual([[], [], []]);
    expect(before.deck).toMatchObject([{ deck_id: deck.deckId, subject_id: null, author_id: sofia.id, visibility: 'private' }]);
    expect(before.card).toHaveLength(6);
    expect(before.card_option).toHaveLength(24);
    expect(before.card_state.map((s) => s.status)).toEqual(Array(6).fill('new'));

    expect(await phone.push(sofia.accessToken, [review(cardId)])).toMatchObject([{ status: 'applied' }]);
    const after = await pullAll(sofia.accessToken);
    expect(after.card_state.find((s) => s.card_id === cardId)).toMatchObject({ status: 'learning', stability: expect.any(Number), student_id: sofia.id });
    expect(after.streak).toMatchObject([{ current_days: 1 }]);
  });

  it('presents its diagnostic, sets an exam date and finishes a challenge with it', async () => {
    const person = await signUpComplete(t.ctx);
    const deck = await create(person.accessToken);
    const tables = await pullAll(person.accessToken);
    const [assessment] = tables.assessment;
    expect(assessment).toMatchObject({ type: 'diagnostic', deck_id: deck.deckId });
    const questions = tables.question.map((q) => ({
      ...{ questionId: q.question_id, position: q.position },
      options: tables.card_option.filter((o) => o.card_id === q.card_id).map((o) => ({ optionId: o.option_id, isCorrect: o.is_correct })),
    }));
    const changes = attemptChanges({ assessmentId: assessment.assessment_id, questions }, { answers: answersOf(6, true) });
    const subscription = { table: 'deck_subscription', op: 'insert', recordId: `${person.id}:${deck.deckId}`, payload: { deck_id: deck.deckId, exam_date: '2027-03-01' } };
    const challengeId = randomUUID();
    const challenge = { table: 'challenge', op: 'insert', recordId: challengeId, payload: { challenge_id: challengeId, started_at: new Date().toISOString(), finished_at: new Date().toISOString() } };
    const confirmed = { table: 'challenge_card', op: 'insert', recordId: 'x', payload: { challenge_id: challengeId, card_id: deck.cards[0].cardId, confirmed: true } };
    const results = await phone.push(person.accessToken, [...changes, subscription, challenge, confirmed]);
    expect(new Set(results.map((r) => r.reason ?? r.status))).toEqual(new Set(['applied']));

    const after = await pullAll(person.accessToken);
    expect(after.attempt).toMatchObject([{ assessment_id: assessment.assessment_id, mastery_pct: 100 }]);
    expect(after.card_state.map((s) => s.status)).toEqual(Array(6).fill('review'));
    expect(after.deck_subscription).toMatchObject([{ deck_id: deck.deckId, exam_date: '2027-03-01' }]);
    expect(after.user_badge).toHaveLength(1);
  });

  it('edits and deletes it, and a retry of the creation does not repeat it', async () => {
    const clientId = randomUUID();
    const deck = await create(sofia.accessToken, { clientId });
    const again = await t.send('post', '/me/decks', sofia.accessToken, { name: 'Mis verbos', cards, clientId });
    expect([again.status, again.body.deck.deckId]).toEqual([200, deck.deckId]);

    const [first, second] = deck.cards;
    const edited = await t.send('patch', `/me/decks/${deck.deckId}`, sofia.accessToken, {
      name: 'Verbos', deletedCardIds: [second.cardId], cards: [{ cardId: first.cardId, type: 'basic', front: 'Corregida', back: first.back }],
    });
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    expect(edited.body.deck).toMatchObject({ name: 'Verbos', subjectId: null });
    expect(edited.body.deck.cards.map((c: Row) => c.cardId)).not.toContain(second.cardId);

    expect((await t.send('delete', `/me/decks/${deck.deckId}`, sofia.accessToken)).status).toBe(204);
    expect((await pullAll(sofia.accessToken)).deck.map((d) => d.deck_id)).not.toContain(deck.deckId);
    // The log of what happened to it belongs to no institution, so no administrator reads it.
    const log = await t.query(`SELECT DISTINCT institution_id FROM audit_log WHERE user_id = $1`, [sofia.id]);
    expect(log).toEqual([{ institution_id: null }]);
  });

  it('puts photos in it, which only they can download', async () => {
    const res = await upload(sofia.accessToken);
    expect(res.status).toBe(201);
    const { imageId } = res.body.image;
    const zones = [{ x: 0.1, y: 0.1, width: 0.2, height: 0.2, text: 'Fémur' }];
    await create(sofia.accessToken, { cards: [{ type: 'image_occlusion', front: 'Huesos', imageId, zones }] });
    const statuses = [];
    for (const token of [sofia.accessToken, t.luis, t.maria, await t.tokenOf(1)]) statuses.push((await t.send('get', `/images/${imageId}`, token)).status);
    expect(statuses).toEqual([200, 404, 404, 404]);
  });

  it('needs a session and a complete profile', async () => {
    expect((await t.send('post', '/me/decks', 'invalid', { name: 'X', cards })).status).toBe(401);
    const { rows } = await t.ctx.pool.query(
      `INSERT INTO app_user (email, email_verified_at, password_hash) VALUES ('sin.perfil@example.com', LOCALTIMESTAMP, 'x') RETURNING user_id`,
    );
    const token = await t.tokenOf(rows[0].user_id);
    expect((await t.send('post', '/me/decks', token, { name: 'X', cards })).status).toBe(403);
    expect((await upload(token)).status).toBe(403);
  });
});

describe('nobody else', () => {
  it('sees, copies, edits, studies, reports or moderates it: classmates, teachers and administrators', async () => {
    const deck = await create(t.luis, { name: 'Diario de Luis' });
    const { deckId } = deck;
    const cardId = deck.cards[0].cardId;
    const [diagnostic] = (await pullAll(t.luis)).assessment.filter((a) => a.deck_id === deckId);
    const people = { carla: t.carla, maria: t.maria, colleague: t.colleague, outsider: t.outsider, pedro: await t.tokenOf(1), ana: await t.tokenOf(6), team: await t.tokenOf(7), sofia: sofia.accessToken };
    for (const [who, token] of Object.entries(people)) {
      const tables = await pullAll(token);
      const received = Object.values(tables).flat().filter((r) => r.deck_id === deckId || deck.cards.some((c: Row) => c.cardId === r.card_id));
      expect(received, who).toEqual([]);
      const own = [
        await t.send('patch', `/me/decks/${deckId}`, token, { name: 'Robado' }),
        await t.send('delete', `/me/decks/${deckId}`, token),
      ];
      expect(own.map((r) => [r.status, r.body.error.code]), who).toEqual([[404, 'DECK_NOT_FOUND'], [404, 'DECK_NOT_FOUND']]);

      const results = await phone.push(token, [
        review(cardId),
        { table: 'card_state', op: 'insert', recordId: 'x', payload: { card_id: cardId, status: 'new' } },
        { table: 'deck_subscription', op: 'insert', recordId: 'x', payload: { deck_id: deckId } },
        { table: 'error_report', op: 'insert', recordId: '-1', payload: { card_id: cardId, reason: 'inappropriate' } },
        ...attemptChanges({ assessmentId: diagnostic.assessment_id, questions: [] }).slice(0, 1),
      ]);
      expect(results.map((r) => r.reason), who).toEqual([...Array(4).fill(HIDDEN), 'No tienes acceso a esa evaluación.']);
    }

    for (const [who, token] of Object.entries({ luis: t.luis, carla: t.carla, maria: t.maria, colleague: t.colleague })) {
      const list = await t.send('get', '/institutions/1/decks?limit=50&q=Diario', token);
      expect(list.body.decks, who).toEqual([]);
      const answers = [
        await t.send('get', `/institutions/1/decks/${deckId}`, token),
        await t.send('post', `/institutions/1/decks/${deckId}/copy`, token, {}),
        await t.send('patch', `/institutions/1/decks/${deckId}`, token, { name: 'Otro' }),
        await t.send('delete', `/institutions/1/decks/${deckId}`, token),
      ];
      expect(answers.map((r) => r.status), who).toEqual([404, 404, 404, 404]);
    }
    expect((await t.send('get', `/institutions/1/teacher/decks/${deckId}/cards`, t.maria)).status).toBe(404);

    const [{ name }] = await t.query('SELECT name FROM deck WHERE deck_id = $1', [deckId]);
    expect(name).toBe('Diario de Luis');
    expect(await t.query('SELECT 1 FROM card_state WHERE card_id = $1 AND student_id <> 3', [cardId])).toEqual([]);
    expect(await t.query('SELECT 1 FROM deck WHERE source_deck_id = $1', [deckId])).toEqual([]);
  });

  it('gets an alert when its author fails a card, and its author cannot report it', async () => {
    const deck = await create(sofia.accessToken);
    const cardId = deck.cards[0].cardId;
    const day = 86_400_000;
    const failures = Array.from({ length: 12 }, (_, i) => review(cardId, { rating: 1, applied_rating: 1, occurred_at: new Date(Date.now() - (12 - i) * day).toISOString() }));
    await phone.push(sofia.accessToken, [review(cardId, { occurred_at: new Date(Date.now() - 20 * day).toISOString() }), ...failures]);
    expect((await pullAll(sofia.accessToken)).card_state.find((s) => s.card_id === cardId)).toMatchObject({ is_leech: true });
    expect(await t.query(`SELECT 1 FROM notification WHERE type = 'leech_alert' AND link LIKE '%=' || $1`, [cardId])).toEqual([]);

    const report = { table: 'error_report', op: 'insert', recordId: '-1', payload: { card_id: cardId, reason: 'confusing' } };
    expect(await phone.push(sofia.accessToken, [report])).toMatchObject([{ status: 'rejected', reason: 'Este mazo es solo tuyo: corrige la tarjeta en el editor.' }]);
  });
});

describe('without a subject', () => {
  it('cannot be shared nor have units', async () => {
    const deck = await create(t.maria);
    const bad = [
      await t.send('post', '/me/decks', t.maria, { name: 'X', cards, visibility: 'section' }),
      await t.send('post', '/me/decks', t.maria, { name: 'X', cards, visibility: 'institution' }),
      await t.send('post', '/me/decks', t.maria, { name: 'X', cards, subjectId: 1 }),
      await t.send('post', '/me/decks', t.maria, { name: 'X', cards: [{ ...cards[0], unitId: 1 }] }),
      await t.send('patch', `/me/decks/${deck.deckId}`, t.maria, { visibility: 'section' }),
      await t.send('patch', `/me/decks/${deck.deckId}`, t.maria, { visibility: 'institution' }),
      await t.send('post', '/institutions/1/decks', t.maria, { name: 'X', cards, visibility: 'private', subjectId: null }),
    ];
    expect(bad.map((r) => [r.status, Object.keys(r.body.error.fields)])).toEqual([
      ...[['visibility'], ['visibility'], ['subjectId'], ['cards.0.unitId'], ['visibility'], ['visibility'], ['subjectId']].map((f) => [400, f]),
    ]);
    // Not even by hand.
    await expect(t.query(`UPDATE deck SET visibility = 'section' WHERE deck_id = $1`, [deck.deckId])).rejects.toThrow('deck_personal_is_private');
  });

  it('cannot be assigned, endorsed nor asked in an assessment, also by the teacher who wrote it', async () => {
    const { deckId } = await create(t.maria);
    const path = `/institutions/1/teacher/sections/1`;
    expect((await t.send('put', `${path}/assignments/${deckId}`, t.maria, {})).status).toBe(404);
    expect((await t.send('post', `${path}/endorsements/${deckId}/decision`, t.maria, { decision: 'approve' })).status).toBe(404);
    const draft = await t.send('post', '/institutions/1/assessments', t.maria, { sectionId: 1, deckId, questionCount: 5, title: 'Parcial' });
    expect([draft.status, Object.keys(draft.body.error.fields)]).toEqual([400, ['deckId']]);
    await requestEndorsements(t.ctx.pool);
    await createMissingDiagnostics(t.ctx.pool);
    expect(await t.query('SELECT 1 FROM deck_assignment WHERE deck_id = $1 UNION ALL SELECT 1 FROM deck_endorsement WHERE deck_id = $1', [deckId])).toEqual([]);
  });

  it('is not reached with the clientId of a deck of an institution, nor the other way round', async () => {
    const clientId = randomUUID();
    await create(t.luis, { clientId });
    const res = await t.send('post', '/institutions/1/decks', t.luis, { clientId, subjectId: 1, name: 'X', visibility: 'private', cards });
    expect([res.status, res.body.error.code]).toEqual([409, 'CLIENT_ID_USED']);
    const { body } = await t.send('post', '/institutions/1/decks', t.luis, { subjectId: 1, name: 'De clase', visibility: 'private', cards });
    expect((await t.send('patch', `/me/decks/${body.deck.deckId}`, t.luis, { name: 'Otro' })).status).toBe(404);
    expect((await t.send('delete', `/me/decks/${body.deck.deckId}`, t.luis)).status).toBe(404);
  });
});

describe('the application already installed', () => {
  it('downloads the same as before, without a row of them', async () => {
    const person = await signUpComplete(t.ctx);
    await t.query(`INSERT INTO membership (user_id, institution_id, role) VALUES ($1, 1, 'student')`, [person.id]);
    await t.query('INSERT INTO enrollment (section_id, student_id) VALUES (1, $1)', [person.id]);
    const before = await t.pull(person.accessToken);
    const deck = await create(person.accessToken);
    await phone.push(person.accessToken, [
      review(deck.cards[0].cardId),
      { table: 'deck_subscription', op: 'insert', recordId: 'x', payload: { deck_id: deck.deckId, exam_date: '2027-03-01' } },
    ]);
    const { streak, ...rest } = await t.pull(person.accessToken);
    const { streak: none, ...expected } = before;
    expect(rest).toEqual(expected);
    // The reviews count for the streak on every phone.
    expect([none, streak]).toMatchObject([[], [{ current_days: 1 }]]);
    expect((await t.send('get', '/sync/pull?personalDecks=false', person.accessToken)).body.tables.deck).toEqual(before.deck);

    const all = await pullAll(person.accessToken);
    expect(all.deck).toHaveLength(before.deck.length + 1);
    expect(all.deck.every((d) => (d.subject_id === null) === (d.deck_id === deck.deckId))).toBe(true);
  });
});

describe('institutions come and go', () => {
  it('joining, a suspension and leaving do not change it, and it is still reviewed', async () => {
    const person = await signUpComplete(t.ctx);
    const deck = await create(person.accessToken);
    const mine = async () => {
      const tables = await pullAll(person.accessToken);
      return { deck: tables.deck.filter((d) => d.deck_id === deck.deckId), cards: tables.card.filter((c) => c.deck_id === deck.deckId) };
    };
    const before = await mine();
    expect(before.cards).toHaveLength(6);

    await t.query(`UPDATE section SET join_mode = 'open', code_expires_at = NULL WHERE section_id = 1`);
    const [{ join_code: code }] = await t.query('SELECT join_code FROM section WHERE section_id = 1');
    const joined = await t.send('post', '/sections/join', person.accessToken, { code });
    expect(joined.status, JSON.stringify(joined.body)).toBeLessThan(300);
    expect(await mine()).toEqual(before);
    expect((await pullAll(person.accessToken)).section).toHaveLength(1);

    await t.query(`UPDATE institution SET status = 'suspended' WHERE institution_id = 1`);
    expect(await mine()).toEqual(before);
    expect(await phone.push(person.accessToken, [review(deck.cards[0].cardId)])).toMatchObject([{ status: 'applied' }]);
    expect((await t.send('patch', `/me/decks/${deck.deckId}`, person.accessToken, { description: 'Sigue' })).status).toBe(200);
    await t.query(`UPDATE institution SET status = 'active' WHERE institution_id = 1`);

    const edited = await mine();
    await t.query(`UPDATE membership SET status = 'removed' WHERE user_id = $1`, [person.id]);
    expect(await mine()).toEqual(edited);
    expect(await phone.push(person.accessToken, [review(deck.cards[1].cardId)])).toMatchObject([{ status: 'applied' }]);
  });
});
