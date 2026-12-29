// Deck routes (screens 17-19, CU-05, CU-06, CU-21, CU-22). The active institution travels in the path; the personal decks,
// which have none, are under /me/decks and only their author reaches them. /sync/pull brings them.
import { type Request, Router } from 'express';
import type { Pool } from 'pg';
import { z } from 'zod';
import { requireAuth, requireCompleteProfile } from '../auth/auth.routes.js';
import type { AuthService } from '../auth/auth.service.js';
import { parseBody } from '../auth/validation.js';
import { largeJson } from '../http/large-json.js';
import { countIn, createRateLimiter, noRateLimit, type RateLimit, type RateLimiter } from '../http/rate-limit.js';
import { createScoping } from '../scoping/index.js';
import { createCatalogService } from './catalog.service.js';
import { createDecksService } from './decks.service.js';
import { catalogQuery, copyDeckSchema, createDeckSchema, createPersonalDeckSchema, parseDeck, updateDeckSchema } from './validation.js';

export const DECKS_PATH = '/institutions/:institutionId/decks';
const PERSONAL_PATH = '/me/decks';

const deckParams = z.object({ deckId: z.coerce.number().int().positive().max(2_147_483_647) });
const actorOf = (req: Request) => ({ userId: req.userId!, scope: req.scope! });
const deckIdOf = (req: Request) => parseBody(deckParams, req.params).deckId;

const HOUR = 3_600_000;
/**
 * New decks and copies, also the ones refused. The application sends the drafts saved without connection one after another,
 * and keeps for later those that go over. The one of the day is for whoever creates and deletes without end.
 */
export const DECK_RATE_LIMITS = {
  decksPerUser: { limit: 60, windowMs: HOUR },
  dailyDecksPerUser: { limit: 300, windowMs: 24 * HOUR },
} satisfies Record<string, RateLimit>;
type DeckLimiters = Record<keyof typeof DECK_RATE_LIMITS, RateLimiter>;

export function createDeckLimiters(mode: 'default' | 'off', now?: () => number): DeckLimiters {
  const make = (l: RateLimit) => (mode === 'off' ? noRateLimit : createRateLimiter(l, now));
  return { decksPerUser: make(DECK_RATE_LIMITS.decksPerUser), dailyDecksPerUser: make(DECK_RATE_LIMITS.dailyDecksPerUser) };
}

type Deps = { auth: AuthService; pool: Pool; limits: DeckLimiters };

export function decksRouter({ auth, pool, limits }: Deps): Router {
  const router = Router();
  const scoping = createScoping(pool);
  const decks = createDecksService(pool);
  const catalog = createCatalogService(pool);
  const countDeck = countIn(limits.decksPerUser, limits.dailyDecksPerUser);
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
  router.post(DECKS_PATH, countDeck, async (req, res) => {
    const { created, deck } = await decks.create(actorOf(req), parseDeck(createDeckSchema, req.body));
    res.status(created ? 201 : 200).json({ deck });
  });

  router.post(`${DECKS_PATH}/:deckId/copy`, countDeck, async (req, res) => {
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

  router.post(PERSONAL_PATH, countDeck, async (req, res) => {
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
