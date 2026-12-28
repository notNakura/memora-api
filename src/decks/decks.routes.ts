// Deck editor routes (screen 19, CU-05, CU-06). The active institution travels in the path.
import { type Request, Router } from 'express';
import type { Pool } from 'pg';
import { requireAuth } from '../auth/auth.routes.js';
import type { AuthService } from '../auth/auth.service.js';
import { createScoping } from '../scoping/index.js';
import { createDecksService } from './decks.service.js';
import { createDeckSchema, parseDeck } from './validation.js';

export const DECKS_PATH = '/institutions/:institutionId/decks';

const actorOf = (req: Request) => ({ userId: req.userId!, scope: req.scope! });

/** Mount with app.use(decksRouter({ auth, pool })). */
export function decksRouter({ auth, pool }: { auth: AuthService; pool: Pool }): Router {
  const router = Router();
  const scoping = createScoping(pool);
  const decks = createDecksService(pool);
  router.use(
    DECKS_PATH,
    requireAuth(auth),
    scoping.requireInstitution({ param: 'institutionId' }),
    scoping.requireRole('student', 'teacher'),
  );

  router.post(DECKS_PATH, async (req, res) => {
    res.status(201).json({ deck: await decks.create(actorOf(req), parseDeck(createDeckSchema, req.body)) });
  });

  return router;
}
