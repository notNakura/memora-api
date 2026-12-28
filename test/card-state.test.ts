// Conflict rule 1: card_state is computed from review_log with the phone's own rules (src/sync/replay.ts).
import { readFileSync } from 'node:fs';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTokenService } from '../src/auth/tokens.js';
import { applyReview, type CardMemory, NEW_CARD, type Rating } from '../src/sync/fsrs.js';
import { createTestContext, signUpComplete } from './helpers.js';

type Row = Record<string, unknown>;
type Change = { id: number; table: string; op: string; recordId: string; payload: Row };

/**
 * What memora-app really queues and stores: recordReview (origin/test c96819f) run over 25 reviews of three cards of
 * student 3, with its pending_change and card_state copied as they were. Card 10: slow answers, a failure and free
 * practice; card 20: eight failures; card 30: exam on 2026-10-20.
 */
const phoneRun: { changes: Change[]; states: Row[] } = JSON.parse(
  readFileSync(new URL('./fixtures/phone-reviews.json', import.meta.url), 'utf8'),
);

let ctx: Awaited<ReturnType<typeof createTestContext>>;
beforeAll(async () => {
  ctx = await createTestContext();
});
afterAll(async () => {
  await ctx.close();
});

let cardCounter = 1000;
/** A card of a new deck of María (teacher, user 2) in institution 1. */
async function newCard(cardId = (cardCounter += 1), visibility = 'institution') {
  await ctx.pool.query(`INSERT INTO deck (deck_id, author_id, subject_id, name, visibility) VALUES ($1, 2, 1, 'Mazo de prueba', $2)`, [
    cardId, visibility,
  ]);
  await ctx.pool.query(`INSERT INTO card (card_id, deck_id, front, back) VALUES ($1, $1, 'Pregunta', 'Respuesta')`, [cardId]);
  return cardId;
}

/** A new student of institution 1. */
async function newStudent() {
  const person = await signUpComplete(ctx);
  await ctx.pool.query(`INSERT INTO membership (user_id, institution_id, role, status) VALUES ($1, 1, 'student', 'active')`, [person.id]);
  return person;
}
type Student = { id: number; accessToken: string };

async function push(student: Student, changes: Change[]) {
  const res = await request(ctx.app)
    .post('/sync/push')
    .set('Authorization', `Bearer ${student.accessToken}`)
    .send({ device: 'Android – test', changes });
  expect(res.status).toBe(200);
  return res.body as { results: { status: string; conflict?: true }[]; conflicts: number };
}

async function stateOf(studentId: number, cardId: number): Promise<Row> {
  const { rows } = await ctx.pool.query('SELECT to_jsonb(s) AS state FROM card_state s WHERE student_id = $1 AND card_id = $2', [studentId, cardId]);
  return rows[0]?.state;
}

const alertsFor = async (cardId: number) =>
  (await ctx.pool.query(`SELECT user_id, body FROM notification WHERE type = 'leech_alert' AND link = $1`, [`reportes?tarjeta=${cardId}`])).rows;

let reviewCounter = 0;
const DAY = 86_400_000;
const T0 = Date.parse('2026-10-01T14:00:00.250Z');

/** A phone: reviews with the shared rules from the memory it has and queues what memora-app queues. */
function phone(student: Student, cardId: number, start: CardMemory = NEW_CARD) {
  let memory = start;
  return {
    memory: () => memory,
    review(day: number, rating: Rating, responseTimeMs: number): Change[] {
      const at = new Date(T0 + Math.round(day * DAY));
      const r = applyReview(memory, { rating, responseTimeMs, at, retention: 0.9 });
      memory = r.memory;
      reviewCounter += 1;
      const reviewId = `00000000-0000-4000-9000-${String(reviewCounter).padStart(12, '0')}`;
      const key = { student_id: student.id, card_id: cardId };
      return [
        {
          id: reviewCounter * 2, table: 'review_log', op: 'insert', recordId: reviewId,
          payload: {
            review_id: reviewId, ...key, occurred_at: at.toISOString(), source: 'review', rating, applied_rating: r.appliedRating,
            response_time_ms: responseTimeMs, elapsed_days: r.elapsedDays, retrievability: r.retrievability,
            new_stability: memory.stability, new_difficulty: memory.difficulty, is_synced: false,
          },
        },
        {
          id: reviewCounter * 2 + 1, table: 'card_state', op: 'insert', recordId: `${student.id}:${cardId}`,
          payload: {
            ...key, status: memory.status, stability: memory.stability, difficulty: memory.difficulty, format: memory.format,
            last_review_at: at.toISOString(), due_at: memory.dueAt!.toISOString(), lapses: memory.lapses,
            avg_response_ms: memory.avgResponseMs, is_leech: memory.isLeech,
          },
        },
      ];
    },
  };
}

