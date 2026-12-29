// Whose cards /sync/push accepts progress of (RNF-12, RNF-13): never those of decks the student could not see, always
// what they studied offline before losing the deck. And large bodies are read only with a session. Sample data: María
// (2) teaches Sección 1 of SI3 (subject 1), where Carla (4) studies; José (5) teaches Sección 2 of the same subject.
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTokenService } from '../src/auth/tokens.js';
import { createTestContext, signUpComplete } from './helpers.js';

type Row = Record<string, any>;
type Person = { id: number; accessToken: string };
type TestDeck = { deckId: number; cardId: number };
let ctx: Awaited<ReturnType<typeof createTestContext>>;
let pedro: string;
let maria: string;
let jose: string;
let section2: number;
let foreignSubject: number;

const NOT_YOURS = { status: 'rejected', reason: 'Ese mazo ya no está disponible para ti.' };
const q = async (sql: string, params: unknown[] = []): Promise<Row[]> => (await ctx.pool.query(sql, params)).rows;
const tokenOf = async (userId: number) => {
  const [{ password_hash }] = await q('SELECT password_hash FROM app_user WHERE user_id = $1', [userId]);
  return (await createTokenService(ctx.config.jwtSecret, { access: '15m', refresh: '30d' }).issue(userId, password_hash))
    .accessToken;
};
const send = (method: 'post' | 'put' | 'patch' | 'delete', path: string, token: string, body?: object) =>
  request(ctx.app)[method](path).set('Authorization', `Bearer ${token}`).send(body);
const ok = async (res: Promise<{ status: number }>) => expect((await res).status).toBeLessThan(300);

async function newStudent(section: number | null = 1, membership = 'active'): Promise<Person> {
  const person = await signUpComplete(ctx);
  await q(`INSERT INTO membership (user_id, institution_id, role, status) VALUES ($1, 1, 'student', $2)`, [person.id, membership]);
  if (section) await q('INSERT INTO enrollment (section_id, student_id) VALUES ($1, $2)', [section, person.id]);
  return person;
}
async function newDeck(authorId: number, visibility: string, subjectId = 1): Promise<TestDeck> {
  const [{ deck_id }] = await q(
    `INSERT INTO deck (author_id, subject_id, name, visibility) VALUES ($1, $2, 'Mazo', $3) RETURNING deck_id`,
    [authorId, subjectId, visibility],
  );
  const [{ card_id }] = await q(`INSERT INTO card (deck_id, front, back) VALUES ($1, 'P', 'R') RETURNING card_id`, [deck_id]);
  return { deckId: deck_id, cardId: card_id };
}
const leave = (person: Person) => ok(send('post', '/sections/1/leave', person.accessToken));
const membershipId = async (person: Person) =>
  (await q(`SELECT membership_id FROM membership WHERE user_id = $1 AND role = 'student'`, [person.id]))[0].membership_id;
const member = async (person: Person, action: 'remove' | 'reinstate') =>
  ok(send('post', `/admin/institutions/1/members/${await membershipId(person)}/${action}`, pedro));
const setVisibility = (deckId: number, visibility: string) =>
  q('UPDATE deck SET visibility = $2 WHERE deck_id = $1', [deckId, visibility]);
const subscribe = (person: Person, deckId: number) =>
  q('INSERT INTO deck_subscription (student_id, deck_id) VALUES ($1, $2)', [person.id, deckId]);
const newAssessment = async (deckId: number, status: string, cardId: number) => {
  const [{ assessment_id }] = await q(
    `INSERT INTO assessment (deck_id, section_id, type, status, title) VALUES ($1, 1, 'teacher', $2, 'Parcial') RETURNING assessment_id`,
    [deckId, status],
  );
  await q('INSERT INTO question (assessment_id, card_id, position) VALUES ($1, $2, 1)', [assessment_id, cardId]);
};

