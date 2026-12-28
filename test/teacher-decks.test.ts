// Endorsement and assignment of decks (RF-08, RF-09, RF-14, RF-44; CU-07, CU-08). Sample data: María (2) teaches
// Sección 1 of SI3 (subject 1); Luis (3) and Carla (4) study there. Deck 1 is María's, assigned to Sección 1; deck 2 is
// Carla's, endorsed. José (5) teaches Sección 2 of the same subject, where `ana` studies.
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTokenService } from '../src/auth/tokens.js';
import { requestEndorsements } from '../src/decks/endorsements.js';
import { createTestContext, signUpComplete } from './helpers.js';

type Row = Record<string, any>;
let ctx: Awaited<ReturnType<typeof createTestContext>>;
let maria: string;
let jose: string;
let pedro: string;
let luis: string;
let carla: string;
let ana: string;
let section2: number;
/** Teacher and student of institution 2 only, their section there and a deck its whole institution sees. */
let foreign: { teacher: string; student: string; section: number; deck: number };

const DECKS = '/institutions/1/decks';
const teacherPath = (section: number, rest: string, institution = 1) =>
  `/institutions/${institution}/teacher/sections/${section}${rest}`;
const q = async (sql: string, params: unknown[] = []): Promise<Row[]> => (await ctx.pool.query(sql, params)).rows;
const tokenOf = async (userId: number) => {
  const [{ password_hash }] = await q('SELECT password_hash FROM app_user WHERE user_id = $1', [userId]);
  return (await createTokenService(ctx.config.jwtSecret, { access: '15m', refresh: '30d' }).issue(userId, password_hash))
    .accessToken;
};
const send = (method: 'get' | 'post' | 'put' | 'patch' | 'delete', path: string, token: string, body?: object) =>
  request(ctx.app)[method](path).set('Authorization', `Bearer ${token}`).send(body);
const pull = async (token: string) => (await send('get', '/sync/pull', token)).body.tables as Record<string, Row[]>;

const newDeck = async (token: string, visibility: string, name = 'Relacional'): Promise<number> => {
  const cards = [{ type: 'basic', front: '¿Qué es una tupla?', back: 'Una fila' }];
  const res = await send('post', DECKS, token, { subjectId: 1, name, visibility, cards });
  expect(res.status).toBe(201);
  return res.body.deck.deckId;
};
const setVisibility = (token: string, deckId: number, visibility: string) =>
  send('patch', `${DECKS}/${deckId}`, token, { visibility });
const requestsOf = (deckId: number) =>
  q('SELECT section_id, status, comment, teacher_id FROM deck_endorsement WHERE deck_id = $1 ORDER BY section_id', [deckId]);
const pendingIds = async (token: string, section = 1) => {
  const res = await send('get', teacherPath(section, '/endorsements'), token);
  expect(res.status).toBe(200);
  return res.body.endorsements.map((e: Row) => e.deck.deckId) as number[];
};
const decide = (token: string, deckId: number, body: object, section = 1, institution = 1) =>
  send('post', teacherPath(section, `/endorsements/${deckId}/decision`, institution), token, body);
const assign = (token: string, deckId: number, body: object = {}, section = 1, institution = 1) =>
  send('put', teacherPath(section, `/assignments/${deckId}`, institution), token, body);
const unassign = (token: string, deckId: number, section = 1) =>
  send('delete', teacherPath(section, `/assignments/${deckId}`), token);
const auditOf = (deckId: number) =>
  q('SELECT user_id, institution_id, action, old_value, new_value FROM audit_log WHERE record_id = $1 ORDER BY audit_id', [
    String(deckId),
  ]).then((rows) =>
    rows.map((r) => ({ ...r, old_value: JSON.parse(r.old_value), new_value: JSON.parse(r.new_value) }) as Row),
  );
/** 'YYYY-MM-DD' some days from today. */
const day = async (offset: number): Promise<string> =>
  (await q(`SELECT to_char(CURRENT_DATE + $1::int, 'YYYY-MM-DD') AS d`, [offset]))[0].d;