describe('one phone', () => {
  let luis: Student;
  const states = async () => Promise.all(phoneRun.states.map((s) => stateOf(3, s.card_id as number)));
  /** The phone keeps "...Z" text and 0/1; the server, TIMESTAMP and BOOLEAN. */
  const expected = phoneRun.states.map((s) => ({
    ...s,
    is_leech: s.is_leech === 1,
    last_review_at: (s.last_review_at as string).replace('Z', ''),
    due_at: (s.due_at as string).replace('Z', ''),
  }));

  beforeAll(async () => {
    const { rows } = await ctx.pool.query('SELECT password_hash FROM app_user WHERE user_id = 3');
    const tokens = createTokenService(ctx.config.jwtSecret, { access: '15m', refresh: '30d' });
    luis = { id: 3, accessToken: (await tokens.issue(3, rows[0].password_hash)).accessToken };
    for (const cardId of [10, 20, 30]) await newCard(cardId);
    await ctx.pool.query(`INSERT INTO deck_subscription (student_id, deck_id, exam_date) VALUES (3, 30, '2026-10-20')`);
  });

  it('computes exactly the card_state of memora-app, without conflicts', async () => {
    const sent = await push(luis, phoneRun.changes);
    expect(sent.conflicts).toBe(0);
    expect(sent.results.every((r) => r.status === 'applied')).toBe(true);
    expect(await states()).toEqual(expected);
  });

  it('changes nothing when the same batch arrives again', async () => {
    const again = await push(luis, phoneRun.changes);
    expect(again.conflicts).toBe(0);
    expect(await states()).toEqual(expected);
    expect(await alertsFor(20)).toHaveLength(1);
  });

  it('gives the same state when the reviews arrive one by one from the newest to the oldest', async () => {
    await ctx.pool.query('DELETE FROM review_log WHERE student_id = 3 AND card_id = ANY($1)', [[10, 20, 30]]);
    await ctx.pool.query('DELETE FROM card_state WHERE student_id = 3 AND card_id = ANY($1)', [[10, 20, 30]]);
    for (const change of phoneRun.changes.filter((c) => c.table === 'review_log').reverse()) await push(luis, [change]);
    expect(await states()).toEqual(expected);
  });
});

describe('two phones', () => {
  it('end with the same state whichever arrives first, or both at once', async () => {
    const results: Row[] = [];
    for (const order of ['A first', 'B first', 'at once']) {
      const student = await newStudent();
      const cardId = await newCard();
      const [a, b] = [phone(student, cardId), phone(student, cardId)];
      const fromA = [a.review(0, 3, 5000), a.review(3, 3, 4000), a.review(12, 1, 9000), a.review(13, 3, 4000)].flat();
      const fromB = [b.review(0.01, 3, 6000), b.review(5, 3, 14_000), b.review(12.5, 3, 5000), b.review(20, 4, 3000)].flat();
      if (order === 'A first') {
        expect((await push(student, fromA)).conflicts).toBe(0);
        expect((await push(student, fromB)).conflicts).toBe(1); // B learns the merged state on its next pull
      } else if (order === 'B first') {
        await push(student, fromB);
        await push(student, fromA);
      } else await Promise.all([push(student, fromA), push(student, fromB)]);
      const { student_id: _s, card_id: _c, ...state } = await stateOf(student.id, cardId);
      results.push(state);
    }
    expect(results[0]).toMatchObject({ last_review_at: '2026-10-21T14:00:00.25', lapses: 1 });
    expect(results[1]).toEqual(results[0]);
    expect(results[2]).toEqual(results[0]);
  });
});

