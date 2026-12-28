// Publishing, editing, closing, reopening and listing (CU-12 step 9, CU-25, RF-41), and what reaches the phone.
// People and sections: test/fixtures/assessments.ts.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ASSESSMENTS, inHours, type Row, setupAssessments, stored } from './fixtures/assessments.js';

let t: Awaited<ReturnType<typeof setupAssessments>>;
let deck: Row;
const at = (assessmentId: number, action = '') => `${ASSESSMENTS}/${assessmentId}${action && `/${action}`}`;
const post = (assessmentId: number, action: string, body?: object, token = t.maria) => t.send('post', at(assessmentId, action), token, body);
const patch = (assessmentId: number, body: object) => t.send('patch', at(assessmentId), t.maria, body);
const publish = async (body: object = {}) => {
  const draft = await t.createDraft(deck.deckId, { closesAt: inHours(48), ...body });
  const res = await post(draft.assessmentId, 'publish');
  expect(res.status).toBe(200);
  return res.body.assessment as Row;
};
/** The phone of a student sends an attempt. */
const present = async (token: string, assessmentId: number, startedAt = inHours(0), finished = true) => {
  const payload = {
    ...{ attempt_id: randomUUID(), assessment_id: assessmentId, attempt_number: 1, started_at: startedAt },
    ...(finished && { finished_at: startedAt, mastery_pct: 50 }),
  };
  const changes = [{ id: 1, table: 'attempt', op: 'insert', recordId: payload.attempt_id, payload }];
  return (await t.send('post', '/sync/push', token, { device: 'Android', changes })).body.results[0].status;
};
const auditOf = (assessmentId: number) =>
  t.query(
    `SELECT action, user_id, institution_id, old_value::jsonb AS old, new_value::jsonb AS new FROM audit_log
      WHERE table_name = 'assessment' AND record_id = $1 ORDER BY audit_id`,
    [String(assessmentId)],
  );
const actions = async (assessmentId: number) => (await auditOf(assessmentId)).map((a) => a.action);

beforeAll(async () => {
  t = await setupAssessments();
  deck = await t.createDeck();
});
afterAll(() => t.close());