beforeAll(async () => {
  ctx = await createTestContext();
  [pedro, maria, luis, carla, jose] = await Promise.all([1, 2, 3, 4, 5].map(tokenOf)); // Pedro administers institution 1
  await q(`UPDATE membership SET status = 'active' WHERE user_id = 5`);
  const [anaUser, teacher, student] = [await signUpComplete(ctx), await signUpComplete(ctx), await signUpComplete(ctx)];
  ana = anaUser.accessToken;
  await q(`INSERT INTO membership (user_id, institution_id, role) VALUES ($1, 1, 'student'), ($2, 2, 'teacher'), ($3, 2, 'student')`, [
    anaUser.id,
    teacher.id,
    student.id,
  ]);
  const addSection = async (subject: number, term: number, teacherId: number, code: string, studentId: number) => {
    const [{ section_id }] = await q(
      `INSERT INTO section (subject_id, term_id, teacher_id, name, join_code) VALUES ($1, $2, $3, 'Sección 2', $4) RETURNING section_id`,
      [subject, term, teacherId, code],
    );
    await q('INSERT INTO enrollment (section_id, student_id) VALUES ($1, $2)', [section_id, studentId]);
    return section_id as number;
  };
  section2 = await addSection(1, 1, 5, 'SK3B27', anaUser.id);
  const [{ term_id }] = await q(
    `INSERT INTO academic_term (institution_id, name, starts_on, ends_on) VALUES (2, '2026-II', '2026-09-14', '2027-01-29') RETURNING term_id`,
  );
  const [{ subject_id }] = await q(`INSERT INTO subject (area_id, code, name) VALUES (3, 'ING1', 'Inglés 1') RETURNING subject_id`);
  const section = await addSection(subject_id, term_id, teacher.id, 'SK3C28', student.id);
  const [{ deck_id }] = await q(
    `INSERT INTO deck (author_id, subject_id, name, visibility) VALUES ($1, $2, 'Verbos', 'institution') RETURNING deck_id`,
    [student.id, subject_id],
  );
  foreign = { teacher: teacher.accessToken, student: student.accessToken, section, deck: deck_id };
});
afterAll(() => ctx.close());

describe('endorsement requests', () => {
  it('asks the teacher of each section of the author when a student creates a section deck', async () => {
    const shared = await newDeck(luis, 'section');
    expect(await requestsOf(shared)).toEqual([{ section_id: 1, status: 'pending', comment: null, teacher_id: null }]);
    for (const visibility of ['private', 'institution']) expect(await requestsOf(await newDeck(luis, visibility))).toEqual([]);
    expect(await requestsOf(await newDeck(maria, 'section'))).toEqual([]); // a teacher's deck needs no endorsement
  });

  it('asks when a deck becomes visible to the section and withdraws the request when it becomes private', async () => {
    const deckId = await newDeck(luis, 'private');
    await setVisibility(luis, deckId, 'section');
    expect(await requestsOf(deckId)).toMatchObject([{ section_id: 1, status: 'pending' }]);
    expect(await pendingIds(maria)).toContain(deckId);
    await setVisibility(luis, deckId, 'private');
    expect(await requestsOf(deckId)).toEqual([]);
  });

  it('creates the missing requests of the existing decks once, without touching the decided ones', async () => {
    const [{ deck_id: old }] = await q(
      `INSERT INTO deck (author_id, subject_id, name, visibility) VALUES (4, 1, 'Anterior', 'section') RETURNING deck_id`,
    );
    const [{ deck_id: secret }] = await q(
      `INSERT INTO deck (author_id, subject_id, name) VALUES (4, 1, 'Privado') RETURNING deck_id`,
    );
    const rejected = await newDeck(luis, 'section');
    await decide(maria, rejected, { decision: 'reject', comment: 'Incompleto' });

    expect(await requestEndorsements(ctx.pool)).toBe(1);
    expect(await requestEndorsements(ctx.pool)).toBe(0);
    expect(await requestsOf(old)).toMatchObject([{ section_id: 1, status: 'pending' }]);
    expect(await requestsOf(secret)).toEqual([]);
    expect(await requestsOf(2)).toMatchObject([{ status: 'approved' }]);
    expect(await requestsOf(rejected)).toMatchObject([{ status: 'rejected' }]);
  });
});

