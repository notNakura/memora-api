// The scripts of db/migraciones on a database made before them: they change no row, can be repeated and cut halfway.
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createTestContext } from './helpers.js';

const script = (name: string) => readFileSync(new URL(`../db/migraciones/${name}`, import.meta.url), 'utf8');
const APPLY = script('001-mazos-propios.sql');
const UNDO = script('001-mazos-propios.deshacer.sql');

let ctx: Awaited<ReturnType<typeof createTestContext>>;
beforeAll(async () => {
  ctx = await createTestContext();
});
afterAll(() => ctx.close());

/** In its own connection, which ends as psql would leave it. */
const run = async (sql: string) => {
  const client = await ctx.pool.connect();
  try {
    await client.query(sql);
  } finally {
    client.release(true);
  }
};
const definition = async () => {
  const { rows: columns } = await ctx.pool.query(`SELECT is_nullable FROM information_schema.columns WHERE table_schema = 'memora' AND table_name = 'deck' AND column_name = 'subject_id'`);
  const { rows: rules } = await ctx.pool.query(`SELECT conname, pg_get_constraintdef(oid) AS rule FROM pg_constraint WHERE conrelid = 'memora.deck'::regclass ORDER BY conname`);
  return { nullable: columns[0].is_nullable, rules };
};
const decks = async () => (await ctx.pool.query('SELECT to_jsonb(d) AS row, xmin::text FROM deck d ORDER BY deck_id')).rows;

it('001 leaves a database like schema.sql, without writing any deck', async () => {
  const [fresh, rows] = [await definition(), await decks()];
  expect(rows.length).toBeGreaterThan(0);
  await run(UNDO);
  expect(await definition()).toMatchObject({ nullable: 'NO', rules: fresh.rules.filter((r) => r.conname !== 'deck_personal_is_private') });

  const old = await definition();
  await run(APPLY.replace('COMMIT;', ''));
  expect(await definition()).toEqual(old);

  for (let i = 0; i < 2; i += 1) {
    await run(APPLY);
    expect(await definition()).toEqual(fresh);
  }
  expect(await decks()).toEqual(rows);
});

it('001 is not undone while there are personal decks', async () => {
  await ctx.pool.query(`INSERT INTO deck (author_id, subject_id, name) VALUES (3, NULL, 'Propio')`);
  const [before, rows] = [await definition(), await decks()];
  await expect(run(UNDO)).rejects.toThrow('subject_id');
  expect([await definition(), await decks()]).toEqual([before, rows]);
});
