// Drafts of assessments (screen 30, CU-12, RF-18). People and sections: test/fixtures/assessments.ts.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spreadByUnit } from '../src/assessments/assessments.service.js';
import { ASSESSMENTS, inHours, type Row, setupAssessments, stored } from './fixtures/assessments.js';

let t: Awaited<ReturnType<typeof setupAssessments>>;
let deck: Row;
const create = (body: object, token = t.maria, path = ASSESSMENTS) =>
  t.send('post', path, token, { sectionId: 1, deckId: deck.deckId, questionCount: 6, title: 'Parcial 1', ...body });
const total = async () => (await t.query('SELECT count(*)::int AS n FROM assessment'))[0].n;

beforeAll(async () => {
  t = await setupAssessments();
  deck = await t.createDeck();
});
afterAll(() => t.close());

describe('POST /institutions/:institutionId/assessments', () => {
  it('creates the draft with its settings and a question per card spread over the units', async () => {
    const [opensAt, closesAt] = [inHours(1), inHours(48)];
    const form = {
      ...{ title: 'Parcial 1', minMastery: 75, totalTimeMin: 15, timePerQuestionSec: 45 },
      ...{ updatesCards: false, createsPlan: true, allowsRetake: false, showGrade: true },
    };
    const res = await create({ ...form, opensAt, closesAt });
    expect(res.status).toBe(201);
    expect(res.body.adjusted).toBeNull();
    const { questions, ...summary } = res.body.assessment;
    expect(summary).toEqual({
      ...{ assessmentId: expect.any(Number), sectionId: 1, isSectionArchived: false, sectionName: 'Sección 1', subjectName: 'Sistemas de Información III' },
      ...{ deckId: deck.deckId, deckName: 'Repaso general', status: 'draft', phase: 'draft', ...form },
      ...{ opensAt: stored(opensAt), closesAt: stored(closesAt), questionCount: 6 },
      ...{ studentCount: 2, submittedCount: 0, hasAttempts: false },
    });
    expect(questions.map((q: Row) => q.position)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(questions.map((q: Row) => q.unitId)).toEqual([1, 1, 2, 2, 3, 3]);
    expect(new Set(questions.map((q: Row) => q.cardId)).size).toBe(6);
    for (const q of questions) {
      expect(q).toMatchObject({ prompt: q.cardFront, isPromptEdited: false, isUsable: true });
      expect(q.options.map((o: Row) => o.isCorrect).sort()).toEqual([false, false, false, true]);
    }
    const again = await t.send('get', `${ASSESSMENTS}/${summary.assessmentId}`, t.maria);
    expect(again.body.assessment).toEqual(res.body.assessment);
  });

  it('uses the defaults, and adjusts the number of questions when the deck is short', async () => {
    const res = await create({ questionCount: 50 });
    expect(res.body.adjusted).toEqual({ requested: 50, created: 12 }); // the card to put in order is not a question
    expect(res.body.assessment).toMatchObject({
      ...{ minMastery: 80, totalTimeMin: null, timePerQuestionSec: null, opensAt: null, closesAt: null },
      ...{ updatesCards: true, createsPlan: true, allowsRetake: true, showGrade: false, questionCount: 12 },
    });
  });

  it('completes the options of an older deck without touching the progress, and skips what cannot be a question', async () => {
    const older = await t.createDeck([4, 0, 0]);
    const ids = older.cards.map((c: Row) => c.cardId);
    await t.query('DELETE FROM card_option WHERE card_id = ANY($1)', [ids]);
    await t.query(`UPDATE card SET back = repeat('x', 300) WHERE card_id = $1`, [ids[0]]);
    const refused = await create({ deckId: older.deckId });
    expect(refused.body.error.fields.deckId).toContain('cuatro opciones');
    expect(await t.query('SELECT 1 FROM card_option WHERE card_id = ANY($1)', [ids])).toHaveLength(0);

    await t.query(`UPDATE card SET back = 'Corta' WHERE card_id = $1`, [ids[0]]);
    await t.query(`INSERT INTO card (deck_id, front, back, is_active) VALUES ($1, 'Borrada', 'Borrada', FALSE)`, [older.deckId]);
    const progress = () => t.query('SELECT * FROM card_state ORDER BY student_id, card_id');
    const before = await progress();
    const res = await create({ deckId: older.deckId });
    expect(res.body.adjusted).toEqual({ requested: 6, created: 4 });
    expect(res.body.assessment.questions.map((q: Row) => q.options.length)).toEqual([4, 4, 4, 4]);
    expect(await progress()).toEqual(before);
  });

  it('only accepts a deck assigned to the section that students can receive', async () => {
    const before = await total();
    const loose = await t.createDeck([4, 0, 0], false);
    const [hidden, deleted] = [await t.createDeck([4, 0, 0]), await t.createDeck([4, 0, 0])];
    await t.query('UPDATE deck SET is_hidden = TRUE WHERE deck_id = $1', [hidden.deckId]);
    await t.query('UPDATE deck SET is_deleted = TRUE WHERE deck_id = $1', [deleted.deckId]);
    for (const deckId of [loose.deckId, hidden.deckId, deleted.deckId, 2, 9999]) {
      expect((await create({ deckId })).body.error.fields).toEqual({ deckId: 'Elige un mazo asignado a esta sección.' });
    }
    expect(await total()).toBe(before);
  });

  it('explains each invalid field in Spanish', async () => {
    const bad = { title: ' ', questionCount: 0, minMastery: 49, totalTimeMin: 0, timePerQuestionSec: 1.5, opensAt: '14 nov', showGrade: 'sí' };
    const { status, body } = await create(bad);
    expect(status).toBe(400);
    expect(Object.keys(body.error.fields).sort()).toEqual(Object.keys(bad).sort());
    expect((await create({ minMastery: 101 })).body.error.fields.minMastery).toContain('entre 50 y 100');
    expect((await create({ closesAt: '0001-01-01T00:00:00Z' })).status).toBe(400);
    const opensAt = inHours(5);
    for (const closesAt of [opensAt, inHours(4)]) {
      expect((await create({ opensAt, closesAt })).body.error.fields).toEqual({ closesAt: 'El cierre debe ser posterior a la apertura.' });
    }
  });
});

describe('PATCH and DELETE of a draft', () => {
  it('changes only what is sent and keeps the dates coherent', async () => {
    const { assessmentId, ...draft } = await t.createDraft(deck.deckId, { opensAt: inHours(1), closesAt: inHours(3) });
    const patch = (body: object) => t.send('patch', `${ASSESSMENTS}/${assessmentId}`, t.maria, body);
    const res = await patch({ minMastery: 90, totalTimeMin: 20, showGrade: true });
    expect(res.body.assessment).toEqual({ assessmentId, ...draft, minMastery: 90, totalTimeMin: 20, showGrade: true });
    expect((await patch({ closesAt: inHours(0.5) })).body.error.fields).toHaveProperty('closesAt');
    expect((await patch({ opensAt: draft.closesAt + 'Z' })).body.error.fields).toHaveProperty('closesAt');
    expect((await patch({})).status).toBe(400);
    expect((await patch({ opensAt: null, closesAt: null })).body.assessment).toMatchObject({ opensAt: null, closesAt: null });
  });

  it('deletes a draft with its questions, never a published assessment', async () => {
    const { assessmentId } = await t.createDraft(deck.deckId);
    expect((await t.send('delete', `${ASSESSMENTS}/${assessmentId}`, t.maria)).status).toBe(204);
    expect(await t.query('SELECT 1 FROM question WHERE assessment_id = $1', [assessmentId])).toHaveLength(0);
    expect((await t.send('get', `${ASSESSMENTS}/${assessmentId}`, t.maria)).body.error.code).toBe('ASSESSMENT_NOT_FOUND');
    expect((await t.send('delete', `${ASSESSMENTS}/1`, t.maria)).body.error.code).toBe('ASSESSMENT_NOT_DRAFT');
  });
});

describe('permissions', () => {
  it('belongs to the teacher of the section, inside the active institution', async () => {
    const { assessmentId } = await t.createDraft(deck.deckId);
    const before = await total();
    const attempts = (token: string, institutionId = 1) => {
      const path = `/institutions/${institutionId}/assessments`;
      return [
        create({}, token, path),
        t.send('get', `${path}/${assessmentId}`, token),
        t.send('patch', `${path}/${assessmentId}`, token, { title: 'Ajena' }),
        t.send('delete', `${path}/${assessmentId}`, token),
      ];
    };
    const codes = async (...args: Parameters<typeof attempts>) =>
      new Set((await Promise.all(attempts(...args))).map((r) => r.body.error?.code));
    expect(await codes(t.colleague)).toEqual(new Set(['SECTION_NOT_FOUND', 'ASSESSMENT_NOT_FOUND']));
    expect(await codes(t.outsider)).toEqual(new Set(['NOT_A_MEMBER']));
    expect(await codes(t.outsider, 2)).toEqual(new Set(['SECTION_NOT_FOUND', 'ASSESSMENT_NOT_FOUND']));
    expect(await codes(t.luis)).toEqual(new Set(['ROLE_REQUIRED']));
    expect(await codes(t.maria, 2)).toEqual(new Set(['ROLE_REQUIRED'])); // administrator there, not teacher
    expect((await t.send('get', `${ASSESSMENTS}/${assessmentId}`, 'nadie')).status).toBe(401);

    await t.query('UPDATE section SET is_archived = TRUE WHERE section_id = 1');
    expect(await codes(t.maria)).toEqual(new Set(['SECTION_NOT_FOUND', 'ASSESSMENT_NOT_FOUND']));
    await t.query('UPDATE section SET is_archived = FALSE WHERE section_id = 1');
    expect(await total()).toBe(before);
  });
});

describe('spreadByUnit', () => {
  const cards = [1, 1, 1, 1, 1, 2, 3, null].map((unitId, i) => ({ unitId, i }));
  it('takes one of each unit in turn and keeps the order of the deck', () => {
    for (let count = 1; count <= 10; count += 1) {
      const picked = spreadByUnit(cards, count);
      expect(picked).toHaveLength(Math.min(count, cards.length));
      expect(picked.map((c) => c.i)).toEqual(picked.map((c) => c.i).sort((a, b) => a - b));
      expect(new Set(picked.map((c) => c.unitId)).size).toBe(Math.min(count, 4));
    }
  });
});
