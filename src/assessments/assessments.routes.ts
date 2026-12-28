// Assessment routes of the teacher (screens 28, 30, 31 and 32, CU-12, CU-24, CU-25). The active institution travels in the path and the
// service checks "teacher of this section".
import { type Request, Router } from 'express';
import type { Pool } from 'pg';
import { z } from 'zod';
import { requireAuth } from '../auth/auth.routes.js';
import type { AuthService } from '../auth/auth.service.js';
import { parseBody } from '../auth/validation.js';
import { createScoping } from '../scoping/index.js';
import { createAssessmentsService } from './assessments.service.js';
import { createExceptionsService } from './exceptions.service.js';
import { createGradesService } from './grades.service.js';
import { createLifecycleService } from './lifecycle.service.js';
import { createQuestionsService } from './questions.service.js';
import {
  addQuestionsSchema,
  attemptId,
  createAssessmentSchema,
  exceptionSchema,
  id,
  listQuery,
  orderSchema,
  promptSchema,
  reopenSchema,
  updateAssessmentSchema,
} from './validation.js';
import { createVoidedAttemptsService } from './voided-attempts.js';

const PATH = '/institutions/:institutionId/assessments';
const ONE = `${PATH}/:assessmentId`;

const params = z.object({ assessmentId: id('La evaluación no es válida.') });
const questionParams = params.extend({ questionId: id('La pregunta no es válida.') });
const studentParams = params.extend({ studentId: id('El estudiante no es válido.') });
const attemptParams = params.extend({ attemptId });
const actorOf = (req: Request) => ({ userId: req.userId!, institutionId: req.scope!.institutionId });
const idOf = (req: Request) => parseBody(params, req.params).assessmentId;

/** Mount with app.use(assessmentsRouter({ auth, pool })). */
export function assessmentsRouter({ auth, pool }: { auth: AuthService; pool: Pool }): Router {
  const router = Router();
  const scoping = createScoping(pool);
  const assessments = createAssessmentsService(pool);
  const lifecycle = createLifecycleService(pool);
  const questions = createQuestionsService(pool);
  const exceptions = createExceptionsService(pool);
  const grades = createGradesService(pool);
  const voidedAttempts = createVoidedAttemptsService(pool);
  router.use(
    PATH,
    requireAuth(auth),
    scoping.requireInstitution({ param: 'institutionId' }),
    scoping.requireRole('teacher'),
  );

  router.get(PATH, async (req, res) => {
    const { sectionId, archived } = parseBody(listQuery, req.query);
    res.json({ assessments: await assessments.list(actorOf(req), sectionId, archived === 'true') });
  });

  router.post(PATH, async (req, res) => {
    res.status(201).json(await assessments.create(actorOf(req), parseBody(createAssessmentSchema, req.body)));
  });

  router.get(ONE, async (req, res) => {
    res.json({ assessment: await assessments.detail(actorOf(req), idOf(req)) });
  });

  router.patch(ONE, async (req, res) => {
    const patch = parseBody(updateAssessmentSchema, req.body);
    res.json({ assessment: await assessments.update(actorOf(req), idOf(req), patch) });
  });

  router.delete(ONE, async (req, res) => {
    await assessments.remove(actorOf(req), idOf(req));
    res.status(204).end();
  });

  router.post(`${ONE}/publish`, async (req, res) => {
    res.json({ assessment: await lifecycle.publish(actorOf(req), idOf(req)) });
  });

  router.post(`${ONE}/close`, async (req, res) => {
    res.json({ assessment: await lifecycle.close(actorOf(req), idOf(req)) });
  });

  router.post(`${ONE}/reopen`, async (req, res) => {
    const { closesAt } = parseBody(reopenSchema, req.body);
    res.json({ assessment: await lifecycle.reopen(actorOf(req), idOf(req), closesAt) });
  });

  router.get(`${ONE}/exceptions`, async (req, res) => {
    res.json({ exceptions: await exceptions.list(actorOf(req), idOf(req)) });
  });

  router.put(`${ONE}/exceptions/:studentId`, async (req, res) => {
    const { assessmentId, studentId } = parseBody(studentParams, req.params);
    const input = parseBody(exceptionSchema, req.body);
    res.json({ exception: await exceptions.grant(actorOf(req), assessmentId, studentId, input) });
  });

  router.get(`${ONE}/grades`, async (req, res) => {
    res.json(await grades.grades(actorOf(req), idOf(req)));
  });

  router.get(`${ONE}/grades.csv`, async (req, res) => {
    const assessmentId = idOf(req);
    const csv = await grades.csv(actorOf(req), assessmentId);
    res.attachment(`notas-evaluacion-${assessmentId}.csv`).type('text/csv').send(csv);
  });

  /** Only one in progress. The student can then start again, while the assessment is open for them. */
  router.delete(`${ONE}/attempts/:attemptId`, async (req, res) => {
    const { assessmentId, attemptId } = parseBody(attemptParams, req.params);
    await voidedAttempts.void(actorOf(req), assessmentId, attemptId);
    res.status(204).end();
  });

  router.get(`${ONE}/available-cards`, async (req, res) => {
    res.json({ cards: await questions.available(actorOf(req), idOf(req)) });
  });

  // Every change of the questions answers with the whole assessment, already renumbered.
  router.post(`${ONE}/questions`, async (req, res) => {
    const { cardIds } = parseBody(addQuestionsSchema, req.body);
    res.status(201).json({ assessment: await questions.add(actorOf(req), idOf(req), cardIds) });
  });

  router.put(`${ONE}/questions/order`, async (req, res) => {
    const { questionIds } = parseBody(orderSchema, req.body);
    res.json({ assessment: await questions.reorder(actorOf(req), idOf(req), questionIds) });
  });

  router.patch(`${ONE}/questions/:questionId`, async (req, res) => {
    const { assessmentId, questionId } = parseBody(questionParams, req.params);
    const { prompt } = parseBody(promptSchema, req.body);
    res.json({ assessment: await questions.rewrite(actorOf(req), assessmentId, questionId, prompt) });
  });

  router.delete(`${ONE}/questions/:questionId`, async (req, res) => {
    const { assessmentId, questionId } = parseBody(questionParams, req.params);
    res.json({ assessment: await questions.remove(actorOf(req), assessmentId, questionId) });
  });

  return router;
}