describe('publish', () => {
  it('says what is missing and stays a draft', async () => {
    const { assessmentId, questions } = await t.createDraft(deck.deckId, { questionCount: 1 });
    const fieldsOf = async () => (await post(assessmentId, 'publish')).body.error;
    expect(await fieldsOf()).toMatchObject({ code: 'ASSESSMENT_NOT_READY', fields: { closesAt: 'Fija la fecha de cierre.' } });
    await patch(assessmentId, { opensAt: inHours(-3), closesAt: inHours(-1) });
    await t.send('delete', at(assessmentId, `questions/${questions[0].questionId}`), t.maria);
    expect((await fieldsOf()).fields).toEqual({
      closesAt: 'La fecha de cierre ya pasó: elige una posterior.',
      questions: 'Agrega al menos una pregunta.',
    });
    expect((await t.send('get', at(assessmentId), t.maria)).body.assessment.status).toBe('draft');
    expect(await actions(assessmentId)).toEqual([]);
  });

  it('refuses questions whose card is gone and decks that are no longer assigned', async () => {
    const own = await t.createDeck([5, 0, 0]);
    const { assessmentId, questions } = await t.createDraft(own.deckId, { questionCount: 5, closesAt: inHours(5) });
    await t.send('patch', `/institutions/1/decks/${own.deckId}`, t.maria, { deletedCardIds: [questions[1].cardId] });
    expect((await post(assessmentId, 'publish')).body.error.fields.questions).toContain('su tarjeta cambió: 2.');
    await t.send('delete', at(assessmentId, `questions/${questions[1].questionId}`), t.maria);
    await t.query('DELETE FROM deck_assignment WHERE deck_id = $1', [own.deckId]);
    expect((await post(assessmentId, 'publish')).body.error.code).toBe('DECK_NOT_ASSIGNED');
    await t.query('INSERT INTO deck_assignment (deck_id, section_id) VALUES ($1, 1)', [own.deckId]);
    expect((await post(assessmentId, 'publish')).body.assessment).toMatchObject({ status: 'published', questionCount: 4 });
  });

  it('reaches the active students of the section by /sync/pull, and a draft only its teacher', async () => {
    const draft = await t.createDraft(deck.deckId, { closesAt: inHours(48) });
    const { assessmentId, questions } = draft;
    const has = async (token: string) => {
      const tables = await t.pull(token);
      const [mine, asked] = [tables.assessment, tables.question].map((rows) => (rows ?? []).filter((r) => r.assessment_id === assessmentId));
      expect(asked).toHaveLength(mine.length && questions.length);
      return mine.length === 1;
    };
    const everyone = () => Promise.all([t.maria, t.luis, t.carla, t.ricardo, t.colleague, t.outsider].map(has));
    expect(await everyone()).toEqual([true, false, false, false, false, false]);
    expect(await present(t.luis, assessmentId)).toBe('rejected');

    await t.send('patch', at(assessmentId, `questions/${questions[0].questionId}`), t.maria, { prompt: 'Editada' });
    const { body } = await post(assessmentId, 'publish');
    expect(body.assessment).toMatchObject({ status: 'published', phase: 'open', opensAt: expect.any(String) });
    expect(await everyone()).toEqual([true, true, true, false, false, false]);

    const tables = await t.pull(t.luis);
    const asked = tables.question.filter((q) => q.assessment_id === assessmentId);
    expect(asked.find((q) => q.position === 1)!.prompt_override).toBe('Editada');
    for (const { card_id } of asked) {
      expect(tables.card.some((c) => c.card_id === card_id)).toBe(true);
      expect(tables.card_option.filter((o) => o.card_id === card_id)).toHaveLength(4);
    }
    expect((await auditOf(assessmentId)).map((a) => [a.action, a.user_id, a.institution_id])).toEqual([['assessment_published', 2, 1]]);
    expect((await post(assessmentId, 'publish')).body.error.code).toBe('ASSESSMENT_NOT_DRAFT');
  });
});

