import pg from 'pg';

/** Pool whose connections all use the "memora" schema of database/memora_postgresql.sql. */
export const createPool = (connectionString: string) =>
  new pg.Pool({ connectionString, options: '-c search_path=memora' });

/** Runs `work` inside BEGIN/COMMIT on one connection; rolls back on any error. */
export async function withTransaction<T>(pool: pg.Pool, work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}