describe('reading a deck before endorsing or assigning it', () => {
  const cardsOf = (token: string, deckId: number, query = '', institution = 1) =>
    send('get', `/institutions/${institution}/teacher/decks/${deckId}/cards${query}`, token);

  it('gives every active card with its options, by pages and in order', async () => {
    const options = [
      { text: 'Una fila', isCorrect: true },
      { text: 'Una columna', isCorrect: false },
    ];
    const cards = Array.from({ length: 7 }, (_, i) => ({ type: 'basic', front: `Pregunta ${i + 1}`, back: 'Una fila', options }));
    const body = { subjectId: 1, name: 'Largo', visibility: 'section', cards: [{ ...cards[0], unitId: 1 }, ...cards.slice(1)] };
    const deck = (await send('post', DECKS, luis, body)).body.deck;
    await send('patch', `${DECKS}/${deck.deckId}`, luis, { deletedCardIds: [deck.cards[1].cardId] });

    expect(await pendingIds(maria)).toContain(deck.deckId);
    const read: Row[] = [];
    let query = '?limit=3';
    let pages = 0;
    do {
      const res = await cardsOf(maria, deck.deckId, query);
      expect(res.status).toBe(200);
      read.push(...res.body.cards);
      query = res.body.nextAfter && `?limit=3&after=${res.body.nextAfter}`;
      pages += 1;
    } while (query);
    expect(pages).toBe(2);
    expect(read.map((c) => c.front)).toEqual([1, 3, 4, 5, 6, 7].map((n) => `Pregunta ${n}`));
    expect(read[0]).toEqual({
      ...{ cardId: deck.cards[0].cardId, type: 'basic', front: 'Pregunta 1', back: 'Una fila', imageId: null, zones: [] },
      unit: { unitId: 1, number: 1, name: 'Fundamentos de bases de datos' },
      options: options.map((o) => ({ optionId: expect.any(Number), ...o })),
    });
    expect(read[1].unit).toBeNull();
    expect((await cardsOf(maria, deck.deckId)).body).toEqual({ cards: read, nextAfter: null });
  });

  it('follows the visibility of the deck, the role and the institution', async () => {
    const pending = await newDeck(luis, 'section');
    const open = await newDeck(luis, 'institution');
    const secret = await newDeck(luis, 'private');
    const [hidden, deleted] = [await newDeck(luis, 'section'), await newDeck(luis, 'section')];
    await q('UPDATE deck SET is_hidden = TRUE WHERE deck_id = $1', [hidden]);
    await send('delete', `${DECKS}/${deleted}`, luis);
    const own = await newDeck(maria, 'private');

    for (const [token, deckId] of [[maria, pending], [maria, open], [jose, open], [maria, own]] as const) {
      expect((await cardsOf(token, deckId)).body.cards).toHaveLength(1);
    }
    const answers = [
      await cardsOf(maria, secret),
      await cardsOf(maria, hidden),
      await cardsOf(maria, deleted),
      await cardsOf(jose, pending), // its author is not in his section
      await cardsOf(maria, foreign.deck), // deck of another institution
      await cardsOf(foreign.teacher, open, '', 2),
      await cardsOf(foreign.teacher, open), // not a member of this institution
      await cardsOf(luis, pending), // a student, even the author
    ];
    expect(answers.map((r) => [r.status, r.body.error?.code])).toEqual([
      ...Array(6).fill([404, 'DECK_NOT_FOUND']),
      [403, 'NOT_A_MEMBER'],
      [403, 'ROLE_REQUIRED'],
    ]);
    for (const query of ['?limit=0', '?limit=101', '?after=x', '?after=1&after=2']) {
      expect((await cardsOf(maria, open, query)).status).toBe(400);
    }
  });
});

