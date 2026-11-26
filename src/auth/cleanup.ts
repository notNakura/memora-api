import type { Pool } from 'pg';

export const UNVERIFIED_RETENTION_DAYS = 7;

/**
 * Deletes step-1 accounts never verified within 7 days (CU-01 3b). Accounts preloaded from a roster
 * are kept: those with password_hash NULL, and claimed ones that still hold roster data (cédula,
 * memberships or enrollments). Returns how many accounts were deleted.
 */
export async function deleteStaleUnverifiedAccounts(pool: Pool, now: Date): Promise<number> {
  const { rowCount } = await pool.query(
    `DELETE FROM app_user u
     WHERE u.password_hash IS NOT NULL
       AND u.email_verified_at IS NULL
       AND u.national_id IS NULL
       AND u.created_at < $1::timestamptz - make_interval(days => $2)
       AND NOT EXISTS (SELECT 1 FROM membership m WHERE m.user_id = u.user_id)
       AND NOT EXISTS (SELECT 1 FROM enrollment e WHERE e.student_id = u.user_id)`,
    [now, UNVERIFIED_RETENTION_DAYS],
  );
  return rowCount ?? 0;
}
