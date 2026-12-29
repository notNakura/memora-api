// Images of the cards (RF-05). They travel apart from the decks, whose JSON only names them. The upload belongs to the
// active institution, like the editor, or to nobody's for a personal deck (/me/images); the download does not, like /sync/pull, which brings the cards of all of them.
import express, { type RequestHandler, Router } from 'express';
import type { Pool } from 'pg';
import { z } from 'zod';
import { requireAuth, requireCompleteProfile } from '../auth/auth.routes.js';
import type { AuthService } from '../auth/auth.service.js';
import { countIn, createRateLimiter, noRateLimit, type RateLimit, type RateLimiter } from '../http/rate-limit.js';
import { createScoping } from '../scoping/index.js';
import { createImagesService, imageNotFound } from './images.service.js';

const MINUTE = 60_000;
/**
 * Enough to publish six full decks in an hour, to fill the space of a person in a day, and to download every image of a new
 * phone. The one of the day is for whoever uploads and deletes without end: the deleted ones stay until the daily cleanup.
 */
export const IMAGE_RATE_LIMITS = {
  uploadsPerUser: { limit: 300, windowMs: 60 * MINUTE },
  dailyUploadsPerUser: { limit: 600, windowMs: 24 * 60 * MINUTE },
  downloadsPerUser: { limit: 1000, windowMs: 15 * MINUTE },
} satisfies Record<string, RateLimit>;
type ImageLimiters = Record<keyof typeof IMAGE_RATE_LIMITS, RateLimiter>;

export function createImageLimiters(mode: 'default' | 'off', now?: () => number): ImageLimiters {
  const make = (l: RateLimit) => (mode === 'off' ? noRateLimit : createRateLimiter(l, now));
  return {
    uploadsPerUser: make(IMAGE_RATE_LIMITS.uploadsPerUser),
    dailyUploadsPerUser: make(IMAGE_RATE_LIMITS.dailyUploadsPerUser),
    downloadsPerUser: make(IMAGE_RATE_LIMITS.downloadsPerUser),
  };
}

type Deps = { auth: AuthService; pool: Pool; limits: ImageLimiters };

/** Mount it before the app-wide JSON parser: the body is the file itself. */
export function imagesRouter({ auth, pool, limits }: Deps): Router {
  const router = Router();
  const scoping = createScoping(pool);
  const images = createImagesService(pool);

  const upload: RequestHandler[] = [
    countIn(limits.uploadsPerUser, limits.dailyUploadsPerUser),
    // Any Content-Type: what counts is what the file is.
    express.raw({ type: () => true, limit: '1mb' }),
    async (req, res) => {
      const { created, image } = await images.upload(req.userId!, req.body);
      res.status(created ? 201 : 200).json({ image });
    },
  ];
  router.post(
    '/institutions/:institutionId/images',
    requireAuth(auth),
    scoping.requireInstitution({ param: 'institutionId' }),
    scoping.requireRole('student', 'teacher'),
    ...upload,
  );
  router.post('/me/images', ...requireCompleteProfile(auth), ...upload);

  // It keeps the app-wide no-store: a cache of the phone would give it to another account, or after losing the deck.
  router.get('/images/:imageId', ...requireCompleteProfile(auth), countIn(limits.downloadsPerUser), async (req, res) => {
    const imageId = z.uuid().safeParse(req.params.imageId);
    if (!imageId.success) throw imageNotFound();
    const { mimeType, data } = await images.download(req.userId!, imageId.data);
    res.set({ 'Content-Type': mimeType, 'X-Content-Type-Options': 'nosniff' }).send(data);
  });

  return router;
}
