// Screen 29 (CU-26, RF-43). The active institution travels in the path.
import { type Request, Router } from 'express';
import type { Pool } from 'pg';
import { z } from 'zod';
import { requireAuth } from '../auth/auth.routes.js';
import type { AuthService } from '../auth/auth.service.js';
import { parseBody } from '../auth/validation.js';
import { NOT_STORABLE, storable } from '../decks/validation.js';
import { createScoping } from '../scoping/index.js';
import { createReportsService } from './reports.service.js';

const REPORTS_PATH = '/institutions/:institutionId/reports';
const actorOf = (req: Request) => ({ userId: req.userId!, scope: req.scope! });

const MAX_ID = 2_147_483_647;
const cardParams = z.object({ cardId: z.coerce.number('La tarjeta no es válida.').int().positive().max(MAX_ID) });
const BAD_REPORT = 'Indica el último reporte que viste.';
const dismissSchema = z.object({
  lastReportId: z.int(BAD_REPORT).positive(BAD_REPORT).max(MAX_ID, BAD_REPORT),
  response: z
    .string('La respuesta no es válida.')
    .trim()
    .max(120, 'La respuesta no puede tener más de 120 caracteres.')
    .refine(storable, NOT_STORABLE)
    .optional(),
});

/** Mount with app.use(reportsRouter({ auth, pool })). */
export function reportsRouter({ auth, pool }: { auth: AuthService; pool: Pool }): Router {
  const router = Router();
  const scoping = createScoping(pool);
  const reports = createReportsService(pool);
  router.use(
    REPORTS_PATH,
    requireAuth(auth),
    scoping.requireInstitution({ param: 'institutionId' }),
    scoping.requireRole('student', 'teacher'),
  );

  router.get(REPORTS_PATH, async (req, res) => {
    res.json(await reports.list(actorOf(req)));
  });

  router.post(`${REPORTS_PATH}/cards/:cardId/dismiss`, async (req, res) => {
    const { cardId } = parseBody(cardParams, req.params);
    await reports.dismiss(actorOf(req), cardId, parseBody(dismissSchema, req.body));
    res.status(204).end();
  });

  return router;
}