async function push(person: Person, changes: { table: string; op?: string; payload: object }[]): Promise<Row[]> {
  const body = { device: 'Prueba', changes: changes.map((c, id) => ({ op: 'insert', recordId: '1', ...c, id })) };
  const res = await send('post', '/sync/push', person.accessToken, body);
  expect(res.status).toBe(200);
  return res.body.results.map(({ id, conflict, ...result }: Row) => result);
}
const review = (cardId: number, extra: object = {}) => ({
  table: 'review_log',
  payload: {
    ...{ review_id: randomUUID(), card_id: cardId, occurred_at: '2026-12-01T10:00:00.000Z', source: 'review' },
    ...{ rating: 3, applied_rating: 3, response_time_ms: 4000, new_stability: 3, new_difficulty: 5, ...extra },
  },
});
/** What a phone queues after studying the card: a challenge with it, its state and a review. */
const progress = (cardId: number) => {
  const challenge_id = randomUUID();
  return [
    { table: 'challenge', payload: { challenge_id } },
    { table: 'challenge_card', payload: { challenge_id, card_id: cardId, confirmed: true } },
    { table: 'card_state', payload: { card_id: cardId, status: 'review', stability: 3, difficulty: 5, last_review_at: '2026-12-01T10:00:00' } },
    review(cardId),
  ];
};
const expectAccepted = async (person: Person, { cardId }: TestDeck) =>
  expect(await push(person, progress(cardId))).toEqual(Array(4).fill({ status: 'applied' }));
const expectRejected = async (person: Person, { cardId }: TestDeck) => {
  expect(await push(person, progress(cardId))).toEqual([{ status: 'applied' }, NOT_YOURS, NOT_YOURS, NOT_YOURS]);
  const saved = await q(
    `SELECT 1 FROM review_log WHERE card_id = $1 UNION ALL SELECT 1 FROM card_state WHERE card_id = $1
     UNION ALL SELECT 1 FROM challenge_card WHERE card_id = $1`,
    [cardId],
  );
  expect(saved).toEqual([]);
};

beforeAll(async () => {
  ctx = await createTestContext();
  [pedro, maria, jose] = await Promise.all([1, 2, 5].map(tokenOf));
  await q(`UPDATE membership SET status = 'active' WHERE user_id = 5`);
  await q('UPDATE section SET capacity = NULL');
  [{ section_id: section2 }] = await q(
    `INSERT INTO section (subject_id, term_id, teacher_id, name, join_code) VALUES (1, 1, 5, 'Sección 2', 'SK3B27') RETURNING section_id`,
  );
  [{ subject_id: foreignSubject }] = await q(
    `INSERT INTO subject (area_id, code, name) VALUES (3, 'ING1', 'Inglés 1') RETURNING subject_id`,
  );
});
afterAll(() => ctx.close());

describe('progress on cards the student could never see', () => {
  it('rejects the cards of another institution', async () => {
    await expectRejected(await newStudent(), await newDeck(2, 'institution', foreignSubject));
  });

  it('rejects private decks and those shared only with another section', async () => {
    const student = await newStudent();
    const classmate = await newStudent();
    const other = await newStudent(section2);
    await expectRejected(student, await newDeck(classmate.id, 'private'));
    await expectRejected(student, await newDeck(other.id, 'section'));
    const assigned = await newDeck(5, 'section');
    await ok(send('put', `/institutions/1/teacher/sections/${section2}/assignments/${assigned.deckId}`, jose, {}));
    await expectRejected(student, assigned);
    await expectAccepted(other, assigned);
  });

  it('rejects the cards of a draft assessment', async () => {
    const draft = await newDeck(2, 'private');
    await newAssessment(draft.deckId, 'draft', draft.cardId);
    await expectRejected(await newStudent(), draft);
  });

  it('rejects who is still waiting to enter the institution', async () => {
    await expectRejected(await newStudent(null, 'pending'), await newDeck(2, 'institution'));
  });

  it('applies the rest of the batch', async () => {
    const student = await newStudent();
    const [mine, foreign] = [await newDeck(2, 'section'), await newDeck(2, 'institution', foreignSubject)];
    const results = await push(student, [review(foreign.cardId), review(mine.cardId), review(2_000_000_000), review(9_999_999_999)]);
    expect(results.map((r) => r.status)).toEqual(['rejected', 'applied', 'rejected', 'rejected']);
  });
});

