// `locked` of GET …/teacher/sections/:id/students/:id: the units the student's own phone locks in the daily queue. The
// expected ones come from running the phone's code (memora-app: src/services/review/dailyQueue.ts) over the pull of each case.
import { randomBytes } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestContext, signUpComplete } from './helpers.js';

let ctx: Awaited<ReturnType<typeof createTestContext>>;
beforeAll(async () => {
  ctx = await createTestContext();
});
afterAll(() => ctx.close(), 60_000);

type Person = Awaited<ReturnType<typeof signUpComplete>>;
const q = async <T = Record<string, number>>(sql: string, params: unknown[] = []) => (await ctx.pool.query(sql, params)).rows as T[];
const code = (length: number) => Array.from(randomBytes(length), (b) => '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'[b % 32]).join('');

/** [mastered, total] cards of units 1, 2 and 3. */
type Cards = [number, number][];
type Deck = {
  by?: 'teacher' | 'student' | 'mate';
  /** How it reaches the student, on top of being theirs. */
  via?: ('assigned' | 'added' | 'endorsed' | 'other section' | 'assessment')[];
  cards: Cards;
  /** Not mastered cards of unit 1 that were deleted. */
  removed?: number;
  /** Changes after it was shared. */
  then?: string;
};
type Case = { name: string; decks: Deck[]; unlock?: number; locked: number[] };

const TWO: Cards = [[0, 0], [0, 2], [0, 2]];
const assigned = (cards: Cards, more: Partial<Deck> = {}): Deck => ({ via: ['assigned'], cards, ...more });

const CASES: Case[] = [
  { name: 'nothing reviewed', decks: [assigned([[0, 2], [0, 2], [0, 2]])], locked: [2, 3] },
  { name: 'exactly 80 %', decks: [assigned([[4, 5], [0, 2], [0, 2]])], locked: [3] },
  { name: 'a unit unlocked before', decks: [assigned([[0, 2], [0, 2], [0, 2]])], unlock: 2, locked: [3] },
  { name: 'several assigned decks', decks: [assigned([[2, 2], [0, 2]]), assigned([[0, 2], [0, 0], [0, 2]])], locked: [2, 3] },
  { name: 'deleted cards', decks: [assigned([[2, 2], [0, 2], [0, 2]], { removed: 3 })], locked: [3] },
  { name: 'a deleted deck', decks: [assigned([[2, 2], [0, 2], [0, 2]]), assigned([[0, 3]], { then: 'is_deleted = TRUE' })], locked: [3] },
  { name: 'a unit without cards', decks: [assigned([[2, 2], [0, 0], [0, 2]])], locked: [] },
  { name: 'an endorsed deck they added', decks: [{ by: 'mate', via: ['endorsed', 'added'], cards: [[0, 2], [0, 2], [0, 2]] }], locked: [2, 3] },
  { name: 'an endorsed deck that is also assigned', decks: [assigned([[2, 2], [0, 2], [0, 2]], { by: 'mate', via: ['endorsed', 'assigned'] })], locked: [3] },
  // The cases that told the teacher something else (memora-app#156).
  { name: 'an own deck in unit 1, the assigned one mastered', decks: [assigned([[2, 2], [0, 2]]), { by: 'student', cards: [[0, 2]] }], locked: [2] },
  { name: 'an own deck in unit 1, only unit 2 assigned', decks: [assigned([[0, 0], [0, 2]]), { by: 'student', cards: [[0, 2]] }], locked: [2] },
  { name: 'an added deck that is not assigned', decks: [assigned([[2, 2], [0, 2]]), { by: 'mate', via: ['added'], cards: [[0, 2]] }], locked: [2] },
  { name: '35 of 44 cards, 79.5 %', decks: [assigned([[35, 44], [0, 2]])], locked: [2] },
  { name: 'an endorsed deck they did not add', decks: [assigned([[2, 2], [0, 2]]), { by: 'mate', via: ['endorsed'], cards: [[0, 5]] }], locked: [] },
  { name: 'a deck hidden by moderation', decks: [assigned([[2, 2], [0, 2], [0, 2]]), assigned([[0, 3]], { then: 'is_hidden = TRUE' })], locked: [3] },
  { name: 'a section without decks', decks: [], locked: [] },
  // More of what decides which decks count.
  { name: 'their own deck, hidden by moderation', decks: [assigned(TWO), { by: 'student', cards: [[0, 2]], then: 'is_hidden = TRUE' }], locked: [2, 3] },
  { name: 'an added deck that became private', decks: [assigned(TWO), { by: 'mate', via: ['added'], cards: [[0, 2]], then: "visibility = 'private'" }], locked: [3] },
  { name: 'the same, still on the phone for an assessment', decks: [assigned(TWO), { by: 'mate', via: ['added', 'assessment'], cards: [[0, 2]], then: "visibility = 'private'" }], locked: [2, 3] },
  { name: 'a deck of another section of theirs', decks: [assigned(TWO), { via: ['other section'], cards: [[0, 2]] }], locked: [2, 3] },
];

