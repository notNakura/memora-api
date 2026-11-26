// Audit log: rows are written inside the caller's transaction.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { audit } from '../src/audit/audit.js';
import { withTransaction } from '../src/db.js';
import { createTestContext, signUpComplete } from './helpers.js';

let ctx: Awaited<ReturnType<typeof createTestContext>>;
beforeAll(async () => {
  ctx = await createTestContext();
});
afterAll(async () => {
  await ctx.close();
}, 60_000);

const rowsFor = async (userId: number) =>
  (await ctx.pool.query(`SELECT * FROM audit_log WHERE user_id = $1 ORDER BY audit_id`, [userId])).rows;

describe('audit', () => {
  it('writes one row with JSON old/new values in the same transaction', async () => {
    const person = await signUpComplete(ctx);
    const id = await withTransaction(ctx.pool, (client) =>
      audit(client, {
        userId: person.id,
        institutionId: null,
        action: 'grade_changed',
        tableName: 'grade',
        recordId: 42,
        oldValue: { score: 12 },
        newValue: { score: 15, note: 'revisión' },
      }),
    );
    const rows = await rowsFor(person.id);
    expect(rows).toHaveLength(1);
    expect(String(rows[0].audit_id)).toBe(String(id));
    expect(rows[0]).toMatchObject({
      institution_id: null,
      action: 'grade_changed',
      table_name: 'grade',
      record_id: '42',
    });
    expect(JSON.parse(rows[0].old_value)).toEqual({ score: 12 });
    expect(JSON.parse(rows[0].new_value)).toEqual({ score: 15, note: 'revisión' });
    expect(rows[0].occurred_at).toBeInstanceOf(Date);
  });

  it('stores NULL when old or new value is missing', async () => {
    const person = await signUpComplete(ctx);
    await withTransaction(ctx.pool, (client) =>
      audit(client, { userId: person.id, action: 'deck_hidden', tableName: 'deck', recordId: 'abc' }),
    );
    const [row] = await rowsFor(person.id);
    expect(row.old_value).toBeNull();
    expect(row.new_value).toBeNull();
    expect(row.institution_id).toBeNull();
  });

  it('disappears when the caller transaction rolls back', async () => {
    const person = await signUpComplete(ctx);
    await expect(
      withTransaction(ctx.pool, async (client) => {
        await audit(client, {
          userId: person.id,
          action: 'assessment_reopened',
          tableName: 'assessment',
          recordId: 7,
          newValue: { open: true },
        });
        throw new Error('the change failed');
      }),
    ).rejects.toThrow('the change failed');
    expect(await rowsFor(person.id)).toHaveLength(0);
  });
});