describe('progress made offline before losing the deck', () => {
  it.each([
    ['hidden by an administrator', 'UPDATE deck SET is_hidden = TRUE WHERE deck_id = $1'],
    ['deleted by its author', 'UPDATE deck SET is_deleted = TRUE WHERE deck_id = $1'],
  ])('accepts a deck %s', async (_case, sql) => {
    const student = await newStudent();
    for (const visibility of ['section', 'institution']) {
      const deck = await newDeck(2, visibility);
      await q(sql, [deck.deckId]);
      await expectAccepted(student, deck);
    }
  });

  it('accepts a deck that is no longer assigned, even if it became private', async () => {
    const student = await newStudent();
    const deck = await newDeck(5, 'institution'); // José does not teach the student
    const assignment = `/institutions/1/teacher/sections/1/assignments/${deck.deckId}`;
    await ok(send('put', assignment, maria, {}));
    await ok(send('delete', assignment, maria));
    await ok(send('patch', `/institutions/1/decks/${deck.deckId}`, jose, { visibility: 'private' }));
    await expectAccepted(student, deck);
    await expectRejected(await newStudent(section2), await newDeck(5, 'private'));
  });

  it('accepts a private deck the student was subscribed to, also when the batch ends the subscription', async () => {
    const student = await newStudent();
    const deck = await newDeck(5, 'institution');
    await subscribe(student, deck.deckId);
    await setVisibility(deck.deckId, 'private');
    const unsubscribe = { table: 'deck_subscription', op: 'delete', payload: { deck_id: deck.deckId } };
    expect(await push(student, [unsubscribe, review(deck.cardId)])).toEqual([{ status: 'applied' }, { status: 'applied' }]);
    // From now on their own progress in the deck speaks for them, also for its other cards.
    const [{ card_id }] = await q(`INSERT INTO card (deck_id, front, back) VALUES ($1, 'P2', 'R2') RETURNING card_id`, [deck.deckId]);
    await expectAccepted(student, { deckId: deck.deckId, cardId: card_id });
  });

  it('accepts what was studied before the student left or was removed', async () => {
    const [left, removed, expelled] = [await newStudent(), await newStudent(), await newStudent()];
    await leave(left);
    await member(expelled, 'remove');
    await ok(send('delete', `/institutions/1/teacher/sections/1/students/${removed.id}`, maria));
    const deck = await newDeck(2, 'section');
    for (const person of [left, removed, expelled]) await expectAccepted(person, deck);
  });

  it('accepts a section deck after its author left or stopped teaching the section', async () => {
    const [student, author] = [await newStudent(), await newStudent()];
    const byClassmate = await newDeck(author.id, 'section');
    await leave(author);
    await expectAccepted(student, byClassmate);

    const byTeacher = await newDeck(2, 'section');
    const setTeacher = (teacherId: number) => send('patch', '/institutions/1/academic/sections/1', pedro, { teacherId });
    await ok(setTeacher(5));
    await expectAccepted(student, byTeacher);
    await ok(setTeacher(2));
  });

  it('accepts the cards that came in an assessment', async () => {
    const student = await newStudent();
    const [deck, extra] = [await newDeck(2, 'private'), await newDeck(2, 'private')];
    await newAssessment(deck.deckId, 'closed', extra.cardId);
    await expectAccepted(student, deck);
    await expectAccepted(student, extra);
    await expectRejected(await newStudent(section2), await newDeck(2, 'private'));
  });

  it('still answers duplicate to a resent review', async () => {
    const student = await newStudent();
    const deck = await newDeck(5, 'institution');
    const practice = review(deck.cardId, { source: 'practice', new_stability: undefined, new_difficulty: undefined });
    expect(await push(student, [practice])).toEqual([{ status: 'applied' }]);
    await setVisibility(deck.deckId, 'private');
    expect(await push(student, [practice])).toEqual([{ status: 'duplicate' }]);
  });
});

