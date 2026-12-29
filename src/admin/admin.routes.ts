// Institution administration API: screens 34, 36 and 37.
// Every route reads the institution from the path, requires an active admin membership in it (access guards,
// RNF-12, RNF-13) and writes audit_log in the same transaction as the change. A suspended
// institution is read-only (requireInstitution answers 403 INSTITUTION_SUSPENDED to writes).
import { Router, type Request } from 'express';
import type { Pool } from 'pg';
import { z } from 'zod';
import { requireAuth } from '../auth/auth.routes.js';
import type { AuthService } from '../auth/auth.service.js';
import type { PasswordResetService } from '../auth/password-reset.js';
import { parseBody } from '../auth/validation.js';
import { csvText, readCsvBody as readCsv } from '../http/csv-body.js';
import type { AuthLimiters } from '../http/rate-limit.js';
import { createScoping } from '../scoping/index.js';
import { localDay } from '../sync/local-day.js';
import { createAreasService } from './areas.service.js';
import { createMembersService } from './members.service.js';
import { createModerationService } from './moderation.service.js';
import { createRosterService } from './roster.service.js';
import { areaNotFound, memberNotFound, parseRouteId } from './shared.js';
import { studentStats } from './student-stats.js';

const BASE = '/admin/institutions/:institutionId';

const areaName = z
  .string({ error: 'Escribe el nombre del área.' })
  .transform((v) => v.trim().replace(/\s+/g, ' '))
  .pipe(z.string().min(1, 'Escribe el nombre del área.').max(100, 'El nombre no puede tener más de 100 caracteres.'));

const areaSchema = z.object({ name: areaName });

const id = (message: string) => z.number({ error: message }).int(message).positive(message).max(2_147_483_647, message);

const adminSchema = z.object({
  userId: id('Elige a una persona.'),
  areaId: id('Elige un área.').nullish().transform((v) => v ?? null),
});

const isCalendarDate = (v: string) => {
  const parsed = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === v;
};

const joinSchema = z
  .object({
    joinMode: z.enum(['open', 'approval', 'roster'], { error: 'Elige abierto, con aprobación o solo inscritos.' }).optional(),
    codeExpiresOn: z
      .string({ error: 'La fecha debe tener el formato AAAA-MM-DD.' })
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'La fecha debe tener el formato AAAA-MM-DD.')
      .refine(isCalendarDate, 'La fecha no es válida.')
      .refine((v) => v >= localDay(new Date()), 'La fecha de vencimiento debe ser hoy o una fecha futura.')
      .nullable()
      .optional(),
  })
  .refine((v) => v.joinMode !== undefined || v.codeExpiresOn !== undefined, {
    message: 'Envía el modo de ingreso o la fecha de vencimiento.',
  });

const memberRole = z.enum(['student', 'teacher', 'area_admin', 'institution_admin'], { error: 'Elige un rol válido.' });
const memberStatus = z.enum(['invited', 'pending', 'active', 'rejected', 'removed'], { error: 'Elige un estado válido.' });

const membersQuery = z.object({
  q: z.string().max(120, 'La búsqueda es demasiado larga.').optional(),
  role: memberRole.optional(),
  status: memberStatus.optional(),
});

const decideSchema = z.object({
  membershipIds: z
    .array(id('Elige solicitudes válidas.'), { error: 'Elige al menos una solicitud.' })
    .min(1, 'Elige al menos una solicitud.')
    .max(500, 'Revisa como máximo 500 solicitudes a la vez.'),
  decision: z.enum(['approve', 'reject'], { error: 'Elige aprobar o rechazar.' }),
});

const roleSchema = z.object({ role: z.enum(['student', 'teacher'], { error: 'Elige estudiante o profesor.' }) });

const emailSchema = z.object({
  email: z
    .string({ error: 'Escribe el correo.' })
    .trim()
    .toLowerCase()
    .max(120, 'El correo es demasiado largo.')
    .pipe(z.email({ error: 'Escribe un correo válido.' })),
});

const auditQuery = z.object({
  action: z.string().max(30).optional(),
  userId: z.coerce.number().int().positive().optional(),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'La fecha debe tener el formato AAAA-MM-DD.').refine(isCalendarDate, 'La fecha no es válida.').optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'La fecha debe tener el formato AAAA-MM-DD.').refine(isCalendarDate, 'La fecha no es válida.').optional(),
  before: z.string().regex(/^[1-9]\d{0,17}$/).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