describe('a published assessment', () => {
  it('is edited, with its questions, while nobody has started it, and audited', async () => {
    const { assessmentId, questions } = await publish({ opensAt: inHours(1) });
    const closesAt = inHours(72);
    const res = await patch(assessmentId, { title: 'Parcial I', minMastery: 60, showGrade: false, closesAt });
    expect(res.body.assessment).toMatchObject({ title: 'Parcial I', minMastery: 60, closesAt: stored(closesAt), phase: 'scheduled' });
    const [, edited] = await auditOf(assessmentId);
    expect(edited).toMatchObject({ action: 'assessment_updated', old: { title: 'Parcial 1', minMastery: 80 }, new: { title: 'Parcial I', minMastery: 60 } });
    expect(Object.keys(edited.new).sort()).toEqual(['closesAt', 'minMastery', 'title']); // showGrade was already off

    for (const [body, field] of [[{ closesAt: null }, 'closesAt'], [{ opensAt: null }, 'opensAt'], [{ closesAt: inHours(-1) }, 'closesAt'], [{ opensAt: inHours(90) }, 'closesAt']] as const) {
      expect((await patch(assessmentId, body)).body.error.fields).toHaveProperty(field);
    }
    const [first, ...rest] = questions.map((q: Row) => q.questionId);
    await t.send('patch', at(assessmentId, `questions/${first}`), t.maria, { prompt: 'Otra' });
    await t.send('put', at(assessmentId, 'questions/order'), t.maria, { questionIds: [...rest, first] });
    for (const id of rest) expect((await t.send('delete', at(assessmentId, `questions/${id}`), t.maria)).status).toBe(200);
    expect((await t.send('delete', at(assessmentId, `questions/${first}`), t.maria)).body.error.code).toBe('LAST_QUESTION');
    expect((await actions(assessmentId)).filter((a) => a === 'assessment_questions_changed')).toHaveLength(2 + rest.length);
    expect((await t.send('delete', at(assessmentId), t.maria)).body.error.code).toBe('ASSESSMENT_NOT_DRAFT');
  });

  it('keeps the questions, the minimum mastery and the effects once somebody started it', async () => {
    const published = await publish();
    const { assessmentId, questions } = published;
    expect(await present(t.luis, assessmentId, inHours(0), false)).toBe('applied');
    const locked = [
      ...[{ minMastery: 70 }, { updatesCards: false }, { createsPlan: false }, { allowsRetake: false }, { showGrade: true }].map((body) => patch(assessmentId, body)),
      t.send('patch', at(assessmentId, `questions/${questions[0].questionId}`), t.maria, { prompt: 'Otra' }),
      t.send('delete', at(assessmentId, `questions/${questions[0].questionId}`), t.maria),
      t.send('put', at(assessmentId, 'questions/order'), t.maria, { questionIds: questions.map((q: Row) => q.questionId).reverse() }),
      post(assessmentId, 'questions', { cardIds: [questions[0].cardId] }),
    ];
    for (const res of await Promise.all(locked)) expect(res.body.error.code).toBe('ASSESSMENT_HAS_ATTEMPTS');
    // The form sends everything: what did not change is not a problem.
    const { title: _title, ...same } = published;
    const form = Object.fromEntries(['minMastery', 'updatesCards', 'createsPlan', 'allowsRetake', 'showGrade'].map((f) => [f, same[f]]));
    const res = await patch(assessmentId, { ...form, title: 'Con más tiempo', totalTimeMin: 40, closesAt: inHours(90) });
    expect(res.body.assessment).toMatchObject({ title: 'Con más tiempo', totalTimeMin: 40, hasAttempts: true, submittedCount: 0 });
    expect(res.body.assessment.questions).toEqual(questions);
  });

  it('closes now, keeps the attempts started before, and reopens with a new date', async () => {
    const { assessmentId, opensAt } = await publish({ opensAt: inHours(-2) });
    const closed = (await post(assessmentId, 'close')).body.assessment;
    expect(closed).toMatchObject({ status: 'closed', phase: 'closed', opensAt });
    expect(Math.abs(Date.parse(`${closed.closesAt}Z`) - Date.now())).toBeLessThan(10_000);
    expect(await present(t.luis, assessmentId, inHours(-1))).toBe('applied'); // presented without connection
    expect(await present(t.carla, assessmentId, inHours(0.1))).toBe('rejected');
    expect((await patch(assessmentId, { title: 'No' })).body.error.code).toBe('ASSESSMENT_CLOSED');
    expect((await post(assessmentId, 'close')).body.error.code).toBe('ASSESSMENT_NOT_PUBLISHED');
    expect((await t.pull(t.luis)).assessment.find((a) => a.assessment_id === assessmentId)!.status).toBe('closed');

    for (const body of [{}, { closesAt: null }, { closesAt: inHours(-1) }]) {
      expect((await post(assessmentId, 'reopen', body)).body.error.fields).toHaveProperty('closesAt');
    }
    const closesAt = inHours(24);
    expect((await post(assessmentId, 'reopen', { closesAt })).body.assessment).toMatchObject({ status: 'published', phase: 'open', closesAt: stored(closesAt) });
    expect(await present(t.carla, assessmentId, inHours(0.1))).toBe('applied');
    expect((await post(assessmentId, 'reopen', { closesAt })).body.error.code).toBe('ASSESSMENT_NOT_CLOSED');
    const log = await auditOf(assessmentId);
    expect(log.map((a) => a.action)).toEqual(['assessment_published', 'assessment_closed', 'assessment_reopened']);
    expect(log[2]).toMatchObject({ old: { status: 'closed' }, new: { status: 'published', closesAt: stored(closesAt) } });
  });

  it('closes before it opens, and one that its date closed is reopened', async () => {
    const early = await publish({ opensAt: inHours(5) });
    const closed = (await post(early.assessmentId, 'close')).body.assessment;
    expect(closed.phase).toBe('closed');
    expect(Date.parse(closed.opensAt)).toBeLessThan(Date.parse(closed.closesAt));
    const expired = await publish({ opensAt: inHours(-5) });
    await t.query(`UPDATE assessment SET closes_at = closes_at - INTERVAL '50 hours' WHERE assessment_id = $1`, [expired.assessmentId]);
    expect((await t.send('get', at(expired.assessmentId), t.maria)).body.assessment).toMatchObject({ status: 'published', phase: 'closed' });
    expect((await patch(expired.assessmentId, { title: 'No' })).body.error.code).toBe('ASSESSMENT_CLOSED');
    expect((await post(expired.assessmentId, 'reopen', { closesAt: inHours(2) })).body.assessment.phase).toBe('open');
  });
});

