// One-time 6-digit codes sent by email (table email_code). Only an HMAC of the code is stored.
import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';

export const CODE_TTL_MINUTES = 15;
export const MAX_ATTEMPTS = 5;
export const RESEND_COOLDOWN_SECONDS = 60;

export type EmailCodeRow = {
  code_id: number;
  code_hash: string;
  attempts: number;
  expired: boolean;
};

export function createEmailCodes(secret: string) {
  const hash = (userId: number, code: string) =>
    createHmac('sha256', secret).update(`${userId}:${code}`).digest('hex');

  return {
    generate: () => String(randomInt(0, 1_000_000)).padStart(6, '0'),

    matches(row: EmailCodeRow, userId: number, code: string): boolean {
      const expected = Buffer.from(row.code_hash, 'hex');
      const actual = Buffer.from(hash(userId, code), 'hex');
      return expected.length === actual.length && timingSafeEqual(expected, actual);
    },

    /** Voids the user's unused verify_email codes and stores a new one that expires in 15 minutes. */
    async replaceVerifyCode(db: Pool | PoolClient, userId: number, code: string): Promise<void> {
      await db.query(`DELETE FROM email_code WHERE user_id = $1 AND purpose = 'verify_email' AND used_at IS NULL`, [
        userId,
      ]);
      await db.query(
        `INSERT INTO email_code (user_id, purpose, code_hash, created_at, expires_at)
         VALUES ($1, 'verify_email', $2, LOCALTIMESTAMP, LOCALTIMESTAMP + make_interval(mins => $3))`,
        [userId, hash(userId, code), CODE_TTL_MINUTES],
      );
    },

    /** Latest unused verify_email code, locked so parallel guesses are counted one by one. */
    async latestVerifyCodeForUpdate(client: PoolClient, userId: number): Promise<EmailCodeRow | null> {
      const { rows } = await client.query<EmailCodeRow>(
        `SELECT code_id, code_hash, attempts, expires_at <= LOCALTIMESTAMP AS expired
         FROM email_code
         WHERE user_id = $1 AND purpose = 'verify_email' AND used_at IS NULL
         ORDER BY created_at DESC, code_id DESC LIMIT 1
         FOR UPDATE`,
        [userId],
      );
      return rows[0] ?? null;
    },

    async countFailure(client: PoolClient, codeId: number): Promise<number> {
      const { rows } = await client.query<{ attempts: number }>(
        'UPDATE email_code SET attempts = attempts + 1 WHERE code_id = $1 RETURNING attempts',
        [codeId],
      );
      return rows[0].attempts;
    },

    async markUsed(client: PoolClient, codeId: number): Promise<void> {
      await client.query('UPDATE email_code SET used_at = LOCALTIMESTAMP WHERE code_id = $1', [codeId]);
    },

    /** Seconds the user still has to wait before another verify_email code (0 = may resend now). */
    async resendWaitSeconds(db: Pool | PoolClient, userId: number): Promise<number> {
      const { rows } = await db.query<{ wait: number | null }>(
        `SELECT CEIL($2 - EXTRACT(EPOCH FROM (LOCALTIMESTAMP - MAX(created_at))))::int AS wait
         FROM email_code WHERE user_id = $1 AND purpose = 'verify_email'`,
        [userId, RESEND_COOLDOWN_SECONDS],
      );
      return Math.max(0, rows[0]?.wait ?? 0);
    },
  };
}

export type EmailCodes = ReturnType<typeof createEmailCodes>;