// Joining again reuses the ended row: it becomes pending, and rejected when nobody approves it.
describe('progress made offline before asking to join again', () => {
  const INSTITUTION = 'UNERGK26'; // approval mode, like SECTION below
  const SECTION = 'SK3A26';
  const statusOf = async (person: Person) => {
    const [row] = await q(
      `SELECT m.status AS member, (SELECT status FROM enrollment WHERE student_id = $1 AND section_id = 1) AS enrolled
         FROM membership m WHERE m.user_id = $1 AND m.role = 'student'`,
      [person.id],
    );
    return [row.member, row.enrolled];
  };
  const joinSection = (person: Person) => ok(send('post', '/sections/join', person.accessToken, { code: SECTION }));
  const joinInstitution = (person: Person) =>
    ok(send('post', '/institutions/join', person.accessToken, { code: INSTITUTION, role: 'student' }));
  const decideSection = (person: Person, decision: 'approve' | 'reject') =>
    ok(send('post', '/institutions/1/teacher/sections/1/requests/decision', maria, { decision, studentIds: [person.id] }));
  const decideInstitution = async (person: Person, decision: 'approve' | 'reject') =>
    ok(send('post', '/admin/institutions/1/requests/decide', pedro, { decision, membershipIds: [await membershipId(person)] }));

  /** A deck of each way of reaching the phone: assigned, in an assessment, and seen by the whole institution. */
  let assigned: TestDeck;
  let assessed: TestDeck;
  let shared: TestDeck;
  beforeAll(async () => {
    [assigned, assessed, shared] = [await newDeck(5, 'section'), await newDeck(2, 'private'), await newDeck(5, 'institution')];
    await q('INSERT INTO deck_assignment (deck_id, section_id) VALUES ($1, 1)', [assigned.deckId]);
    await newAssessment(assessed.deckId, 'published', assessed.cardId);
    await q(`UPDATE section SET join_mode = 'approval', code_expires_at = NULL WHERE section_id = 1`);
  });

  /** Each deck is pushed by itself: progress in one never vouches for another. */
  const expectAllAccepted = async (person: Person) => {
    for (const deck of [assigned, assessed, shared]) await expectAccepted(person, deck);
  };
  const expectAllRejected = async (person: Person, decks: TestDeck[]) => {
    for (const { cardId } of decks) expect(await push(person, [review(cardId)])).toEqual([NOT_YOURS]);
  };

  it('accepts it after leaving the section, whatever happens to the new request', async () => {
    const [waiting, rejected, approved, leftAgain] = [await newStudent(), await newStudent(), await newStudent(), await newStudent()];
    for (const person of [waiting, rejected, approved, leftAgain]) {
      await leave(person);
      await joinSection(person);
      expect(await statusOf(person)).toEqual(['active', 'pending']);
    }
    await decideSection(rejected, 'reject');
    await decideSection(approved, 'approve');
    await leave(leftAgain);
    await joinSection(leftAgain);
    expect(await statusOf(rejected)).toEqual(['active', 'rejected']);
    for (const person of [waiting, rejected, approved, leftAgain]) await expectAllAccepted(person);
  });

  it('accepts it after being removed from the institution, whatever happens to the new request', async () => {
    const [waiting, rejected, reinstated] = [await newStudent(), await newStudent(), await newStudent()];
    for (const person of [waiting, rejected, reinstated]) await member(person, 'remove');
    for (const person of [waiting, rejected]) await joinInstitution(person);
    await member(reinstated, 'reinstate');
    expect(await statusOf(waiting)).toEqual(['pending', 'active']);
    await decideInstitution(rejected, 'reject');
    expect(await statusOf(rejected)).toEqual(['rejected', 'active']);
    for (const person of [waiting, rejected, reinstated]) await expectAllAccepted(person);
  });

  it('accepts it after leaving the section and being removed from the institution', async () => {
    const student = await newStudent();
    await leave(student);
    await member(student, 'remove');
    await joinSection(student);
    expect(await statusOf(student)).toEqual(['pending', 'pending']);
    await expectAllAccepted(student);
  });

  it('accepts it when the teacher invites the student again', async () => {
    const student = await newStudent();
    await q(`UPDATE app_user SET national_id = 'V-31999001' WHERE user_id = $1`, [student.id]);
    await leave(student);
    await member(student, 'remove');
    await joinInstitution(student); // waiting for the institution, so the roster only invites them
    const [{ email }] = await q('SELECT email FROM app_user WHERE user_id = $1', [student.id]);
    const csv = `cedula,nombres,apellidos,correo\nV-31999001,Ana,Torres,${email}`;
    await ok(request(ctx.app).post('/institutions/1/teacher/sections/1/roster').set('Authorization', `Bearer ${maria}`).type('text/csv').send(csv));
    expect(await statusOf(student)).toEqual(['pending', 'invited']);
    await expectAllAccepted(student);
  });

  it('accepts a section deck whose author left and asked to join again', async () => {
    const [student, author] = [await newStudent(), await newStudent()];
    const deck = await newDeck(author.id, 'section');
    await leave(author);
    await joinSection(author);
    await expectAccepted(student, deck);
  });

  it('keeps rejecting who was never accepted in the section', async () => {
    const [waiting, rejected, invited, askedTwice] = [
      await newStudent(null), await newStudent(null), await newStudent(null), await newStudent(null),
    ];
    for (const person of [waiting, rejected, askedTwice]) await joinSection(person);
    await decideSection(rejected, 'reject');
    await q(`INSERT INTO enrollment (section_id, student_id, status) VALUES (1, $1, 'invited')`, [invited.id]);
    await leave(askedTwice); // a request withdrawn is not a stay
    await joinSection(askedTwice);
    expect(await Promise.all([waiting, rejected, invited, askedTwice].map(statusOf))).toEqual(
      ['pending', 'rejected', 'invited', 'pending'].map((enrolled) => ['active', enrolled]),
    );
    for (const person of [waiting, rejected, invited, askedTwice]) await expectAllRejected(person, [assigned, assessed]);
  });

  it('keeps rejecting who was never accepted in the institution', async () => {
    const invited = await newStudent(null, 'invited');
    const people = [await signUpComplete(ctx), await signUpComplete(ctx), await newStudent(null, 'invited')];
    const [waiting, rejected, uninvited] = people;
    for (const person of [waiting, rejected]) await joinInstitution(person);
    await decideInstitution(rejected, 'reject');
    await member(uninvited, 'remove'); // an invitation withdrawn is not a stay
    await joinInstitution(uninvited);
    expect((await Promise.all(people.map(statusOf))).map(([m]) => m)).toEqual(['pending', 'rejected', 'pending']);
    for (const person of people) await expectAllRejected(person, [assigned, assessed, shared]);
    // Someone only invited has not finished signing up: the route answers before looking at the cards.
    const body = { device: 'Prueba', changes: [{ id: 1, op: 'insert', recordId: '1', ...review(shared.cardId) }] };
    expect((await send('post', '/sync/push', invited.accessToken, body)).status).toBe(403);
  });

  it('keeps rejecting who withdrew the request or lost the invitation before being accepted', async () => {
    const withdrawn = await newStudent(null);
    await joinSection(withdrawn);
    await leave(withdrawn);
    expect(await statusOf(withdrawn)).toEqual(['active', 'left']);
    await expectAllRejected(withdrawn, [assigned, assessed]);

    const uninvited = await newStudent(1, 'invited');
    await member(uninvited, 'remove');
    expect(await statusOf(uninvited)).toEqual(['removed', 'active']);
    await expectAllRejected(uninvited, [assigned, assessed, shared]);
  });

  it('does not let them read the decks while they wait', async () => {
    const student = await newStudent();
    const downloaded = async () => {
      const res = await request(ctx.app).get('/sync/pull').set('Authorization', `Bearer ${student.accessToken}`);
      return res.body.tables.deck.map((d: Row) => d.deck_id);
    };
    expect(await downloaded()).toEqual(expect.arrayContaining([assigned.deckId, assessed.deckId]));
    await leave(student);
    await joinSection(student);
    expect(await downloaded()).toEqual([]);
  });
});

