// «Hoy» is the day in Venezuela (UTC−4), not the server's: after 8 p.m. there, in UTC it is already tomorrow. Sample
// data: Pedro (1) administers institution 1, María (2) teaches Sección 1, Luis (3) studies there.
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createTokenService } from '../src/auth/tokens.js';
import { createPool } from '../src/db.js';
import { createTestContext, signUpComplete } from './helpers.js';

type Row = Record<string, any>;
let ctx: Awaited<ReturnType<typeof createTestContext>>;
beforeAll(async () => {
  ctx = await createTestContext();
});
afterEach(() => vi.useRealTimers());
afterAll(() => ctx.close());

const q = async (sql: string, params: unknown[] = []): Promise<Row[]> => (await ctx.pool.query(sql, params)).rows;
const tokenOf = async (userId: number) => {
  const [{ password_hash }] = await q('SELECT password_hash FROM app_user WHERE user_id = $1', [userId]);
  const tokens = createTokenService(ctx.config.jwtSecret, { access: '15m', refresh: '30d' });
  return (await tokens.issue(userId, password_hash)).accessToken;
};
const send = async (userId: number, method: 'get' | 'put' | 'patch', path: string, body?: object) =>
  request(ctx.app)[method](path).set('Authorization', `Bearer ${await tokenOf(userId)}`).send(body);

describe('dates chosen at 9:30 p.m. on 28 December in Venezuela', () => {
  const [YESTERDAY, TODAY, TOMORROW] = ['2026-12-27', '2026-12-28', '2026-12-29'];
  const nightTime = () => vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-29T01:30:00Z') });

  it.each([
    ['exam date', 2, 'put', '/institutions/1/teacher/sections/1/assignments/1', 'examDate'],
    ['expiry of the section code', 2, 'patch', '/institutions/1/teacher/sections/1/join-settings', 'codeExpiresOn'],
    ['expiry of the institution code', 1, 'patch', '/admin/institutions/1/join', 'codeExpiresOn'],
  ] as const)('%s: today is valid and yesterday is not', async (_name, userId, method, path, field) => {
    nightTime();
    expect((await send(userId, method, path, { [field]: TODAY })).status).toBe(200);
    const past = await send(userId, method, path, { [field]: YESTERDAY });
    expect(past.status).toBe(400);
    expect(past.body.error.fields).toEqual({ [field]: expect.any(String) });
  });

  it('a birth date cannot be tomorrow', async () => {
    const { id } = await signUpComplete(ctx);
    nightTime();
    const profile = { nationalId: 'V-29.111.222', firstNames: 'Ana', lastNames: 'Torres', sex: 'female' };
    const res = await send(id, 'put', '/me/profile', { ...profile, birthDate: TOMORROW });
    expect(res.status).toBe(400);
    expect(res.body.error.fields).toEqual({ birthDate: expect.any(String) });
  });
});

describe('expiry of a join code: its last moment is a time in Venezuela', () => {
  it.each([
    ['section', '/sections/by-code/', [2, 'get', '/institutions/1/teacher/sections/1']],
    ['institution', '/institutions/by-code/', [1, 'get', '/admin/institutions/1/join']],
  ] as const)('%s', async (table, path, panelOf) => {
    const { id } = await signUpComplete(ctx);
    const [{ join_code }] = await q(`SELECT join_code FROM ${table} WHERE ${table}_id = 1`);
    // The database runs in UTC, 4 hours ahead: 3 hours before its clock is still one hour to go.
    for (const [hours, status] of [[3, 200], [5, 410]]) {
      await q(`UPDATE ${table} SET code_expires_at = LOCALTIMESTAMP - make_interval(hours => $1::int) WHERE ${table}_id = 1`, [hours]);
      expect((await send(id, 'get', path + join_code)).status).toBe(status);
      const panel = await send(panelOf[0], panelOf[1], panelOf[2]);
      expect(JSON.stringify(panel.body)).toContain(`"codeExpired":${status === 410}`);
    }
    await q(`UPDATE ${table} SET code_expires_at = NULL WHERE ${table}_id = 1`);
  });
});

it('the connection uses UTC even when the database is set to another time zone', async () => {
  await q(`ALTER DATABASE ${new URL(ctx.config.databaseUrl).pathname.slice(1)} SET timezone TO 'America/Caracas'`);
  const pool = createPool(ctx.config.databaseUrl);
  try {
    expect((await pool.query('SHOW timezone')).rows).toEqual([{ TimeZone: 'UTC' }]);
  } finally {
    await pool.end();
  }
});

it('the section code lasts until the last minute of the day', async () => {
  const chosen = await send(2, 'patch', '/institutions/1/teacher/sections/1/join-settings', { codeExpiresOn: '2099-09-30' });
  expect(chosen.body.section.codeExpiresOn).toBe('2099-09-30');
  const [row] = await q(`SELECT to_char(code_expires_at, 'YYYY-MM-DD HH24:MI:SS') AS expires FROM section WHERE section_id = 1`);
  expect(row.expires).toBe('2099-09-30 23:59:59');
});

it('the audit log is filtered by the day in Venezuela', async () => {
  // 11 p.m. on 10 March there.
  await q(
    `INSERT INTO audit_log (user_id, institution_id, action, table_name, record_id, occurred_at)
     VALUES (1, 1, 'night_test', 'section', '1', '2026-03-11 03:00')`,
  );
  const found = async (day: string) =>
    (await send(1, 'get', `/admin/institutions/1/audit?action=night_test&from=${day}&to=${day}`)).body.entries.length;
  expect([await found('2026-03-10'), await found('2026-03-11')]).toEqual([1, 0]);
});

it('the teacher sees a review at 11 p.m. on the day the student did it', async () => {
  await q('DELETE FROM review_log WHERE student_id = 3');
  // 11 p.m. two days ago in Venezuela is 3 a.m. of the next day in UTC.
  await q(
    `INSERT INTO review_log (student_id, card_id, occurred_at, source, rating, applied_rating, response_time_ms, new_stability, new_difficulty)
     VALUES (3, 1, (LOCALTIMESTAMP - INTERVAL '4 hours')::date - 1 + TIME '03:00', 'review', 3, 3, 3000, 5, 5)`,
  );
  await q(`UPDATE reinforcement_plan SET created_at = (LOCALTIMESTAMP - INTERVAL '4 hours')::date - 1 + TIME '03:00'`);
  const section = await send(2, 'get', '/institutions/1/teacher/sections/1');
  expect(section.body.students.find((s: Row) => s.studentId === 3).daysSinceReview).toBe(2);
  const { body } = await send(2, 'get', '/institutions/1/teacher/sections/1/students/3');
  expect(body.daysSinceReview).toBe(2);
  expect(body.plan).toMatchObject({ day: 3, days: 3 });
  expect(body.activity.map((d: Row) => d.reviews)).toEqual([0, 0, 0, 0, 1, 0, 0]);
});
