// Offline sync endpoints (docs/07_sincronizacion.md).
import { Router } from 'express';
import type { Pool } from 'pg';
import { z } from 'zod';
import { requireCompleteProfile } from '../auth/auth.routes.js';
import type { AuthService } from '../auth/auth.service.js';
import { parseBody } from '../auth/validation.js';
import { awardBadges } from '../badges/badges.js';
import { largeJson } from '../http/large-json.js';
import { notifyClosing } from '../notices/notices.js';
import { markShown } from './failed-questions.js';
import { pullChanges } from './pull.js';
import { pushChanges } from './push.js';

const pullSchema = z.object({
  since: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d{1,6})?$/, 'El cursor de sincronización no es válido.')
    .optional(),
  /** Sent by the applications whose database admits a deck without a subject (src/sync/pull.ts). */
  personalDecks: z.enum(['true', 'false'], 'Indica si quieres recibir tus mazos propios.').optional(),
  /** Sent by the applications that show what was failed (src/sync/failed-questions.ts). */
  failedQuestions: z.enum(['true', 'false'], 'Indica si quieres recibir qué preguntas fallaste.').optional(),
});

const pushSchema = z.object({
  device: z
    .string()
    .trim()
    .min(1)
    .max(60)
    // PostgreSQL cannot store the null character.
    .refine((v) => !v.includes('\0'), 'El nombre del dispositivo no es válido.')
    .optional(),
  changes: z
    .array(
      z.object({
        id: z.number().int(),
        table: z.string().min(1).max(40),
        op: z.enum(['insert', 'update', 'delete']),
        recordId: z.string().min(1).max(80),
        payload: z.record(z.string(), z.unknown()),
      }),
      { error: 'Envía la lista de cambios.' },
    )
    .max(500, 'Envía como máximo 500 cambios por vez.'),
});

export function syncRouter(auth: AuthService, pool: Pool): Router {
  const router = Router();
  const allowed = requireCompleteProfile(auth);

  router.get('/sync/pull', ...allowed, async (req, res) => {
    const { since, personalDecks, failedQuestions } = parseBody(pullSchema, req.query);
    // Without them the download is still worth it; the next one tries again.
    await notifyClosing(pool, req.userId!).catch((err) => console.error('Closing notices failed:', err));
    // For whoever met a badge without sending anything: before badges existed, or because their decks changed.
    await awardBadges(pool, req.userId!).catch((err) => console.error('Badges failed:', err));
    // What could not be marked is not shown yet.
    if (failedQuestions === 'true') await markShown(pool, req.userId!).catch((err) => console.error('Failed questions not marked:', err));
    const asked = { personalDecks: personalDecks === 'true', failedQuestions: failedQuestions === 'true' };
    res.json(await pullChanges(pool, req.userId!, since ?? null, asked));
  });

  // Up to 500 changes per batch.
  router.post('/sync/push', ...allowed, largeJson, async (req, res) => {
    const { device, changes } = parseBody(pushSchema, req.body);
    res.json(await pushChanges(pool, req.userId!, device ?? 'Memora', changes));
  });

  return router;
}
