// Grouped statistics of Usuarios (screen 36, RF-56, RNF-12). Each test uses its own institution.
import { randomBytes } from 'node:crypto';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { hideSmallGroups } from '../src/admin/student-stats.js';
import { createTestContext, signUpComplete } from './helpers.js';

let ctx: Awaited<ReturnType<typeof createTestContext>>;
beforeAll(async () => {
  ctx = await createTestContext();
});
afterEach(() => vi.useRealTimers());
afterAll(() => ctx.close());

type Student = { sex?: string | null; birthDate?: string | null; role?: string; status?: string };

const join = (userId: number, institutionId: number, role: string, status = 'active', areaId: number | null = null) =>
  ctx.pool.query('INSERT INTO membership (user_id, institution_id, role, status, area_id) VALUES ($1, $2, $3, $4, $5)', [
    userId, institutionId, role, status, areaId,
  ]);

async function insertInstitution(students: Student[] = []) {
  const admin = await signUpComplete(ctx);
  const code = [...randomBytes(8)].map((b) => '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'[b % 32]).join('');
  const { rows } = await ctx.pool.query(
    `INSERT INTO institution (name, type, join_code, created_by) VALUES ($1, 'university', $2, $3) RETURNING institution_id`,
    [`Universidad ${code}`, code, admin.id],
  );
  const id = rows[0].institution_id as number;
  await join(admin.id, id, 'institution_admin');
  for (const s of students) {
    const { id: userId } = await signUpComplete(ctx);
    await ctx.pool.query('UPDATE app_user SET sex = $2, birth_date = $3 WHERE user_id = $1', [userId, s.sex ?? null, s.birthDate ?? null]);
    await join(userId, id, s.role ?? 'student', s.status);
  }
  return { id, admin };
}
const times = (n: number, student: Student) => Array.from({ length: n }, () => student);

const get = (institutionId: number, accessToken: string) =>
  request(ctx.app).get(`/admin/institutions/${institutionId}/student-stats`).set('Authorization', `Bearer ${accessToken}`);
const statsOf = async ({ id, admin }: Awaited<ReturnType<typeof insertInstitution>>) => {
  const res = await get(id, admin.accessToken);
  expect(res.status).toBe(200);
  const counts = (groups: { group: string; count: number | null }[]) => Object.fromEntries(groups.map((g) => [g.group, g.count]));
  return { total: res.body.stats.total, sex: counts(res.body.stats.sex), age: counts(res.body.stats.age), text: res.text };
};

describe('who can read them', () => {
  it('only an active administrator of that institution', async () => {
    const inst = await insertInstitution();
    const other = await insertInstitution();
    const { rows } = await ctx.pool.query(`INSERT INTO area (institution_id, name) VALUES ($1, 'Odontología') RETURNING area_id`, [inst.id]);
    for (const [role, areaId] of [['student', null], ['teacher', null], ['area_admin', rows[0].area_id]] as const) {
      const person = await signUpComplete(ctx);
      await join(person.id, inst.id, role, 'active', areaId);
      const res = await get(inst.id, person.accessToken);
      expect([res.status, res.body.error.code]).toEqual([403, 'ROLE_REQUIRED']);
    }
    const removed = await signUpComplete(ctx);
    await join(removed.id, inst.id, 'institution_admin', 'removed');
    for (const person of [other.admin, removed]) expect((await get(inst.id, person.accessToken)).status).toBe(403);
    expect((await get(inst.id, 'invalid')).status).toBe(401);
  });
});

describe('what they count', () => {
  it('active students of this institution, with those who did not give their data', async () => {
    const mine = [
      ...times(5, { sex: 'female', birthDate: '2000-01-01' }),
      ...times(6, { sex: 'male' }),
      ...times(3, { sex: 'unspecified' }),
      ...times(4, { sex: null }),
    ];
    const inst = await insertInstitution([
      ...mine,
      ...times(2, { sex: 'female', role: 'teacher' }),
      ...(['invited', 'pending', 'rejected', 'removed'] as const).map((status) => ({ sex: 'female', status })),
    ]);
    await insertInstitution(times(9, { sex: 'female' }));
    expect(await statsOf(inst)).toMatchObject({ total: 18, sex: { female: 5, male: 6, not_given: 7 } });
  });

  it('puts each age in its group with the day of Venezuela', async () => {
    // 9:30 p.m. on 28 December in Venezuela; in UTC it is already the 29th.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-29T01:30:00Z') });
    const inst = await insertInstitution([
      ...times(5, { birthDate: '2008-12-29' }), // 18 tomorrow
      ...times(6, { birthDate: '2008-12-28' }), // 18 today
      ...times(1, { birthDate: '2005-12-29' }), // 20
      ...times(8, { birthDate: '2005-12-28' }), // 21
      ...times(9, { birthDate: '2002-12-28' }), // 24
      ...times(1, { birthDate: '1999-12-29' }), // 26
      ...times(11, { birthDate: '1999-12-28' }), // 27
      ...times(12, { birthDate: null }),
    ]);
    expect((await statsOf(inst)).age).toEqual({
      under_18: 5, '18_20': 7, '21_23': 8, '24_26': 10, '27_plus': 11, not_given: 12,
    });
  });

  it('hides a single small group together with the next one, and the answer has no other trace of them', async () => {
    const inst = await insertInstitution([...times(8, { sex: 'female' }), ...times(6, { sex: 'male' }), ...times(2, {})]);
    const stats = await statsOf(inst);
    expect(stats).toMatchObject({ total: 16, sex: { female: 8, male: null, not_given: null } });
    expect(JSON.parse(stats.text).stats.sex).toEqual([
      { group: 'female', count: 8 }, { group: 'male', count: null }, { group: 'not_given', count: null },
    ]);
  });

  it('an institution without students', async () => {
    expect(await statsOf(await insertInstitution())).toMatchObject({ total: 0, sex: { female: null, male: null, not_given: null } });
  });
});

describe('hideSmallGroups', () => {
  it.each([
    ['no small group', [5, 6, 7], [5, 6, 7]],
    ['only one small', [120, 90, 3], [120, null, null]],
    ['nobody in a group', [120, 90, 0], [120, null, null]],
    ['a tie for the next one: which was hidden would tell them apart', [5, 5, 0], [null, null, null]],
    ['several small that add up to their maximum', [4, 4, 4, 9, 20, 30], [null, null, null, null, 20, 30]],
    ['all small', [4, 1, 0], [null, null, null]],
  ])('%s', (_name, counts, expected) => {
    expect(hideSmallGroups(counts)).toEqual(expected);
  });

  it('whoever knows the total and this rule cannot work out any hidden count', () => {
    // Every way to spread up to 24 people in 4 groups, by what the administrator sees.
    const seen = new Map<string, number[][]>();
    const spread = (counts: number[], left: number): void => {
      if (counts.length === 3) {
        const all = [...counts, left];
        const key = JSON.stringify([all.reduce((a, b) => a + b), hideSmallGroups(all)]);
        seen.set(key, [...(seen.get(key) ?? []), all]);
        return;
      }
      for (let n = 0; n <= left; n += 1) spread([...counts, n], left - n);
    };
    for (let total = 1; total <= 24; total += 1) spread([], total);
    const deduced = [...seen].filter(([key, possible]) => {
      const shown = JSON.parse(key)[1] as (number | null)[];
      return shown.some((n, i) => n === null && new Set(possible.map((p) => p[i])).size === 1);
    });
    expect(seen.size).toBeGreaterThan(100);
    expect(deduced).toEqual([]);
  });
});
