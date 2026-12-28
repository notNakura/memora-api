// Assessment routes of the teacher (screen 30, CU-12). The active institution travels in the path and the
// service checks "teacher of this section".
import { type Request, Router } from 'express';
import type { Pool } from 'pg';
import { z } from 'zod';
import { requireAuth } from '../auth/auth.routes.js';
import type { AuthService } from '../auth/auth.service.js';
import { parseBody } from '../auth/validation.js';
import { createScoping } from '../scoping/index.js';
import { createAssessmentsService } from './assessments.service.js';
import { createAssessmentSchema, id } from './validation.js';

const PATH = '/institutions/:institutionId/assessments';
const ONE = `${PATH}/:assessmentId`;

const params = z.object({ assessmentId: id('La evaluación no es válida.') });
const actorOf = (req: Request) => ({ userId: req.userId!, institutionId: req.scope!.institutionId });
const idOf = (req: Request) => parseBody(params, req.params).assessmentId;

/** Mount with app.use(assessmentsRouter({ auth, pool })). */
export function assessmentsRouter({ auth, pool }: { auth: AuthService; pool: Pool }): Router {
  const router = Router();
  const scoping = createScoping(pool);
  const assessments = createAssessmentsService(pool);
  router.use(
    PATH,
    requireAuth(auth),
    scoping.requireInstitution({ param: 'institutionId' }),
    scoping.requireRole('teacher'),
  );

  router.post(PATH, async (req, res) => {
    res.status(201).json(await assessments.create(actorOf(req), parseBody(createAssessmentSchema, req.body)));
  });

  router.get(ONE, async (req, res) => {
    res.json({ assessment: await assessments.detail(actorOf(req), idOf(req)) });
  });

  return router;
}
