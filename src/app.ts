import cors from 'cors';
import express from 'express';
import type { Pool } from 'pg';
import { authRouter } from './auth/auth.routes.js';
import { createAuthService } from './auth/auth.service.js';
import { createEmailCodes } from './auth/email-codes.js';
import { ConsoleMailer, type Mailer, SmtpMailer } from './auth/mailer.js';
import { createPasswordResetService } from './auth/password-reset.js';
import { createTokenService } from './auth/tokens.js';
import { createUserRepository } from './auth/user.repository.js';
import type { Config } from './config.js';
import { ApiError, errorHandler } from './http/errors.js';
import { createAuthLimiters } from './http/rate-limit.js';
import { createImageLimiters, imagesRouter } from './images/images.routes.js';
import { institutionsRouter } from './institutions/institutions.routes.js';
import { createInstitutionsService } from './institutions/institutions.service.js';
import { createJoinLimiters } from './institutions/join-codes.js';
import { invitationPage } from './invitation/page.js';
import { meRouter } from './me/me.routes.js';
import { sectionsRouter } from './sections/sections.routes.js';
import { createSectionsService } from './sections/sections.service.js';
import { academicRouter } from './academic/index.js';
import { adminRouter } from './admin/index.js';
import { assessmentsRouter } from './assessments/index.js';
import { createDeckLimiters, decksRouter } from './decks/index.js';
import { teacherRouter } from './teacher/index.js';
import { reportsRouter } from './reports/index.js';
import { scopedRouter } from './scoping/index.js';
import { syncRouter } from './sync/sync.routes.js';

export type AppDeps = {
  mailer?: Mailer;
  /** Clock of the rate limiters (tests). */
  now?: () => number;
  /** 'off' disables the auth and join-code rate limits (tests that send many requests from one address). */
  rateLimits?: 'default' | 'off';
  /** Overrides config.trustProxy (tests send X-Forwarded-For). */
  trustProxy?: boolean;
};

/** `pool` must use the "memora" schema (see createPool in db.ts). */
export function createApp(config: Config, pool: Pool, deps: AppDeps = {}) {
  const tokens = createTokenService(config.jwtSecret, {
    access: config.accessTokenTtl,
    refresh: config.refreshTokenTtl,
  });
  const users = createUserRepository(pool);
  const codes = createEmailCodes(config.jwtSecret);
  const mailer = deps.mailer ?? (config.mail ? new SmtpMailer(config.mail) : new ConsoleMailer());
  const auth = createAuthService({ pool, users, codes, tokens, mailer, supportEmail: config.supportEmail });
  const resets = createPasswordResetService({ pool, users, codes, mailer });

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', deps.trustProxy ?? config.trustProxy ?? 0);
  // Native apps send no Origin header; browsers (Expo web) are limited to the configured origins.
  app.use(cors({ origin: config.corsOrigins }));
  // The answers carry ID numbers, grades and tokens: neither the phone nor a proxy keeps a copy. Without a cache the
  // ETag is only work.
  app.disable('etag');
  app.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  // These routers read their own larger bodies, once the session is checked (http/large-json.ts).
  app.use(syncRouter(auth, pool));
  const rateLimits = deps.rateLimits ?? 'default';
  app.use(decksRouter({ auth, pool, limits: createDeckLimiters(rateLimits, deps.now) }));
  app.use(imagesRouter({ auth, pool, limits: createImageLimiters(rateLimits, deps.now) }));
  app.use(express.json({ limit: '100kb' }));

  app.get('/health', (_req, res) => {
    res.json({ ok: true });
  });
  app.get('/u/:code', invitationPage);
  const authLimits = createAuthLimiters(rateLimits, deps.now);
  app.use(authRouter(auth, resets, authLimits));
  app.use(meRouter(auth));
  // One lockout shared by section and institution codes (RNF-14).
  const joinLimits = createJoinLimiters(rateLimits, deps.now);
  app.use(sectionsRouter(auth, createSectionsService(pool), joinLimits));
  app.use(institutionsRouter(auth, createInstitutionsService(pool), joinLimits));
  app.use(scopedRouter({ auth, pool }));
  app.use(academicRouter({ auth, pool }));
  app.use(adminRouter({ auth, resets, limits: authLimits, pool }));
  app.use(teacherRouter({ auth, pool, publicUrl: config.publicUrl }));
  app.use(reportsRouter({ auth, pool }));
  app.use(assessmentsRouter({ auth, pool }));

  app.use((_req, _res, next) => next(new ApiError(404, 'NOT_FOUND', 'No encontramos lo que buscas.')));
  app.use(errorHandler);
  return app;
}