describe('GET /institutions/:institutionId/assessments', () => {
  it('lists the assessments of the teacher by section, with status, dates and how many presented', async () => {
    const { assessmentId, questions: _questions, ...summary } = await publish();
    const draft = await t.createDraft(deck.deckId);
    await present(t.luis, assessmentId);
    await present(t.carla, assessmentId, inHours(0), false); // started, not presented
    const list = async (query = '', token = t.maria) => (await t.send('get', `${ASSESSMENTS}${query}`, token)).body;
    const { assessments } = await list('?sectionId=1');
    expect(assessments.slice(0, 2).map((a: Row) => [a.assessmentId, a.phase])).toEqual([[draft.assessmentId, 'draft'], [assessmentId, 'open']]);
    expect(assessments[1]).toEqual({ assessmentId, ...summary, hasAttempts: true, submittedCount: 1, studentCount: 2 });
    expect(assessments.at(-1)).toMatchObject({ assessmentId: 1, submittedCount: 1 }); // sample data
    expect((await list()).assessments).toEqual(assessments);
    expect((await list('', t.colleague)).assessments).toEqual([]);
    expect((await list('?sectionId=1', t.colleague)).error.code).toBe('SECTION_NOT_FOUND');
    expect((await list('?sectionId=2')).error.code).toBe('SECTION_NOT_FOUND');
    expect((await list('?sectionId=x')).error.fields).toHaveProperty('sectionId');
  });
});

describe('permissions', () => {
  it('only the teacher of the section publishes, closes or reopens, inside the active institution', async () => {
    const { assessmentId } = await publish();
    const codes = async (token: string, institutionId = 1) => {
      const path = `/institutions/${institutionId}/assessments/${assessmentId}`;
      const calls = ['publish', 'close', 'reopen'].map((a) => t.send('post', `${path}/${a}`, token, { closesAt: inHours(9) }));
      return [...new Set((await Promise.all(calls)).map((r) => r.body.error?.code))];
    };
    expect(await codes(t.colleague)).toEqual(['ASSESSMENT_NOT_FOUND']);
    expect(await codes(t.outsider)).toEqual(['NOT_A_MEMBER']);
    expect(await codes(t.outsider, 2)).toEqual(['ASSESSMENT_NOT_FOUND']);
    expect(await codes(t.luis)).toEqual(['ROLE_REQUIRED']);
    expect((await t.send('get', '/institutions/1/assessments', t.luis)).body.error.code).toBe('ROLE_REQUIRED');
    expect((await t.send('get', '/institutions/2/assessments', t.outsider)).body.assessments).toEqual([]);
    expect(await actions(assessmentId)).toEqual(['assessment_published']);
  });
});