describe('teacher decisions', () => {
  it('lists the pending decks of the section and counts the same ones in the panel', async () => {
    const deckId = await newDeck(carla, 'section', 'Claves');
    const hidden = await newDeck(carla, 'section');
    await q('UPDATE deck SET is_hidden = TRUE WHERE deck_id = $1', [hidden]);

    const { body } = await send('get', teacherPath(1, '/endorsements'), maria);
    expect(body.endorsements.find((e: Row) => e.deck.deckId === deckId)).toEqual({
      requestedAt: expect.any(String),
      deck: {
        ...{ deckId, name: 'Claves', description: null, visibility: 'section', cardCount: 1, isOwn: false, isEndorsed: false },
        ...{ subject: { subjectId: 1, name: 'Sistemas de Información III' }, authorName: 'Carla Rojas' },
      },
    });
    const ids = await pendingIds(maria);
    expect(ids).not.toContain(hidden);
    const panel = await send('get', '/institutions/1/teacher/sections', maria);
    expect(panel.body.sections[0].pendingEndorsementCount).toBe(ids.length);
    expect(await pendingIds(jose, section2)).toEqual([]);
  });

  it('endorses a deck, only once, and records it', async () => {
    const deckId = await newDeck(luis, 'section');
    const res = await decide(maria, deckId, { decision: 'approve' });
    expect(res.status).toBe(200);
    expect(res.body.endorsement).toEqual({
      ...{ deckId, sectionId: 1, status: 'approved', comment: null },
      reviewedAt: expect.any(String),
    });
    expect((await send('get', `${DECKS}/${deckId}`, carla)).body.deck.isEndorsed).toBe(true);
    expect(await pendingIds(maria)).not.toContain(deckId);

    const again = await decide(maria, deckId, { decision: 'reject', comment: 'Mejor no' });
    expect([again.status, again.body.error.code]).toEqual([409, 'ENDORSEMENT_NOT_PENDING']);
    expect(await auditOf(deckId)).toMatchObject([
      { user_id: 2, institution_id: 1, action: 'deck_endorsed', new_value: { sectionId: 1, status: 'approved' } },
    ]);
  });

  it('requires a comment to reject; the deck comes back when its author shares it again', async () => {
    const deckId = await newDeck(luis, 'section');
    for (const comment of [undefined, null, '   ', 'x\0', 'x'.repeat(301)]) {
      const res = await decide(maria, deckId, { decision: 'reject', comment });
      expect(res.status).toBe(400);
      expect(res.body.error.fields.comment).toEqual(expect.any(String));
    }
    const res = await decide(maria, deckId, { decision: 'reject', comment: ' Falta la unidad 3 ' });
    expect(res.body.endorsement).toMatchObject({ status: 'rejected', comment: 'Falta la unidad 3' });
    expect((await auditOf(deckId)).at(-1)).toMatchObject({
      action: 'deck_endorsement_rejected',
      new_value: { comment: 'Falta la unidad 3' },
    });

    await setVisibility(luis, deckId, 'section'); // saved again without a change: still rejected
    expect(await requestsOf(deckId)).toMatchObject([{ status: 'rejected' }]);
    await setVisibility(luis, deckId, 'private');
    await setVisibility(luis, deckId, 'section');
    expect(await requestsOf(deckId)).toEqual([{ section_id: 1, status: 'pending', comment: null, teacher_id: null }]);
  });

  it('loses the endorsement when it becomes private and waits for the teacher again when it is shared', async () => {
    const deckId = await newDeck(luis, 'section');
    await decide(maria, deckId, { decision: 'approve' });
    await setVisibility(luis, deckId, 'private');
    expect(await requestsOf(deckId)).toEqual([]);
    await setVisibility(luis, deckId, 'section');
    expect(await requestsOf(deckId)).toEqual([{ section_id: 1, status: 'pending', comment: null, teacher_id: null }]);
    expect(await pendingIds(maria)).toContain(deckId);
    expect((await send('get', `${DECKS}/${deckId}`, carla)).body.deck.isEndorsed).toBe(false);
  });

  it('lets only the teacher of that section decide', async () => {
    const deckId = await newDeck(luis, 'section');
    const approve = { decision: 'approve' };
    const answers = [
      await decide(jose, deckId, approve), // teaches another section
      await decide(jose, deckId, approve, section2), // his section, but the request is not for it
      await decide(luis, deckId, approve), // the author
      await decide(foreign.teacher, deckId, approve), // not a member of this institution
      await decide(foreign.teacher, deckId, approve, 1, 2), // section of another institution
      await decide(foreign.teacher, deckId, approve, foreign.section, 2), // deck of another institution
    ];
    expect(answers.map((r) => [r.status, r.body.error.code])).toEqual([
      [404, 'SECTION_NOT_FOUND'],
      [404, 'DECK_NOT_FOUND'],
      [403, 'ROLE_REQUIRED'],
      [403, 'NOT_A_MEMBER'],
      [404, 'SECTION_NOT_FOUND'],
      [404, 'DECK_NOT_FOUND'],
    ]);
    expect((await send('get', teacherPath(1, '/endorsements'), jose)).status).toBe(404);
    expect((await send('get', teacherPath(1, '/endorsements'), luis)).status).toBe(403);
    expect(await requestsOf(deckId)).toMatchObject([{ status: 'pending' }]);
  });
});

