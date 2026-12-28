import { Router, type RequestHandler } from 'express';
import { ApiError } from '../http/errors.js';
import type { AuthLimiters } from '../http/rate-limit.js';
import type { AuthService } from './auth.service.js';
import type { PasswordResetService } from './password-reset.js';
import type { TokenClaims } from './tokens.js';
import {
  forgotPasswordSchema,
  loginSchema,
  parseBody,
  profileSchema,
  refreshSchema,
  registerSchema,
  resetPasswordSchema,
  verifyEmailSchema,
} from './validation.js';

declare module 'express-serve-static-core' {
  interface Request {
    userId?: number;
    /** Claims of the access token, for the routes that answer with a new session. */
    claims?: TokenClaims;
  }
}

/** Requires "Authorization: Bearer <access token>" of an active user; sets req.userId. */
export function requireAuth(auth: AuthService): RequestHandler {
  return async (req, _res, next) => {
    const header = req.get('authorization') ?? '';
    const [scheme, token] = header.split(' ');
    if (scheme !== 'Bearer' || !token) {
      throw new ApiError(401, 'UNAUTHENTICATED', 'Inicia sesión para continuar.');
    }
    req.claims = await auth.authenticate(token);
    req.userId = req.claims.userId;
    next();
  };
}

/**
 * Requires a signed-in user with a verified email and a complete profile (403 PROFILE_INCOMPLETE);
 * sets req.userId. Used by the onboarding routes (start guide, joining, registering an institution).
 */
export function requireCompleteProfile(auth: AuthService): RequestHandler[] {
  return [
    requireAuth(auth),
    async (req, _res, next) => {
      await auth.assertProfileComplete(req.userId!);
      next();
    },
  ];
}

/** Client address; behind a proxy it depends on the "trust proxy" setting. */
export const clientIp = (ip: string | undefined) => ip ?? 'unknown';

export function authRouter(auth: AuthService, resets: PasswordResetService, limits: AuthLimiters): Router {
  const router = Router();
  const signedIn = requireAuth(auth);

  router.post('/auth/register', async (req, res) => {
    const { email, password } = parseBody(registerSchema, req.body);
    const ip = clientIp(req.ip);
    limits.registerPerIp.check(ip);
    limits.registerPerEmail.check(email);
    limits.registerPerIp.hit(ip);
    limits.registerPerEmail.hit(email);
    res.status(201).json(await auth.register(email, password));
  });

  router.post('/auth/email/verify', signedIn, async (req, res) => {
    const { code } = parseBody(verifyEmailSchema, req.body);
    res.json(await auth.verifyEmail(req.claims!, code));
  });

  router.post('/auth/email/resend', signedIn, async (req, res) => {
    const key = String(req.userId);
    limits.resendPerUser.check(key);
    await auth.resendCode(req.userId!);
    limits.resendPerUser.hit(key);
    res.status(204).end();
  });

  router.post('/auth/login', async (req, res) => {
    const { email, password } = parseBody(loginSchema, req.body);
    const ip = clientIp(req.ip);
    // Only failed attempts count; a blocked email stays blocked even with the right password.
    // The attempt is reserved before the password check so parallel requests cannot pass the limit,
    // and given back when it was not a wrong password.
    limits.loginFailuresPerIp.check(ip);
    limits.loginFailuresPerEmail.check(email);
    limits.loginFailuresPerIp.hit(ip);
    limits.loginFailuresPerEmail.hit(email);
    let wrongPassword = false;
    try {
      res.json(await auth.login(email, password));
    } catch (err) {
      wrongPassword = err instanceof ApiError && err.code === 'INVALID_CREDENTIALS';
      throw err;
    } finally {
      if (!wrongPassword) {
        limits.loginFailuresPerIp.release(ip);
        limits.loginFailuresPerEmail.release(email);
      }
    }
  });

  router.post('/auth/password/forgot', async (req, res) => {
    const { email } = parseBody(forgotPasswordSchema, req.body);
    const ip = clientIp(req.ip);
    limits.forgotPerIp.check(ip);
    limits.forgotPerEmail.check(email);
    limits.forgotPerIp.hit(ip);
    limits.forgotPerEmail.hit(email);
    // Answered before looking the account up: neither the answer nor its time tells whether it exists.
    res.status(204).end();
    resets.request(email).catch((err) => console.error('Password reset request failed:', err));
  });

  router.post('/auth/password/reset', async (req, res) => {
    const { email, code, password } = parseBody(resetPasswordSchema, req.body);
    const ip = clientIp(req.ip);
    // Same scheme as the sign in: reserve the attempt first, give it back unless the code was wrong.
    limits.resetFailuresPerIp.check(ip);
    limits.resetFailuresPerEmail.check(email);
    limits.resetFailuresPerIp.hit(ip);
    limits.resetFailuresPerEmail.hit(email);
    let wrongCode = false;
    try {
      await resets.reset(email, code, password);
    } catch (err) {
      wrongCode = err instanceof ApiError && err.code === 'CODE_INVALID';
      throw err;
    } finally {
      if (!wrongCode) {
        limits.resetFailuresPerIp.release(ip);
        limits.resetFailuresPerEmail.release(email);
      }
    }
    // Whoever forgot the password probably failed to sign in several times: let the owner in now.
    limits.loginFailuresPerEmail.clear(email);
    res.status(204).end();
  });

  router.post('/auth/refresh', async (req, res) => {
    const { refreshToken } = parseBody(refreshSchema, req.body);
    res.json(await auth.refresh(refreshToken));
  });

  router.get('/me', signedIn, async (req, res) => {
    res.json({ user: await auth.me(req.userId!) });
  });

  router.put('/me/profile', signedIn, async (req, res) => {
    const profile = parseBody(profileSchema, req.body);
    res.json(await auth.updateProfile(req.claims!, profile));
  });

  return router;
}
