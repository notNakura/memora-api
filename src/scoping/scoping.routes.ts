import { Router } from 'express';
import type { Pool } from 'pg';
import { requireAuth } from '../auth/auth.routes.js';
import type { AuthService } from '../auth/auth.service.js';
import { createScoping } from './scoping.js';

/** Scoped routes (RNF-13). GET /institutions/:id/context is the first one and proves the guards. */
export function scopedRouter({ auth, pool }: { auth: AuthService; pool: Pool }): Router {
  const router = Router();
  const scoping = createScoping(pool);

  router.get(
    '/institutions/:id/context',
    requireAuth(auth),
    scoping.requireInstitution({ param: 'id' }),
    (req, res) => {
      const { institutionId, name, type, status, roles, areas } = req.scope!;
      res.json({ context: { institutionId, name, type, status, roles, areas } });
    },
  );

  return router;
}