describe('an id of somebody else', () => {
  const MISSING = 2_000_000_000;
  const optionOf = async (cardId: number) =>
    (await q(`INSERT INTO card_option (card_id, text, is_correct) VALUES ($1, 'R', TRUE) RETURNING option_id`, [cardId]))[0].option_id as number;

  it('answers the same as one that does not exist: cards, decks, assessments and options', async () => {
    const student = await newStudent();
    const foreign = await newDeck(2, 'institution', foreignSubject);
    const own = await newDeck(student.id, 'private');
    const option = await optionOf(foreign.cardId);
    await newAssessment(foreign.deckId, 'published', foreign.cardId);
    const [{ assessment_id: exam }] = await q(`UPDATE assessment SET section_id = $2 WHERE deck_id = $1 RETURNING assessment_id`, [foreign.deckId, section2]);
    const [{ assessment_id: diagnostic }] = await q(
      `INSERT INTO assessment (deck_id, type, status, title) VALUES ($1, 'diagnostic', 'published', 'Diagnóstica') RETURNING assessment_id`, [foreign.deckId]);
    await q('INSERT INTO question (assessment_id, card_id, position) VALUES ($1, $2, 1)', [diagnostic, foreign.cardId]);

    const about = ({ card, deck, assessment, chosen }: { card: number; deck: number; assessment: number; chosen: number }) => {
      const challenge_id = randomUUID();
      return [
        { table: 'challenge', payload: { challenge_id } },
        { table: 'challenge_card', payload: { challenge_id, card_id: card, confirmed: true } },
        { table: 'challenge_card', payload: { challenge_id, card_id: card, selected_option_id: MISSING, confirmed: true } },
        { table: 'challenge_card', payload: { challenge_id, card_id: own.cardId, selected_option_id: chosen, confirmed: true } },
        { table: 'card_state', payload: { card_id: card, status: 'review', stability: 3, difficulty: 5 } },
        { table: 'card_state', op: 'update', payload: { card_id: card, status: 'inventado' } },
        review(card),
        review(card, { rating: 9 }),
        review(card, { challenge_id: randomUUID() }),
        { table: 'error_report', payload: { card_id: card, reason: 'wrong_answer', reported_at: '2026-12-01T10:00:00Z' } },
        { table: 'deck_subscription', payload: { deck_id: deck } },
        { table: 'deck_subscription', op: 'update', payload: { deck_id: deck, exam_date: '2027-01-10' } },
        { table: 'deck_subscription', op: 'delete', payload: { deck_id: deck } },
        ...[1, 2].map((attempt_number) => ({
          table: 'attempt', payload: { attempt_id: randomUUID(), assessment_id: assessment, attempt_number, started_at: '2026-12-01T10:00:00Z' },
        })),
      ];
    };
    const missing = await push(student, about({ card: MISSING, deck: MISSING, assessment: MISSING, chosen: MISSING }));
    expect(missing.map((r) => r.status)).toEqual(['applied', ...Array(11).fill('rejected'), 'applied', 'rejected', 'rejected']);
    for (const assessment of [exam, diagnostic]) {
      expect(await push(student, about({ card: foreign.cardId, deck: foreign.deckId, assessment, chosen: option }))).toEqual(missing);
    }
  });

  it('still takes the option chosen offline that an edit left in the copy an assessment keeps', async () => {
    const student = await newStudent();
    const own = await newDeck(student.id, 'private');
    const [{ card_id: copy }] = await q(`INSERT INTO card (deck_id, front, back, is_active) VALUES ($1, 'P', 'R', FALSE) RETURNING card_id`, [own.deckId]);
    const challenge_id = randomUUID();
    expect(await push(student, [
      { table: 'challenge', payload: { challenge_id } },
      { table: 'challenge_card', payload: { challenge_id, card_id: own.cardId, selected_option_id: await optionOf(copy), confirmed: true } },
    ])).toEqual(Array(2).fill({ status: 'applied' }));
  });
});