async function build({ decks, unlock }: Pick<Case, 'decks' | 'unlock'>) {
  const [teacher, student, mate] = [await signUpComplete(ctx), await signUpComplete(ctx), await signUpComplete(ctx)];
  const [{ institution_id: institutionId }] = await q(
    `INSERT INTO institution (name, type, join_code, status, created_by) VALUES ('Universidad B', 'university', $1, 'active', $2) RETURNING institution_id`,
    [code(8), teacher.id],
  );
  for (const [person, role] of [[teacher, 'teacher'], [student, 'student'], [mate, 'student']] as const) {
    await q(`INSERT INTO membership (user_id, institution_id, role, status) VALUES ($1, $2, $3, 'active')`, [person.id, institutionId, role]);
  }
  const [{ subject_id: subjectId }] = await q(
    `WITH a AS (INSERT INTO area (institution_id, name) VALUES ($1, 'Ingeniería') RETURNING area_id)
     INSERT INTO subject (area_id, code, name) SELECT area_id, 'SI3', 'Sistemas' FROM a RETURNING subject_id`,
    [institutionId],
  );
  const [{ term_id: termId }] = await q(
    `INSERT INTO academic_term (institution_id, name, starts_on, ends_on) VALUES ($1, '2026-II', '2026-09-14', '2027-01-29') RETURNING term_id`,
    [institutionId],
  );
  const units = (
    await q(`INSERT INTO unit (subject_id, number, name) SELECT $1, n, 'U' || n FROM generate_series(1, 3) n RETURNING unit_id`, [subjectId])
  ).map((u) => u.unit_id);
  const section = async (name: string, people: Person[]) => {
    const [{ section_id }] = await q(
      `INSERT INTO section (subject_id, term_id, teacher_id, name, join_code) VALUES ($1, $2, $3, $4, $5) RETURNING section_id`,
      [subjectId, termId, teacher.id, name, code(6)],
    );
    for (const p of people) await q(`INSERT INTO enrollment (section_id, student_id, status) VALUES ($1, $2, 'active')`, [section_id, p.id]);
    return section_id;
  };
  const sectionId = await section('Sección 1', [student, mate]);
  const otherId = await section('Sección 2', [student]);

  for (const { by = 'teacher', via = [], cards, removed = 0, then } of decks) {
    const [{ deck_id }] = await q(`INSERT INTO deck (author_id, subject_id, name, visibility) VALUES ($1, $2, 'Mazo reservado', $3) RETURNING deck_id`, [
      { teacher, student, mate }[by].id,
      subjectId,
      by === 'student' ? 'private' : 'section',
    ]);
    for (const [i, [mastered, total]] of cards.entries()) {
      await q(
        `WITH c AS (INSERT INTO card (deck_id, unit_id, front, back) SELECT $1, $2, 'p' || n, 'r' FROM generate_series(1, $3::int) n RETURNING card_id)
         INSERT INTO card_state (student_id, card_id, status, stability, difficulty, last_review_at, due_at)
         SELECT $4, card_id, 'mastered', 30, 5, LOCALTIMESTAMP, LOCALTIMESTAMP + INTERVAL '30 days' FROM c ORDER BY card_id LIMIT $5`,
        [deck_id, units[i], total, student.id, mastered],
      );
    }
    await q(`INSERT INTO card (deck_id, unit_id, front, back, is_active) SELECT $1, $2, 'p', 'r', FALSE FROM generate_series(1, $3::int)`, [deck_id, units[0], removed]);
    if (via.includes('added')) await q('INSERT INTO deck_subscription (student_id, deck_id) VALUES ($1, $2)', [student.id, deck_id]);
    if (via.includes('assigned')) await q('INSERT INTO deck_assignment (deck_id, section_id) VALUES ($1, $2)', [deck_id, sectionId]);
    if (via.includes('other section')) await q('INSERT INTO deck_assignment (deck_id, section_id) VALUES ($1, $2)', [deck_id, otherId]);
    if (via.includes('endorsed')) {
      await q(`INSERT INTO deck_endorsement (deck_id, section_id, teacher_id, status, reviewed_at) VALUES ($1, $2, $3, 'approved', LOCALTIMESTAMP)`, [deck_id, sectionId, teacher.id]);
    }
    if (via.includes('assessment')) {
      await q(`INSERT INTO assessment (deck_id, section_id, type, status, title) VALUES ($1, $2, 'teacher', 'published', 'Parcial')`, [deck_id, sectionId]);
    }
    if (then) await q(`UPDATE deck SET ${then} WHERE deck_id = $1`, [deck_id]);
  }
  const path = `/institutions/${institutionId}/teacher/sections/${sectionId}/students/${student.id}`;
  const as = (r: request.Test) => r.set('Authorization', `Bearer ${teacher.accessToken}`);
  const read = async () => {
    const res = await as(request(ctx.app).get(path));
    expect(res.status).toBe(200);
    return res.body as { units: { unitId: number; number: number; locked?: boolean }[] };
  };
  const unlockUnit = (number: number) => as(request(ctx.app).post(`${path}/unlocks`)).send({ unitId: units[number - 1], reason: 'Reposo médico' });
  if (unlock) expect((await unlockUnit(unlock)).status).toBeLessThan(300);
  return { read, unlockUnit, student, institutionId };
}

