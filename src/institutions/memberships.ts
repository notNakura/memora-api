import type { Pool, PoolClient } from 'pg';
import type { MembershipRole } from '../auth/user.repository.js';

export type JoinOutcome = 'active' | 'pending' | 'already';
type RowStatus = 'invited' | 'pending' | 'active' | 'rejected' | 'removed';

/** Status of this person's membership with that role (no area), or null when there is none. */
export async function membershipStatus(
  client: Pool | PoolClient,
  userId: number,
  institutionId: number,
  role: MembershipRole,
): Promise<RowStatus | null> {
  const { rows } = await client.query<{ status: RowStatus }>(
    `SELECT status FROM membership WHERE user_id = $1 AND institution_id = $2 AND role = $3 AND area_id IS NULL`,
    [userId, institutionId, role],
  );
  return rows[0]?.status ?? null;
}

/**
 * Leaves exactly one membership row with that role (the UNIQUE constraint forbids a second one):
 * inserts it, or moves a rejected/removed/pending/invited row to `target`. An active row is kept, and
 * an invited row is not turned into a pending one.
 */
export async function upsertMembership(
  client: PoolClient,
  userId: number,
  institutionId: number,
  role: MembershipRole,
  target: 'active' | 'pending',
): Promise<void> {
  const current = await membershipStatus(client, userId, institutionId, role);
  if (current === null) {
    await client.query(`INSERT INTO membership (user_id, institution_id, role, status) VALUES ($1, $2, $3, $4)`, [
      userId,
      institutionId,
      role,
      target,
    ]);
    return;
  }
  if (current === 'active' || current === target || (current === 'invited' && target === 'pending')) return;
  await client.query(
    `UPDATE membership SET status = $4, approved_by = NULL
     WHERE user_id = $1 AND institution_id = $2 AND role = $3 AND area_id IS NULL`,
    [userId, institutionId, role, target],
  );
}
