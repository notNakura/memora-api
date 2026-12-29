// Teacher routes (screens 24-28). The active institution travels in the path, so every
// route runs requireInstitution + requireRole('teacher') and the service checks "teacher of this section".
import { type Request, Router } from 'express';
import type { Pool } from 'pg';
import { z } from 'zod';
import { requireAuth } from '../auth/auth.routes.js';
import type { AuthService } from '../auth/auth.service.js';
import { parseBody } from '../auth/validation.js';
import { csvText, readCsvBody } from '../http/csv-body.js';
import { ApiError } from '../http/errors.js';
import { createScoping } from '../scoping/index.js';
import { localDay } from '../sync/local-day.js';
import { createTeacherDecksService } from './decks.service.js';
import { createTeacherService, type TeacherService } from './teacher.service.js';

const MAX_ID = 2_147_483_647;
const id = (message: string) =>
  z.coerce.number({ error: message }).int(message).positive(message).max(MAX_ID, message);

const sectionParams = z.object({ sectionId: id('La sección no es válida.') });
const studentParams = sectionParams.extend({ studentId: id('El estudiante no es válido.') });
const deckParams = sectionParams.extend({ deckId: id('El mazo no es válido.') });

const cardsParams = deckParams.pick({ deckId: true });
const BAD_LIMIT = 'Pide entre 1 y 100 tarjetas por página.';
const cardsQuery = z.object({
  after: id('La página no es válida.').optional(),
  limit: z.coerce.number(BAD_LIMIT).int(BAD_LIMIT).min(1, BAD_LIMIT).max(100, BAD_LIMIT).default(50),
});

const isCalendarDate = (v: string) => {
  const parsed = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === v;
};

/** 'YYYY-MM-DD', today or later. */
const upcomingDate = (inThePast: string) =>
  z
    .string({ error: 'La fecha debe tener el formato AAAA-MM-DD.' })
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'La fecha debe tener el formato AAAA-MM-DD.')
    .refine(isCalendarDate, 'La fecha no es válida.')
    .refine((v) => v >= localDay(new Date()), inThePast);

const joinSettingsBody = z.object({
  joinMode: z.enum(['open', 'approval', 'roster'], { error: 'Elige un modo de ingreso válido.' }).optional(),
  capacity: z
    .number({ error: 'El cupo debe ser un número entero entre 1 y 9999.' })
    .int('El cupo debe ser un número entero entre 1 y 9999.')
    .min(1, 'El cupo debe ser un número entero entre 1 y 9999.')
    .max(9999, 'El cupo debe ser un número entero entre 1 y 9999.')
    .nullable()
    .optional(),
  codeExpiresOn: upcomingDate('La fecha de vencimiento no puede estar en el pasado.').nullable().optional(),
});

const decisionBody = z.object({
  decision: z.enum(['approve', 'reject'], { error: 'Elige aprobar o rechazar.' }),
  studentIds: z
    .array(id('La solicitud no es válida.'), { error: 'Elige al menos una solicitud.' })
    .min(1, 'Elige al menos una solicitud.')
    .max(500, 'Puedes decidir hasta 500 solicitudes a la vez.'),
});

const endorsementBody = z
  .object({
    decision: z.enum(['approve', 'reject'], { error: 'Elige avalar o rechazar.' }),
    comment: z
      .string({ error: 'El comentario no es válido.' })
      .trim()
      .max(300, 'El comentario no puede tener más de 300 caracteres.')
      .refine((v) => !v.includes('\0'), 'Hay un carácter que no se puede guardar: escribe el texto de nuevo.')
      .transform((v) => v || null)
      .nullish()
      .transform((v) => v ?? null),
  })
  .refine((v) => v.decision === 'approve' || v.comment, {
    path: ['comment'],
    message: 'Escribe un comentario para que el autor sepa qué corregir.',
  });

const assignmentBody = z.object({
  examDate: upcomingDate('La fecha del examen no puede estar en el pasado.').nullish(),
});

const unlockBody = z.object({
  unitId: id('Elige una unidad.'),
  reason: z
    .string({ error: 'Escribe la justificación.' })
    .trim()
    .min(1, 'Escribe la justificación.')
    .max(200, 'La justificación no puede tener más de 200 caracteres.'),
});

const csvBody = z.object({
  csv: z.string({ error: 'Elige un archivo CSV.' }).min(1, 'Elige un archivo CSV.'),
  fileName: z.string().max(120).nullish(),
});

const actorOf = (req: Request) => ({ userId: req.userId!, institutionId: req.scope!.institutionId });

