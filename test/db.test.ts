// Connections cut by PostgreSQL (restart, administrator command): the API must keep running.
import pg from 'pg';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { withTransaction } from '../src/db.js';
import { createTestContext, signUpComplete } from './helpers.js';

const LOST = 'PostgreSQL connection lost (57P01); the pool will open a new one.';

describe('connections cut by PostgreSQL', () => {
  let ctx: Awaited<ReturnType<typeof createTestContext>>;
  let accessToken: string;
  let log: MockInstance<typeof console.error>;
  beforeAll(async () => {
    ctx = await createTestContext();
    ({ accessToken } = await signUpComplete(ctx));
  });
  beforeEach(() => {
    log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => log.mockRestore());
  afterAll(() => ctx.close());

  /** Cuts every connection of this test's own database, as a PostgreSQL restart does. */
  async function cutConnections() {
    const admin = new pg.Client({ connectionString: ctx.config.databaseUrl });
    await admin.connect();
    const { rowCount } = await admin.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
        WHERE datname = current_database() AND pid <> pg_backend_pid()`,
    );
    await admin.end();
    return rowCount;
  }

  /** Two transactions that change the same two people in opposite order, both holding the first one at the same time. */
  it('runs again the transaction PostgreSQL stops to break a deadlock', async () => {
    const [a, b] = [(await signUpComplete(ctx)).id, (await signUpComplete(ctx)).id];
    let runs = 0;
    let holding = 0;
    let bothHold = () => {};
    const ready = new Promise<void>((resolve) => (bothHold = resolve));
    const rename = (ids: number[], letter: string) =>
      withTransaction(ctx.pool, async (client) => {
        runs += 1;
        for (const [i, id] of ids.entries()) {
          await client.query('UPDATE app_user SET first_names = first_names || $2 WHERE user_id = $1', [id, letter]);
          if (i === 0 && (holding += 1) === 2) bothHold();
          if (i === 0) await ready;
        }
      });
    await Promise.all([rename([a, b], 'X'), rename([b, a], 'Y')]);
    expect(runs).toBe(3);
    const { rows } = await ctx.pool.query('SELECT right(first_names, 2) AS last FROM app_user WHERE user_id = ANY($1)', [[a, b]]);
    expect(new Set(rows.map((r) => [...r.last].sort().join('')))).toEqual(new Set(['XY'])); // each one once
  });

  it('does not run again after any other error, and gives up on a deadlock that goes on', async () => {
    for (const [code, expected] of [['23505', 1], ['40P01', 3]] as const) {
      const work = vi.fn(async () => Promise.reject(Object.assign(new Error('stopped'), { code })));
      await expect(withTransaction(ctx.pool, work)).rejects.toThrow('stopped');
      expect(work).toHaveBeenCalledTimes(expected);
    }
  });

  const me = () => request(ctx.app).get('/me').set('Authorization', `Bearer ${accessToken}`);

  it('answers again after losing its idle connections and logs only the error code', async () => {
    expect((await me()).status).toBe(200);
    const idle = ctx.pool.idleCount;
    expect(idle).toBeGreaterThan(0);

    expect(await cutConnections()).toBe(idle);
    await vi.waitFor(() => expect(ctx.pool.totalCount).toBe(0));

    expect((await me()).status).toBe(200);
    expect(log.mock.calls).toEqual(Array.from({ length: idle }, () => [LOST]));
  });

  it('survives losing a connection between two queries of a transaction', async () => {
    const lost = withTransaction(ctx.pool, async (client) => {
      const closed = new Promise((resolve) => client.once('end', resolve));
      await cutConnections();
      await closed;
      throw new Error('first error');
    });
    await expect(lost).rejects.toThrow('first error');
    expect(log).toHaveBeenCalledWith(LOST);
    expect(ctx.pool.totalCount).toBe(0);
    expect((await me()).status).toBe(200);
  });
});