describe('assignments', () => {
  it('assigns a deck, changes its exam date and removes it, with the log of each step', async () => {
    const deckId = await newDeck(maria, 'section');
    const [soon, later] = [await day(5), await day(9)];
    const first = await assign(maria, deckId, { examDate: soon });
    expect(first.status).toBe(201);
    expect(first.body).toEqual({
      assignment: { deckId, sectionId: 1, examDate: soon, assignedAt: expect.any(String) },
      ...{ visibility: 'section', visibilityChanged: false },
    });
    const dates = [];
    for (const body of [{ examDate: later }, {}, { examDate: null }]) {
      const res = await assign(maria, deckId, body);
      expect(res.status).toBe(200);
      dates.push(res.body.assignment.examDate);
    }
    expect(dates).toEqual([later, later, null]); // without examDate it stays
    expect((await unassign(maria, deckId)).status).toBe(204);
    expect((await unassign(maria, deckId)).body.error.code).toBe('ASSIGNMENT_NOT_FOUND');
    expect((await auditOf(deckId)).map((a) => [a.action, a.old_value?.examDate, a.new_value?.examDate])).toEqual([
      ['deck_assigned', undefined, soon],
      ['deck_assignment_updated', soon, later],
      ['deck_assignment_updated', later, null],
      ['deck_unassigned', null, undefined],
    ]);
  });

  it('rejects an exam date in the past or that does not exist', async () => {
    for (const examDate of [await day(-2), '2027-02-30', 'mañana', 5]) {
      const res = await assign(maria, 1, { examDate });
      expect(res.status).toBe(400);
      expect(res.body.error.fields.examDate).toEqual(expect.any(String));
    }
  });

  it('shares an own private deck with the section, and it cannot be private while it is assigned', async () => {
    const deckId = await newDeck(maria, 'private');
    expect((await pull(luis)).deck.map((d) => d.deck_id)).not.toContain(deckId);
    const res = await assign(maria, deckId);
    expect(res.body).toMatchObject({ visibility: 'section', visibilityChanged: true });
    expect((await pull(luis)).deck.map((d) => d.deck_id)).toContain(deckId);
    expect((await auditOf(deckId)).map((a) => a.action)).toEqual(['deck_visibility_changed', 'deck_assigned']);

    const blocked = await setVisibility(maria, deckId, 'private');
    expect([blocked.status, blocked.body.error.code]).toEqual([409, 'DECK_ASSIGNED']);
    expect((await setVisibility(maria, deckId, 'institution')).status).toBe(200);
    await unassign(maria, deckId);
    expect((await setVisibility(maria, deckId, 'private')).status).toBe(200);
  });

  it('keeps a student from making private a deck that a teacher assigned', async () => {
    const deckId = await newDeck(luis, 'section');
    expect((await assign(maria, deckId)).status).toBe(201);
    expect((await setVisibility(luis, deckId, 'private')).body.error.code).toBe('DECK_ASSIGNED');
  });

  it('keeps the author from deleting a deck while it is assigned to an active section', async () => {
    const deckId = await newDeck(luis, 'section');
    await assign(maria, deckId);
    const blocked = await send('delete', `${DECKS}/${deckId}`, luis);
    expect([blocked.status, blocked.body.error.code]).toEqual([409, 'DECK_ASSIGNED']);
    expect((await pull(carla)).deck.map((d) => d.deck_id)).toContain(deckId);
    await unassign(maria, deckId);
    expect((await send('delete', `${DECKS}/${deckId}`, luis)).status).toBe(204);
  });

  it('shares the assigned decks again when an archived section is restored', async () => {
    const [kept, deleted, unassigned] = [await newDeck(ana, 'section'), await newDeck(ana, 'section'), await newDeck(ana, 'section')];
    const own = await newDeck(jose, 'section');
    for (const deckId of [kept, deleted, own]) expect((await assign(jose, deckId, {}, section2)).status).toBe(201);
    await decide(jose, kept, { decision: 'approve' }, section2);
    const archive = (isArchived: boolean) =>
      send('patch', `/institutions/1/academic/sections/${section2}`, pedro, { isArchived });

    expect((await archive(true)).status).toBe(200);
    for (const [token, deckId] of [[ana, kept], [ana, unassigned], [jose, own]] as const) {
      expect((await setVisibility(token, deckId, 'private')).status).toBe(200);
    }
    expect((await send('delete', `${DECKS}/${deleted}`, ana)).status).toBe(204);
    const received = async () => (await pull(ana)).deck.map((d) => d.deck_id);
    expect(await received()).not.toContain(own);

    expect((await archive(false)).status).toBe(200);
    expect(await received()).toContain(own);
    expect(await received()).not.toContain(deleted);
    const visibilities = await q('SELECT visibility FROM deck WHERE deck_id = ANY($1) ORDER BY deck_id', [[kept, unassigned, own]]);
    expect(visibilities.map((d) => d.visibility)).toEqual(['section', 'private', 'section']);
    expect(await requestsOf(kept)).toMatchObject([{ section_id: section2, status: 'pending' }]);
    expect((await auditOf(kept)).at(-1)).toMatchObject({
      ...{ user_id: 1, institution_id: 1, action: 'deck_visibility_changed' },
      new_value: { visibility: 'section', restoredSectionId: section2 },
    });
    expect((await setVisibility(ana, kept, 'private')).body.error.code).toBe('DECK_ASSIGNED');
  });

  it('assigns only decks the teacher can see, to their own sections', async () => {
    const secret = await newDeck(luis, 'private');
    const section = await newDeck(luis, 'section');
    const open = await newDeck(luis, 'institution');
    const hidden = await newDeck(maria, 'section');
    await q('UPDATE deck SET is_hidden = TRUE WHERE deck_id = $1', [hidden]);
    const answers = [
      await assign(maria, secret),
      await assign(jose, section, {}, section2), // its author is not in his section
      await assign(maria, foreign.deck),
      await assign(maria, hidden),
      await assign(maria, open, {}, section2),
      await assign(luis, open),
      await assign(foreign.teacher, open, {}, foreign.section, 2),
      await unassign(jose, 1),
    ];
    expect(answers.map((r) => [r.status, r.body.error?.code])).toEqual([
      [404, 'DECK_NOT_FOUND'],
      [404, 'DECK_NOT_FOUND'],
      [404, 'DECK_NOT_FOUND'],
      [409, 'DECK_HIDDEN'],
      [404, 'SECTION_NOT_FOUND'],
      [403, 'ROLE_REQUIRED'],
      [404, 'DECK_NOT_FOUND'],
      [404, 'SECTION_NOT_FOUND'],
    ]);
    expect((await assign(jose, open, {}, section2)).status).toBe(201);
    expect((await q('SELECT visibility FROM deck WHERE deck_id = $1', [secret]))[0].visibility).toBe('private');
  });
});

