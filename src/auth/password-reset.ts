// Password recovery (RF-36, RF-50, CU-01 1b): a 6-digit code by email, asked by the person or by an
// admin of the person's institution, and a new password chosen with it.
import { setTimeout as delay } from 'node:timers/promises';
import type { Pool, PoolClient } from 'pg';
import { withTransaction } from '../db.js';
import { ApiError } from '../http/errors.js';
import { type EmailCodes, MAX_ATTEMPTS, resendTooSoon } from './email-codes.js';
import { deliver, type Mailer } from './mailer.js';
import { hashPassword } from './passwords.js';
import type { UserRepository, UserRow } from './user.repository.js';

/** Every failed reset is answered this long after it started, whether or not the account exists. */
const FAILED_RESET_MS = 300;

// One answer for every failure (no account, no code, wrong, expired or voided code): telling them
// apart, or saying how many attempts are left, would reveal which emails have an account.
const codeInvalid = () =>
  new ApiError(400, 'CODE_INVALID', 'El código no es correcto o ya venció. Revísalo o pide uno nuevo.', {
    code: 'El código no es correcto o ya venció.',
  });
const accountNotActivated = () =>
  new ApiError(
    409,
    'ACCOUNT_NOT_ACTIVATED',
    'Esta persona aún no activa su cuenta. Debe crearla en Memora con este mismo correo.',
  );
const memberDisabled = () =>
  new ApiError(409, 'ACCOUNT_DISABLED', 'La cuenta de esta persona está desactivada. Escribe al equipo de Memora.');

/**
 * Preloaded and unverified accounts are claimed only through step 1 and the verification code
 * (CU-01 3a); an account blocked by the Memora team cannot be recovered either.
 */
const canReset = (u: UserRow) => u.password_hash !== null && u.email_verified_at !== null && u.is_active;

type Deps = { pool: Pool; users: UserRepository; codes: EmailCodes; mailer: Mailer };

export function createPasswordResetService({ pool, users, codes, mailer }: Deps) {
  const send = (userId: number, email: string, code: string) =>
    deliver('password reset code', userId, () => mailer.sendPasswordResetCode(email, code));

  /** The user row is always locked before its codes, so requests and resets cannot deadlock. */
  const lockByEmail = async (client: PoolClient, email: string) => {
    const user = await users.findByEmail(email, client);
    if (!user || !canReset(user)) return null;
    await users.lock(client, user.user_id);
    return user;
  };

  return {
    /** Sends a code when the account can be recovered, at most once every 60 s; otherwise does nothing. */
    async request(email: string): Promise<void> {
      const code = codes.generate();
      const userId = await withTransaction(pool, async (client) => {
        const user = await lockByEmail(client, email);
        if (!user) return null;
        if ((await codes.resendWaitSeconds(client, user.user_id, 'reset_password')) > 0) return null;
        await codes.replaceCode(client, user.user_id, 'reset_password', code);
        return user.user_id;
      });
      if (userId !== null) await send(userId, email, code);
    },

    /** Replaces the password with a valid code; every earlier session stops working. */
    async reset(email: string, code: string, password: string): Promise<void> {
      const failAt = Date.now() + FAILED_RESET_MS;
      // Failed attempts are committed before answering.
      const done = await withTransaction(pool, async (client) => {
        const user = await lockByEmail(client, email);
        if (!user) return false;
        const row = await codes.latestCodeForUpdate(client, user.user_id, 'reset_password');
        if (!row || row.expired || row.attempts >= MAX_ATTEMPTS) return false;
        if (!codes.matches(row, user.user_id, code)) {
          await codes.countFailure(client, row.code_id);
          return false;
        }
        await codes.markUsed(client, row.code_id);
        await users.setPassword(client, user.user_id, await hashPassword(password));
        return true;
      });
      if (done) return;
      await delay(Math.max(0, failAt - Date.now()));
      throw codeInvalid();
    },

    /**
     * Stores a code asked by an institution admin, inside the caller's transaction. Send it with
     * `send` after the commit; it must never reach the admin.
     */
    async issueForMember(client: PoolClient, userId: number, requestedBy: number) {
      await users.lockForCode(client, userId);
      const user = await users.findById(userId, client);
      if (!user || user.password_hash === null || user.email_verified_at === null) throw accountNotActivated();
      if (!user.is_active) throw memberDisabled();
      const wait = await codes.resendWaitSeconds(client, userId, 'reset_password');
      if (wait > 0) throw resendTooSoon(wait);
      const code = codes.generate();
      await codes.replaceCode(client, userId, 'reset_password', code, requestedBy);
      return { userId, email: user.email, code };
    },

    /** Never rejects; the caller answers without waiting for it. */
    send,
  };
}

export type PasswordResetService = ReturnType<typeof createPasswordResetService>;
