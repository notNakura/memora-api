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
