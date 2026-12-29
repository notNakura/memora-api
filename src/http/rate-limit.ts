import type { RequestHandler } from 'express';
import { ApiError } from './errors.js';

/**
 * Fixed-window counter kept in memory (one API process). Restarting the API clears it.
 * `check` throws 429 TOO_MANY_ATTEMPTS while a key is over its limit; `hit` counts one event.
 * Around an awaited operation use `check` + `hit` before the await (so parallel requests see the slot
 * taken) and `release` afterwards when the event must not count.
 */
export type RateLimiter = {
  check(key: string): void;
  hit(key: string): void;
  /** Gives back one event counted by `hit` in the current window. */
  release(key: string): void;
  /** Forgets every event of the key. */
  clear(key: string): void;
};

export type RateLimit = { limit: number; windowMs: number };

export function createRateLimiter({ limit, windowMs }: RateLimit, now: () => number = Date.now): RateLimiter {
  const windows = new Map<string, { count: number; resetAt: number }>();
  let nextSweep = now() + windowMs;

  const current = (key: string) => {
    const t = now();
    if (t >= nextSweep) {
      for (const [k, w] of windows) if (w.resetAt <= t) windows.delete(k);
      nextSweep = t + windowMs;
    }
    const w = windows.get(key);
    return w && w.resetAt > t ? w : undefined;
  };

  return {
    check(key) {
      const w = current(key);
      if (w && w.count >= limit) throw tooManyAttempts(Math.ceil((w.resetAt - now()) / 1000));
    },
    hit(key) {
      const w = current(key);
      if (w) w.count += 1;
      else windows.set(key, { count: 1, resetAt: now() + windowMs });
    },
    release(key) {
      const w = current(key);
      if (w && w.count > 0) w.count -= 1;
    },
    clear(key) {
      windows.delete(key);
    },
  };
}

export const noRateLimit: RateLimiter = { check() {}, hit() {}, release() {}, clear() {} };

/** Counts each request of the signed-in person, unless one of the limiters refuses it. */
export const countIn = (...limiters: RateLimiter[]): RequestHandler => (req, _res, next) => {
  const key = String(req.userId);
  for (const limiter of limiters) limiter.check(key);
  for (const limiter of limiters) limiter.hit(key);
  next();
};

function tooManyAttempts(retryAfter: number) {
  const minutes = Math.max(1, Math.ceil(retryAfter / 60));
  return new ApiError(
    429,
    'TOO_MANY_ATTEMPTS',
    `Demasiados intentos. Intenta de nuevo en ${minutes} ${minutes === 1 ? 'minuto' : 'minutos'}.`,
    undefined,
    { retryAfter },
  );
}

const MINUTE = 60_000;

/** Limits of the auth routes (working assumptions; tune them before production). */
export const AUTH_RATE_LIMITS = {
  loginFailuresPerEmail: { limit: 5, windowMs: 15 * MINUTE },
  loginFailuresPerIp: { limit: 20, windowMs: 15 * MINUTE },
  registerPerEmail: { limit: 5, windowMs: 60 * MINUTE },
  registerPerIp: { limit: 20, windowMs: 60 * MINUTE },
  resendPerUser: { limit: 5, windowMs: 60 * MINUTE },
  forgotPerEmail: { limit: 5, windowMs: 60 * MINUTE },
  forgotPerIp: { limit: 20, windowMs: 60 * MINUTE },
  resetFailuresPerEmail: { limit: 5, windowMs: 15 * MINUTE },
  resetFailuresPerIp: { limit: 20, windowMs: 15 * MINUTE },
  adminResetPerMember: { limit: 5, windowMs: 60 * MINUTE },
} satisfies Record<string, RateLimit>;

export type AuthLimiters = Record<keyof typeof AUTH_RATE_LIMITS, RateLimiter>;

export function createAuthLimiters(mode: 'default' | 'off', now?: () => number): AuthLimiters {
  const make = (l: RateLimit) => (mode === 'off' ? noRateLimit : createRateLimiter(l, now));
  return {
    loginFailuresPerEmail: make(AUTH_RATE_LIMITS.loginFailuresPerEmail),
    loginFailuresPerIp: make(AUTH_RATE_LIMITS.loginFailuresPerIp),
    registerPerEmail: make(AUTH_RATE_LIMITS.registerPerEmail),
    registerPerIp: make(AUTH_RATE_LIMITS.registerPerIp),
    resendPerUser: make(AUTH_RATE_LIMITS.resendPerUser),
    forgotPerEmail: make(AUTH_RATE_LIMITS.forgotPerEmail),
    forgotPerIp: make(AUTH_RATE_LIMITS.forgotPerIp),
    resetFailuresPerEmail: make(AUTH_RATE_LIMITS.resetFailuresPerEmail),
    resetFailuresPerIp: make(AUTH_RATE_LIMITS.resetFailuresPerIp),
    adminResetPerMember: make(AUTH_RATE_LIMITS.adminResetPerMember),
  };
}
