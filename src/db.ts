import pg from 'pg';

/**
 * PostgreSQL closed a connection (restart, administrator command, network). Only the code is logged:
 * pg attaches the client, with its credentials, to these errors.
 */
const logLostConnection = (err: Error & { code?: string }) =>
  console.error(`PostgreSQL connection lost (${err.code ?? 'closed by the server'}); the pool will open a new one.`);

/**
 * Pool whose connections all use the "memora" schema of database/memora_postgresql.sql, and UTC whatever the
 * database is set to: its timestamps have no zone and are in UTC.
 */
export function createPool(connectionString: string) {
  const pool = new pg.Pool({ connectionString, options: '-c search_path=memora -c timezone=UTC' });
  // Without a listener Node ends the process. The pool reports its idle connections; one in use between
  // two queries of a transaction has no listener of its own, so it gets one until it is released.
  pool.on('error', logLostConnection);
  pool.on('acquire', (client) => client.on('error', logLostConnection));
  pool.on('release', (_err, client) => client.removeListener('error', logLostConnection));
  return pool;
}

/** Undoes the transaction; on a lost connection there is nothing to undo and the first error must survive. */
export const rollback = (client: pg.PoolClient) => client.query('ROLLBACK').catch(() => undefined);

const DEADLOCK = '40P01';
const MAX_TRIES = 3;

/** Whoever catches the errors of a transaction must throw this one again, so withTransaction can repeat it. */
export const isDeadlock = (err: unknown) => (err as { code?: string } | null)?.code === DEADLOCK;

/**
 * Runs `work` inside BEGIN/COMMIT on one connection; rolls back on any error. When PostgreSQL stops it to break a
 * deadlock it runs again from the start, so `work` must not change anything outside the transaction.
 */
export async function withTransaction<T>(pool: pg.Pool, work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  for (let tries = 1; ; tries += 1) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await rollback(client);
      if (!isDeadlock(err) || tries === MAX_TRIES) throw err;
    } finally {
      client.release();
    }
  }
}
