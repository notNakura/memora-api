// One-time 6-digit codes sent by email (table email_code). Only an HMAC of the code is stored.
import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { ApiError } from '../http/errors.js';

export const CODE_TTL_MINUTES = 15;
export const MAX_ATTEMPTS = 5;
export const RESEND_COOLDOWN_SECONDS = 60;

/** A code only works for the purpose it was sent for. */
export type CodePurpose = 'verify_email' | 'reset_password';

export const resendTooSoon = (wait: number) =>
  new ApiError(429, 'RESEND_TOO_SOON', `Espera ${wait} segundos antes de pedir otro código.`, undefined, {
    retryAfter: wait,
  });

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

    /**
     * Voids the user's unused codes of that purpose and stores a new one that expires in 15 minutes.
     * `requestedBy` is the admin who started a password reset (NULL when the person asked for it).
     */
    async replaceCode(
      db: Pool | PoolClient,
      userId: number,
      purpose: CodePurpose,
      code: string,
      requestedBy: number | null = null,
    ): Promise<void> {
      await db.query('DELETE FROM email_code WHERE user_id = $1 AND purpose = $2 AND used_at IS NULL', [
        userId,
        purpose,
      ]);
      await db.query(
        `INSERT INTO email_code (user_id, purpose, code_hash, requested_by, created_at, expires_at)
         VALUES ($1, $2, $3, $4, LOCALTIMESTAMP, LOCALTIMESTAMP + make_interval(mins => $5))`,
        [userId, purpose, hash(userId, code), requestedBy, CODE_TTL_MINUTES],
      );
    },

    /** Latest unused code of that purpose, locked so parallel guesses are counted one by one. */
    async latestCodeForUpdate(client: PoolClient, userId: number, purpose: CodePurpose): Promise<EmailCodeRow | null> {
      const { rows } = await client.query<EmailCodeRow>(
        `SELECT code_id, code_hash, attempts, expires_at <= LOCALTIMESTAMP AS expired
         FROM email_code
         WHERE user_id = $1 AND purpose = $2 AND used_at IS NULL
         ORDER BY created_at DESC, code_id DESC LIMIT 1
         FOR UPDATE`,
        [userId, purpose],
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

    /** Seconds the user still has to wait before another code of that purpose (0 = may resend now). */
    async resendWaitSeconds(db: Pool | PoolClient, userId: number, purpose: CodePurpose): Promise<number> {
      const { rows } = await db.query<{ wait: number | null }>(
        `SELECT CEIL($2 - EXTRACT(EPOCH FROM (LOCALTIMESTAMP - MAX(created_at))))::int AS wait
         FROM email_code WHERE user_id = $1 AND purpose = $3`,
        [userId, RESEND_COOLDOWN_SECONDS, purpose],
      );
      return Math.max(0, rows[0]?.wait ?? 0);
    },
  };
}

export type EmailCodes = ReturnType<typeof createEmailCodes>;
