// Screen 29 (CU-26, RF-43). The active institution travels in the path.
import { type Request, Router } from 'express';
import type { Pool } from 'pg';
import { requireAuth } from '../auth/auth.routes.js';
import type { AuthService } from '../auth/auth.service.js';
import { createScoping } from '../scoping/index.js';
import { createReportsService } from './reports.service.js';

const REPORTS_PATH = '/institutions/:institutionId/reports';
const actorOf = (req: Request) => ({ userId: req.userId!, scope: req.scope! });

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

  return router;
}
