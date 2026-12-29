// Deck routes (screens 17-19, CU-05, CU-06, CU-21, CU-22). The active institution travels in the path; the personal decks,
// which have none, are under /me/decks and only their author reaches them. /sync/pull brings them.
import { type Request, Router } from 'express';
import type { Pool } from 'pg';
import { z } from 'zod';
import { requireAuth, requireCompleteProfile } from '../auth/auth.routes.js';
import type { AuthService } from '../auth/auth.service.js';
import { parseBody } from '../auth/validation.js';
import { largeJson } from '../http/large-json.js';
import { createScoping } from '../scoping/index.js';
import { createCatalogService } from './catalog.service.js';
import { createDecksService } from './decks.service.js';
import { catalogQuery, copyDeckSchema, createDeckSchema, createPersonalDeckSchema, parseDeck, updateDeckSchema } from './validation.js';

export const DECKS_PATH = '/institutions/:institutionId/decks';
const PERSONAL_PATH = '/me/decks';

const deckParams = z.object({ deckId: z.coerce.number().int().positive().max(2_147_483_647) });
const actorOf = (req: Request) => ({ userId: req.userId!, scope: req.scope! });
const deckIdOf = (req: Request) => parseBody(deckParams, req.params).deckId;

/** Mount with app.use(decksRouter({ auth, pool })). */
export function decksRouter({ auth, pool }: { auth: AuthService; pool: Pool }): Router {
  const router = Router();
  const scoping = createScoping(pool);
  const decks = createDecksService(pool);
  const catalog = createCatalogService(pool);
  router.use(
    DECKS_PATH,
    requireAuth(auth),
    scoping.requireInstitution({ param: 'institutionId' }),
    scoping.requireRole('student', 'teacher'),
    largeJson, // a deck travels with all its cards
  );

  router.get(DECKS_PATH, async (req, res) => {
    res.json(await catalog.list(actorOf(req), parseBody(catalogQuery, req.query)));
  });

  router.get(`${DECKS_PATH}/:deckId`, async (req, res) => {
    res.json({ deck: await catalog.detail(actorOf(req), deckIdOf(req)) });
  });

  // 201 when the deck is created now, 200 when a retry gets the one its clientId already created.
  router.post(DECKS_PATH, async (req, res) => {
    const { created, deck } = await decks.create(actorOf(req), parseDeck(createDeckSchema, req.body));
    res.status(created ? 201 : 200).json({ deck });
  });

  router.post(`${DECKS_PATH}/:deckId/copy`, async (req, res) => {
    const { clientId } = parseBody(copyDeckSchema, req.body);
    const { created, deck } = await decks.copy(actorOf(req), deckIdOf(req), clientId);
    res.status(created ? 201 : 200).json({ deck });
  });

  router.patch(`${DECKS_PATH}/:deckId`, async (req, res) => {
    res.json({ deck: await decks.update(actorOf(req), deckIdOf(req), parseDeck(updateDeckSchema, req.body)) });
  });

  router.delete(`${DECKS_PATH}/:deckId`, async (req, res) => {
    await decks.remove(actorOf(req), deckIdOf(req));
    res.status(204).end();
  });

  router.use(PERSONAL_PATH, ...requireCompleteProfile(auth), largeJson);
  const personal = (req: Request) => ({ userId: req.userId!, scope: null });

  router.post(PERSONAL_PATH, async (req, res) => {
    const { created, deck } = await decks.createPersonal(req.userId!, parseDeck(createPersonalDeckSchema, req.body));
    res.status(created ? 201 : 200).json({ deck });
  });

  router.patch(`${PERSONAL_PATH}/:deckId`, async (req, res) => {
    res.json({ deck: await decks.update(personal(req), deckIdOf(req), parseDeck(updateDeckSchema, req.body)) });
  });

  router.delete(`${PERSONAL_PATH}/:deckId`, async (req, res) => {
    await decks.remove(personal(req), deckIdOf(req));
    res.status(204).end();
  });

  return router;
}
