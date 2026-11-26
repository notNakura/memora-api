// Shared pieces of joining with a code: format, errors, lockout (RNF-14) and join-request notices (CU-35 step 6).
import { randomInt } from 'node:crypto';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { ApiError } from '../http/errors.js';
import { createRateLimiter, noRateLimit, type RateLimit, type RateLimiter } from '../http/rate-limit.js';

/** RNF-14: only the digits 2 to 9 and the letters without I or O. */
export const CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const SECTION_CODE = /^[2-9A-HJ-NP-Z]{6}$/;
const INSTITUTION_CODE = /^[2-9A-HJ-NP-Z]{8}$/;

/** Codes are typed in any case and with spaces: "sk3 a26" -> "SK3A26". */
export const normalizeCode = (raw: string) => raw.toUpperCase().replace(/\s+/g, '');

const codeSchema = (pattern: RegExp, length: number) =>
  z
    .string({ error: `Escribe el código de ${length} caracteres.` })
    .transform(normalizeCode)
    .pipe(z.string().regex(pattern, `Escribe el código de ${length} caracteres (sin 0, 1, I ni O).`));

export const sectionCodeSchema = codeSchema(SECTION_CODE, 6);
export const institutionCodeSchema = codeSchema(INSTITUTION_CODE, 8);

/** A new random institution code (crypto randomness). */
export const generateInstitutionCode = () =>
  Array.from({ length: 8 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('');

export const joinCodeNotFound = () =>
  new ApiError(404, 'JOIN_CODE_NOT_FOUND', 'No encontramos ese código. Revísalo e intenta de nuevo.');
export const joinCodeExpired = () =>
  new ApiError(410, 'JOIN_CODE_EXPIRED', 'Ese código ya venció. Pide uno nuevo a tu institución.');
export const institutionSuspended = () =>
  new ApiError(403, 'INSTITUTION_SUSPENDED', 'Esta institución no está disponible por ahora.');
export const sectionFull = () => new ApiError(409, 'SECTION_FULL', 'Esta sección ya no tiene cupo.');

/** Errors that count as a failed code attempt for the lockout. */
const FAILED_CODE_ERRORS = new Set(['JOIN_CODE_NOT_FOUND', 'JOIN_CODE_EXPIRED', 'INSTITUTION_SUSPENDED']);

/** The code checks shared by sections and institutions, in the order the app explains them. */
export function assertCodeUsable<T extends { institution_status: string; code_expired: boolean }>(
  found: T | null,
): asserts found is T {
  if (!found) throw joinCodeNotFound();
  if (found.institution_status === 'suspended') throw institutionSuspended();
  if (found.code_expired) throw joinCodeExpired();
}

const MINUTE = 60_000;

/** RNF-14: five failed codes lock out the user and the address (for 15 minutes). */
export const JOIN_RATE_LIMITS = {
  failuresPerUser: { limit: 5, windowMs: 15 * MINUTE },
  failuresPerIp: { limit: 5, windowMs: 15 * MINUTE },
} satisfies Record<string, RateLimit>;

export type JoinLimiters = Record<keyof typeof JOIN_RATE_LIMITS, RateLimiter>;

export function createJoinLimiters(mode: 'default' | 'off', now?: () => number): JoinLimiters {
  const make = (l: RateLimit) => (mode === 'off' ? noRateLimit : createRateLimiter(l, now));
  return {
    failuresPerUser: make(JOIN_RATE_LIMITS.failuresPerUser),
    failuresPerIp: make(JOIN_RATE_LIMITS.failuresPerIp),
  };
}

/**
 * Runs a code lookup or join under the lockout: a locked user or address gets 429 before anything
 * is read, and each unknown, expired or suspended code counts one failure for both.
 */
export async function withCodeLockout<T>(
  limits: JoinLimiters,
  userId: number,
  ip: string,
  work: () => Promise<T>,
): Promise<T> {
  const userKey = String(userId);
  limits.failuresPerIp.check(ip);
  limits.failuresPerUser.check(userKey);
  // Reserve the failure before the await so parallel guesses cannot pass the limit (rate-limit.ts),
  // and give it back when the outcome was not a failed code.
  limits.failuresPerIp.hit(ip);
  limits.failuresPerUser.hit(userKey);
  let failedCode = false;
  try {
    return await work();
  } catch (err) {
    failedCode = err instanceof ApiError && FAILED_CODE_ERRORS.has(err.code);
    throw err;
  } finally {
    if (!failedCode) {
      limits.failuresPerIp.release(ip);
      limits.failuresPerUser.release(userKey);
    }
  }
}

/** Display name of the person asking to join (shown only to the people who review the request). */
export async function displayName(client: PoolClient, userId: number): Promise<string> {
  const { rows } = await client.query<{ name: string }>(
    `SELECT concat_ws(' ', first_names, last_names) AS name FROM app_user WHERE user_id = $1`,
    [userId],
  );
  return rows[0]?.name ?? '';
}

/** Active institution admins (not area admins). */
export async function institutionAdminIds(client: PoolClient, institutionId: number): Promise<number[]> {
  const { rows } = await client.query<{ user_id: number }>(
    `SELECT user_id FROM membership
     WHERE institution_id = $1 AND role = 'institution_admin' AND status = 'active'
     ORDER BY user_id`,
    [institutionId],
  );
  return rows.map((r) => r.user_id);
}

const fit = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

/** Inserts one join_request notice per recipient (no duplicates, never to the requester). */
export async function notifyJoinRequest(
  client: PoolClient,
  requesterId: number,
  recipients: { userId: number; link: string }[],
  body: string,
): Promise<void> {
  const seen = new Set<number>([requesterId]);
  for (const { userId, link } of recipients) {
    if (seen.has(userId)) continue;
    seen.add(userId);
    await client.query(
      `INSERT INTO notification (user_id, type, title, body, link) VALUES ($1, 'join_request', $2, $3, $4)`,
      [userId, 'Nueva solicitud de ingreso', fit(body, 200), link],
    );
  }
}