describe('GET /sync/pull', () => {
  it('delivers the endorsement to the author and the teacher, and to the section only once it is approved', async () => {
    const deckId = await newDeck(luis, 'section');
    const seen = async () =>
      Promise.all(
        [luis, maria, carla, ana, foreign.student].map(async (token) => {
          const row = (await pull(token)).deck_endorsement.find((e) => e.deck_id === deckId);
          return row && [row.status, row.comment];
        }),
      );
    const pending = ['pending', null];
    expect(await seen()).toEqual([pending, pending, undefined, undefined, undefined]);
    await decide(maria, deckId, { decision: 'reject', comment: 'Corrige la 2' });
    const rejected = ['rejected', 'Corrige la 2'];
    expect(await seen()).toEqual([rejected, rejected, undefined, undefined, undefined]);
    await setVisibility(luis, deckId, 'private');
    await setVisibility(luis, deckId, 'section');
    await decide(maria, deckId, { decision: 'approve', comment: 'Muy bien' });
    const approved = ['approved', 'Muy bien'];
    expect(await seen()).toEqual([approved, approved, ['approved', null], undefined, undefined]);
  });

  it('delivers the assignment with its exam date to the section and its teacher only', async () => {
    const deckId = await newDeck(luis, 'institution');
    const examDate = await day(7);
    await assign(jose, deckId, { examDate }, section2);
    const seen = await Promise.all(
      [ana, jose, luis, maria, foreign.student].map(async (token) => {
        const tables = await pull(token);
        const row = tables.deck_assignment.find((a) => a.deck_id === deckId);
        return row && [row.exam_date, tables.deck.some((d) => d.deck_id === deckId)];
      }),
    );
    expect(seen).toEqual([[examDate, true], [examDate, true], undefined, undefined, undefined]);
  });
});