describe('large bodies', () => {
  const routes = [
    ['post', '/sync/push', 'application/json'],
    ['post', '/institutions/1/decks', 'application/json'],
    ['patch', '/institutions/1/decks/1', 'application/json'],
    ['post', '/institutions/1/teacher/sections/1/roster', 'text/csv'],
    ['post', '/admin/institutions/1/roster/import', 'text/csv'],
  ] as const;
  const post = (method: 'post' | 'patch', path: string, type: string, size: number, token?: string) => {
    const req = request(ctx.app)[method](path).set('Content-Type', type);
    if (token) req.set('Authorization', `Bearer ${token}`);
    return req.send('x'.repeat(size)); // not JSON: parsing it would answer 400
  };

  it.each(routes)('%s %s checks the session before reading the body', async (method, path, type) => {
    for (const size of [200_000, 1_200_000]) {
      const res = await post(method, path, type, size);
      expect([res.status, res.body.error.code]).toEqual([401, 'UNAUTHENTICATED']);
    }
  });

  it('checks the institution before reading a deck', async () => {
    const outsider = await signUpComplete(ctx);
    const res = await post('post', '/institutions/1/decks', 'application/json', 1_200_000, outsider.accessToken);
    expect([res.status, res.body.error.code]).toEqual([403, 'NOT_A_MEMBER']);
  });

  it('keeps the limits with a session: 1 MB for a batch or a deck, 100 KB for the rest', async () => {
    const pad = 'x'.repeat(900_000);
    expect((await send('post', '/sync/push', maria, { device: 'Prueba', changes: [], pad })).status).toBe(200);
    expect((await send('patch', '/institutions/1/decks/1', maria, { name: 'Modelo ER', pad })).status).toBe(200);
    for (const [method, path, size] of [
      ['post', '/sync/push', 1_200_000],
      ['post', '/institutions/1/decks', 1_200_000],
      ['patch', '/institutions/1/teacher/sections/1/join-settings', 200_000],
    ] as const) {
      expect((await post(method, path, 'application/json', size, maria)).status).toBe(413);
    }
  });
});