/** Mount with app.use(teacherRouter({ auth, pool, publicUrl })). */
export function teacherRouter({
  auth,
  pool,
  publicUrl,
  service = createTeacherService(pool, publicUrl),
}: {
  auth: AuthService;
  pool: Pool;
  /** See Config. */
  publicUrl: string;
  service?: TeacherService;
}): Router {
  const router = Router();
  const scoping = createScoping(pool);
  const decks = createTeacherDecksService(pool);
  router.use(
    '/institutions/:institutionId/teacher',
    requireAuth(auth),
    scoping.requireInstitution({ param: 'institutionId' }),
    scoping.requireRole('teacher'),
  );
  const at = (path: string) => `/institutions/:institutionId/teacher${path}`;

  router.get(at('/sections'), async (req, res) => {
    res.json({ sections: await service.sections(actorOf(req)) });
  });

  router.get(at('/sections/:sectionId'), async (req, res) => {
    const { sectionId } = parseBody(sectionParams, req.params);
    res.json(await service.section(actorOf(req), sectionId));
  });

  router.patch(at('/sections/:sectionId/join-settings'), async (req, res) => {
    const { sectionId } = parseBody(sectionParams, req.params);
    const patch = parseBody(joinSettingsBody, req.body);
    if (patch.joinMode === undefined && patch.capacity === undefined && patch.codeExpiresOn === undefined) {
      throw new ApiError(400, 'VALIDATION', 'Revisa los datos marcados.', { _: 'No hay cambios que guardar.' });
    }
    res.json({ section: await service.updateJoinSettings(actorOf(req), sectionId, patch) });
  });

  router.post(at('/sections/:sectionId/join-code'), async (req, res) => {
    const { sectionId } = parseBody(sectionParams, req.params);
    res.json({ section: await service.regenerateCode(actorOf(req), sectionId) });
  });

  router.get(at('/sections/:sectionId/requests'), async (req, res) => {
    const { sectionId } = parseBody(sectionParams, req.params);
    res.json(await service.requests(actorOf(req), sectionId));
  });

  router.post(at('/sections/:sectionId/requests/decision'), async (req, res) => {
    const { sectionId } = parseBody(sectionParams, req.params);
    const { decision, studentIds } = parseBody(decisionBody, req.body);
    res.json(await service.decide(actorOf(req), sectionId, decision, studentIds));
  });

  router.get(at('/sections/:sectionId/students/:studentId'), async (req, res) => {
    const { sectionId, studentId } = parseBody(studentParams, req.params);
    res.json(await service.student(actorOf(req), sectionId, studentId, req.scope!.status === 'suspended'));
  });

  router.delete(at('/sections/:sectionId/students/:studentId'), async (req, res) => {
    const { sectionId, studentId } = parseBody(studentParams, req.params);
    await service.removeStudent(actorOf(req), sectionId, studentId);
    res.status(204).end();
  });

  router.post(at('/sections/:sectionId/students/:studentId/unlocks'), async (req, res) => {
    const { sectionId, studentId } = parseBody(studentParams, req.params);
    const { unitId, reason } = parseBody(unlockBody, req.body);
    res.json({ unlock: await service.unlockUnit(actorOf(req), sectionId, studentId, unitId, reason) });
  });

  // What the teacher reads before endorsing or assigning a deck: all its cards, by pages.
  router.get(at('/decks/:deckId/cards'), async (req, res) => {
    const { deckId } = parseBody(cardsParams, req.params);
    res.json(await decks.cards(actorOf(req), deckId, parseBody(cardsQuery, req.query)));
  });

  router.get(at('/sections/:sectionId/endorsements'), async (req, res) => {
    const { sectionId } = parseBody(sectionParams, req.params);
    res.json({ endorsements: await decks.pendingEndorsements(actorOf(req), sectionId) });
  });

  router.post(at('/sections/:sectionId/endorsements/:deckId/decision'), async (req, res) => {
    const { sectionId, deckId } = parseBody(deckParams, req.params);
    const { decision, comment } = parseBody(endorsementBody, req.body);
    const status = decision === 'approve' ? 'approved' : 'rejected';
    res.json({ endorsement: await decks.decideEndorsement(actorOf(req), sectionId, deckId, status, comment) });
  });

  // 201 when the deck is assigned now, 200 when it already was (new exam date, or a retry).
  router.put(at('/sections/:sectionId/assignments/:deckId'), async (req, res) => {
    const { sectionId, deckId } = parseBody(deckParams, req.params);
    const { examDate } = parseBody(assignmentBody, req.body);
    const { created, ...result } = await decks.assign(actorOf(req), sectionId, deckId, examDate);
    res.status(created ? 201 : 200).json(result);
  });

  router.delete(at('/sections/:sectionId/assignments/:deckId'), async (req, res) => {
    const { sectionId, deckId } = parseBody(deckParams, req.params);
    await decks.unassign(actorOf(req), sectionId, deckId);
    res.status(204).end();
  });

  router.post(at('/sections/:sectionId/roster/preview'), csvText, async (req, res) => {
    const { sectionId } = parseBody(sectionParams, req.params);
    const { csv } = readCsvBody(csvBody, req);
    res.json(await service.previewRoster(actorOf(req), sectionId, csv));
  });

  router.post(at('/sections/:sectionId/roster'), csvText, async (req, res) => {
    const { sectionId } = parseBody(sectionParams, req.params);
    const { csv } = readCsvBody(csvBody, req);
    res.json(await service.importRoster(actorOf(req), sectionId, csv));
  });

  return router;
}