const BAD_CARD_LIMIT = 'Pide entre 1 y 100 tarjetas por página.';
const moderatedDeckQuery = z.object({
  after: z.coerce.number('La página no es válida.').int().positive().max(2_147_483_647).optional(),
  limit: z.coerce.number(BAD_CARD_LIMIT).int(BAD_CARD_LIMIT).min(1, BAD_CARD_LIMIT).max(100, BAD_CARD_LIMIT).default(50),
});

const csvBody = z.object({
  csv: z.string({ error: 'Envía el contenido del archivo CSV.' }).min(1, 'El archivo está vacío.'),
  fileName: z.string().max(120).nullish().transform((v) => v ?? null),
});

/** The CSV comes as text/csv (any size up to 1 MB) or as JSON { csv, fileName } within the JSON limit. */
const readCsvBody = (req: Request) => readCsv(csvBody, req);

const routeId = (raw: unknown, notFound: () => Error) => {
  const value = parseRouteId(raw);
  if (!value) throw notFound();
  return value;
};

/** Router of screens 34, 36 and 37; mount it in createApp. */
export function adminRouter({
  auth,
  resets,
  limits,
  pool,
}: {
  auth: AuthService;
  resets: PasswordResetService;
  limits: Pick<AuthLimiters, 'adminResetPerMember'>;
  pool: Pool;
}): Router {
  const router = Router();
  const scoping = createScoping(pool);
  const inInstitution = [requireAuth(auth), scoping.requireInstitution({ param: 'institutionId' })];
  const institutionAdmin = [...inInstitution, scoping.requireRole('institution_admin')];
  // Requests are handled by institution admins and by area admins (those naming their area).
  const requestHandlers = [...inInstitution, scoping.requireRole('institution_admin', 'area_admin')];

  const areas = createAreasService(pool);
  const members = createMembersService(pool, resets);
  const roster = createRosterService(pool);
  const moderation = createModerationService(pool);
  const actor = (req: Request) => ({ userId: req.userId!, scope: req.scope! });

  // --- Áreas y administradores (34) ---
  router.get(`${BASE}/overview`, ...institutionAdmin, async (req, res) => {
    res.json(await areas.overview(req.scope!.institutionId));
  });
  router.get(`${BASE}/admin-candidates`, ...institutionAdmin, async (req, res) => {
    res.json({ candidates: await areas.candidates(req.scope!.institutionId) });
  });
  router.post(`${BASE}/areas`, ...institutionAdmin, async (req, res) => {
    const { name } = parseBody(areaSchema, req.body);
    res.status(201).json({ area: await areas.createArea(actor(req), name) });
  });
  router.patch(`${BASE}/areas/:areaId`, ...institutionAdmin, async (req, res) => {
    const areaId = routeId(req.params.areaId, areaNotFound);
    const { name } = parseBody(areaSchema, req.body);
    res.json({ area: await areas.renameArea(actor(req), areaId, name) });
  });
  router.delete(`${BASE}/areas/:areaId`, ...institutionAdmin, async (req, res) => {
    await areas.deleteArea(actor(req), routeId(req.params.areaId, areaNotFound));
    res.status(204).end();
  });
  router.post(`${BASE}/admins`, ...institutionAdmin, async (req, res) => {
    const input = parseBody(adminSchema, req.body);
    res.status(201).json({ admin: await areas.assignAdmin(actor(req), input) });
  });
  router.delete(`${BASE}/admins/:membershipId`, ...institutionAdmin, async (req, res) => {
    await areas.removeAdmin(actor(req), routeId(req.params.membershipId, memberNotFound));
    res.status(204).end();
  });
  router.get(`${BASE}/join`, ...institutionAdmin, async (req, res) => {
    res.json({ join: await areas.joinSettings(req.scope!.institutionId) });
  });
  router.patch(`${BASE}/join`, ...institutionAdmin, async (req, res) => {
    const patch = parseBody(joinSchema, req.body);
    res.json({ join: await areas.updateJoin(actor(req), patch) });
  });
  router.post(`${BASE}/join/code`, ...institutionAdmin, async (req, res) => {
    res.json({ join: await areas.regenerateCode(actor(req)) });
  });

  // --- Usuarios (36) ---
  router.get(`${BASE}/members`, ...institutionAdmin, async (req, res) => {
    const filters = parseBody(membersQuery, req.query);
    res.json({ members: await members.list(req.scope!.institutionId, filters) });
  });
  router.get(`${BASE}/student-stats`, ...institutionAdmin, async (req, res) => {
    res.json({ stats: await studentStats(pool, req.scope!.institutionId) });
  });
  router.get(`${BASE}/requests`, ...requestHandlers, async (req, res) => {
    res.json({ requests: await members.requests(req.scope!) });
  });
  router.post(`${BASE}/requests/decide`, ...requestHandlers, async (req, res) => {
    const { membershipIds, decision } = parseBody(decideSchema, req.body);
    res.json(await members.decide(actor(req), membershipIds, decision));
  });
  router.patch(`${BASE}/members/:membershipId/role`, ...institutionAdmin, async (req, res) => {
    const { role } = parseBody(roleSchema, req.body);
    res.json({ member: await members.changeRole(actor(req), routeId(req.params.membershipId, memberNotFound), role) });
  });
  router.post(`${BASE}/members/:membershipId/remove`, ...institutionAdmin, async (req, res) => {
    res.json({ member: await members.remove(actor(req), routeId(req.params.membershipId, memberNotFound)) });
  });
  router.post(`${BASE}/members/:membershipId/reinstate`, ...institutionAdmin, async (req, res) => {
    res.json({ member: await members.reinstate(actor(req), routeId(req.params.membershipId, memberNotFound)) });
  });
  router.post(`${BASE}/members/:membershipId/password-reset`, ...institutionAdmin, async (req, res) => {
    const membershipId = routeId(req.params.membershipId, memberNotFound);
    // With the institution in the key, the sends of a member never count for an admin of another one.
    const key = `${req.scope!.institutionId}:${membershipId}`;
    limits.adminResetPerMember.check(key);
    await members.startPasswordReset(actor(req), membershipId);
    limits.adminResetPerMember.hit(key);
    // The admin never receives the code, only that it was sent.
    res.status(204).end();
  });
  router.patch(`${BASE}/users/:userId/email`, ...institutionAdmin, async (req, res) => {
    const { email } = parseBody(emailSchema, req.body);
    res.json({ user: await members.correctEmail(actor(req), routeId(req.params.userId, memberNotFound), email) });
  });
  router.post(`${BASE}/roster/preview`, ...institutionAdmin, csvText, async (req, res) => {
    const { csv } = readCsvBody(req);
    res.json({ roster: await roster.preview(actor(req), csv) });
  });
  router.post(`${BASE}/roster/import`, ...institutionAdmin, csvText, async (req, res) => {
    const { csv, fileName } = readCsvBody(req);
    const result = await roster.import(actor(req), csv, fileName);
    // The import answer keeps only the rows with errors ("Ver filas con error").
    res.json({ roster: { ...result, rows: result.rows.filter((r) => r.error !== null) } });
  });
  router.get(`${BASE}/roster/last-import`, ...institutionAdmin, async (req, res) => {
    res.json({ lastImport: await roster.lastImport(req.scope!.institutionId) });
  });

  // --- Moderación y bitácora (37) ---
  router.get(`${BASE}/moderation`, ...institutionAdmin, async (req, res) => {
    res.json(await moderation.reported(req.scope!.institutionId));
  });
  router.get(`${BASE}/moderation/decks/:deckId`, ...institutionAdmin, async (req, res) => {
    const deckId = parseRouteId(req.params.deckId);
    res.json(await moderation.readDeck(req.scope!.institutionId, deckId, parseBody(moderatedDeckQuery, req.query)));
  });
  const deckAction = (path: string, run: (a: ReturnType<typeof actor>, deckId: number) => Promise<unknown>) =>
    router.post(`${BASE}/moderation/decks/:deckId/${path}`, ...institutionAdmin, async (req, res) => {
      const deckId = parseRouteId(req.params.deckId);
      res.json({ deck: await run(actor(req), deckId) });
    });
  deckAction('hide', moderation.hideDeck);
  deckAction('restore', moderation.restoreDeck);
  deckAction('keep', moderation.keepDeck);
  const cardAction = (path: string, run: (a: ReturnType<typeof actor>, cardId: number) => Promise<unknown>) =>
    router.post(`${BASE}/moderation/cards/:cardId/${path}`, ...institutionAdmin, async (req, res) => {
      const cardId = parseRouteId(req.params.cardId);
      res.json({ card: await run(actor(req), cardId) });
    });
  cardAction('hide', moderation.hideCard);
  cardAction('restore', moderation.restoreCard);
  cardAction('keep', moderation.keepCard);
  router.get(`${BASE}/audit`, ...institutionAdmin, async (req, res) => {
    const filters = parseBody(auditQuery, req.query);
    res.json(await moderation.auditLog(req.scope!.institutionId, filters));
  });

  return router;
}