describe('a card with a state and no history', () => {
  const base: CardMemory = {
    status: 'mastered', stability: 34.5, difficulty: 3.2, format: 'typing', lastReviewAt: new Date(T0), dueAt: new Date(T0 + 34 * DAY),
    lapses: 5, avgResponseMs: 7900, isLeech: false,
  };
  async function studentWithBase() {
    const student = await newStudent();
    const cardId = await newCard();
    await ctx.pool.query(
      `INSERT INTO card_state (student_id, card_id, status, stability, difficulty, format, last_review_at, due_at, lapses, avg_response_ms)
       VALUES ($1, $2, 'mastered', 34.5, 3.2, 'typing', $3, $4, 5, 7900)`,
      [student.id, cardId, base.lastReviewAt!.toISOString(), base.dueAt!.toISOString()],
    );
    return { student, cardId };
  }

  it('goes on from that state, as its phone does', async () => {
    const { student, cardId } = await studentWithBase();
    const only = phone(student, cardId, base);
    const first = only.review(30, 3, 5000);
    expect((await push(student, first)).conflicts).toBe(0);
    expect((await push(student, only.review(90, 3, 5000))).conflicts).toBe(0);
    const { stability, difficulty, lapses, avgResponseMs, status } = only.memory();
    const state = { stability, difficulty, lapses, avg_response_ms: avgResponseMs, status };
    expect(await stateOf(student.id, cardId)).toMatchObject(state);
    expect(stability).toBeGreaterThan(34.5);
    await push(student, first);
    expect(await stateOf(student.id, cardId)).toMatchObject(state);
  });

  it('merges two phones in any order too', async () => {
    const results: Row[] = [];
    for (const aFirst of [true, false]) {
      const { student, cardId } = await studentWithBase();
      const [a, b] = [phone(student, cardId, base), phone(student, cardId, base)];
      const fromA = [a.review(20, 3, 5000), a.review(50, 1, 9000)].flat();
      const fromB = [b.review(25, 3, 6000), b.review(51, 3, 7000)].flat();
      for (const batch of aFirst ? [fromA, fromB] : [fromB, fromA]) await push(student, batch);
      const { student_id: _s, card_id: _c, ...state } = await stateOf(student.id, cardId);
      results.push(state);
    }
    const [{ avg_response_ms: averageA, ...stateA }, { avg_response_ms: averageB, ...stateB }] = results;
    expect(stateA).toMatchObject({ lapses: 6, last_review_at: '2026-11-21T14:00:00.25' });
    expect(stateB).toEqual(stateA);
    expect(Math.abs((averageA as number) - (averageB as number))).toBeLessThanOrEqual(2);
  });

  it('is not restarted by a phone that did not know the card or by reviews older than the state', async () => {
    const { student, cardId } = await studentWithBase();
    const before = await stateOf(student.id, cardId);
    const other = phone(student, cardId);
    await push(student, other.review(-5, 1, 5000));
    expect(await stateOf(student.id, cardId)).toEqual(before);
    await push(student, other.review(30, 3, 5000));
    await push(student, phone(student, cardId).review(-3, 1, 5000));
    expect(await stateOf(student.id, cardId)).toMatchObject({ status: 'mastered', lapses: 5 });
    expect((await stateOf(student.id, cardId)).stability).toBeGreaterThan(34.5);
  });

  it('goes on from what the phone computed when its first review was never accepted', async () => {
    const student = await newStudent();
    const cardId = await newCard();
    const only = phone(student, cardId);
    only.review(0, 3, 5000);
    const sent = await push(student, [...only.review(1, 3, 5000), ...only.review(6, 3, 5000)]);
    expect(sent.conflicts).toBe(0);
    expect(await stateOf(student.id, cardId)).toMatchObject({ stability: only.memory().stability, status: 'review' });
  });
});

describe('leech_alert', () => {
  const fail = (student: Student, cardId: number, times: number) => {
    const p = phone(student, cardId);
    return Array.from({ length: times }, (_, i) => p.review(i, 1, 5000)).flat();
  };

  it('tells the author once per card, at the 8th failure', async () => {
    const cardId = await newCard();
    const [one, two] = [await newStudent(), await newStudent()];
    const failures = fail(one, cardId, 9);
    await push(one, failures.slice(0, 14));
    expect(await alertsFor(cardId)).toEqual([]);
    await push(one, failures.slice(14, 16));
    expect(await alertsFor(cardId)).toEqual([{ user_id: 2, body: expect.stringContaining('«Pregunta» del mazo Mazo de prueba') }]);
    await push(one, failures.slice(16));
    await push(two, fail(two, cardId, 8));
    expect(await alertsFor(cardId)).toHaveLength(1);
  });

  it('is not sent for a card the student cannot see: another institution or a private deck', async () => {
    const cardId = await newCard();
    const stranger = await signUpComplete(ctx);
    await push(stranger, fail(stranger, cardId, 8));
    expect(await alertsFor(cardId)).toEqual([]);
    const secret = await newCard(undefined, 'private');
    const member = await newStudent();
    await push(member, fail(member, secret, 8));
    expect(await alertsFor(secret)).toEqual([]);
  });
});

it('rejects a review whose date cannot be placed in time, and applies the rest', async () => {
  const student = await newStudent();
  const cardId = await newCard();
  const p = phone(student, cardId);
  const [bad] = p.review(0, 3, 5000);
  bad.payload.occurred_at = 'infinity';
  const good = phone(student, cardId).review(0, 3, 5000);
  expect((await push(student, [bad, ...good])).results.map((r) => r.status)).toEqual(['rejected', 'applied', 'applied']);
});

it('settles a full batch of 250 reviews in a reasonable time', async () => {
  const student = await newStudent();
  const [many, single] = [await Promise.all(Array.from({ length: 50 }, () => newCard())), await newCard()];
  const changes = many.flatMap((cardId) => {
    const p = phone(student, cardId);
    return [p.review(0, 3, 5000), p.review(3, 3, 4000), p.review(12, 1, 9000)].flat();
  });
  const p = phone(student, single);
  for (let day = 0; day < 100; day++) changes.push(...p.review(day, day % 5 ? 3 : 1, 5000));
  const started = performance.now();
  expect((await push(student, changes)).conflicts).toBe(0);
  const elapsed = performance.now() - started;
  console.info(`250 reviews and 250 states: ${Math.round(elapsed)} ms`);
  expect(elapsed).toBeLessThan(5000);
});