const lockedOf = (body: { units: { number: number; locked?: boolean }[] }) => body.units.filter((u) => u.locked).map((u) => u.number);

describe('locked units of a student, for their teacher (RF-46)', () => {
  it.each(CASES)('$name', async ({ locked, ...options }) => {
    const { read } = await build(options);
    expect(lockedOf(await read())).toEqual(locked);
  });

  it('an unlock counts right away', async () => {
    const { read, unlockUnit } = await build({ decks: [assigned([[0, 2], [0, 2], [0, 2]])] });
    await unlockUnit(3);
    expect(lockedOf(await read())).toEqual([2]);
  });

  it('says nothing of the decks behind it, and personal decks change nothing', async () => {
    const { read, student } = await build({ decks: [assigned([[2, 2], [0, 2]]), { by: 'student', cards: [[0, 2]] }] });
    const before = await read();
    expect(Object.keys(before.units[0]).sort()).toEqual(['locked', 'mastery', 'name', 'number', 'unitId', 'unlocked']);
    expect(JSON.stringify(before)).not.toContain('Mazo reservado');
    const [{ deck_id }] = await q(`INSERT INTO deck (author_id, name) VALUES ($1, 'Mi diario') RETURNING deck_id`, [student.id]);
    await q(`INSERT INTO card (deck_id, front, back) VALUES ($1, 'p', 'r')`, [deck_id]);
    expect(await read()).toEqual(before);
  });

  it('is left out in a suspended institution, where nothing is studied', async () => {
    const { read, institutionId } = await build({ decks: [assigned([[0, 2], [0, 2], [0, 2]])] });
    await q(`UPDATE institution SET status = 'suspended' WHERE institution_id = $1`, [institutionId]);
    expect((await read()).units.map((u) => 'locked' in u)).toEqual([false, false, false]);
  });
});
