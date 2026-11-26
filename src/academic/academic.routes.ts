// Gestión académica (35) routes, all under /institutions/:institutionId/academic (the institution comes
// from the path, so the app's shared request helper needs no extra header). Guards: a session, an
// active membership, the institution_admin or area_admin role, and requireAreaScope for anything that
// belongs to an area. Terms are for the institution admin only (RF-03).
import { Router, type Request, type RequestHandler } from 'express';
import type { Pool } from 'pg';
import { requireAuth } from '../auth/auth.routes.js';
import type { AuthService } from '../auth/auth.service.js';
import { parseBody } from '../auth/validation.js';
import { createScoping } from '../scoping/index.js';
import { createAcademicService, notFound, type Actor } from './academic.service.js';
import {
  createSectionSchema,
  createSubjectSchema,
  createTermSchema,
  createUnitSchema,
  updateSectionSchema,
  updateSubjectSchema,
  updateTermSchema,
  updateUnitSchema,
} from './validation.js';

const BASE = '/institutions/:institutionId/academic';

const parseId = (raw: unknown): number | null => {
  if (typeof raw !== 'string' || !/^[1-9]\d{0,9}$/.test(raw)) return null;
  const id = Number(raw);
  return id <= 2_147_483_647 ? id : null;
};

/** Path id or 404. */
const idParam = (req: Request, name: string) => {
  const id = parseId(req.params[name]);
  if (id === null) throw notFound();
  return id;
};

const actorOf = (req: Request): Actor => ({
  userId: req.userId!,
  institutionId: req.scope!.institutionId,
  institutionName: req.scope!.name,
});

declare module 'express-serve-static-core' {
  interface Request {
    /** Area of the subject, unit, section or area named in the path (set by inArea). */
    academicAreaId?: number;
  }
}

export function academicRouter({ auth, pool }: { auth: AuthService; pool: Pool }): Router {
  const router = Router();
  const scoping = createScoping(pool);
  const academic = createAcademicService(pool);

  const admins = [
    requireAuth(auth),
    scoping.requireInstitution({ param: 'institutionId' }),
    scoping.requireRole('institution_admin', 'area_admin'),
  ];
  const institutionAdmin = [...admins, scoping.requireRole('institution_admin')];

  /** Finds the area of the entity in the path (404 outside this institution), then requireAreaScope. */
  const inArea = (kind: 'area' | 'subject' | 'unit' | 'section', param: string): RequestHandler[] => [
    ...admins,
    async (req, _res, next) => {
      const areaId = await academic.areaOf(kind, idParam(req, param), req.scope!.institutionId);
      if (areaId === null) throw notFound();
      req.academicAreaId = areaId;
      next();
    },
    scoping.requireAreaScope((req) => req.academicAreaId),
  ];

  router.get(BASE, ...admins, async (req, res) => {
    res.json({ academic: await academic.overview(req.scope!) });
  });

  // Terms (CU-28): everyone here reads them; only the institution admin changes them.
  router.get(`${BASE}/terms`, ...admins, async (req, res) => {
    res.json({ terms: await academic.listTerms(req.scope!.institutionId) });
  });
  router.post(`${BASE}/terms`, ...institutionAdmin, async (req, res) => {
    const term = await academic.createTerm(actorOf(req), parseBody(createTermSchema, req.body));
    res.status(201).json({ term });
  });
  router.patch(`${BASE}/terms/:termId`, ...institutionAdmin, async (req, res) => {
    const input = parseBody(updateTermSchema, req.body);
    res.json({ term: await academic.updateTerm(actorOf(req), idParam(req, 'termId'), input) });
  });
  router.delete(`${BASE}/terms/:termId`, ...institutionAdmin, async (req, res) => {
    await academic.deleteTerm(actorOf(req), idParam(req, 'termId'));
    res.status(204).end();
  });

  // Subjects and units (CU-03).
  router.get(`${BASE}/areas/:areaId/subjects`, ...inArea('area', 'areaId'), async (req, res) => {
    res.json({ subjects: await academic.listSubjects(req.academicAreaId!) });
  });
  router.post(`${BASE}/areas/:areaId/subjects`, ...inArea('area', 'areaId'), async (req, res) => {
    const input = parseBody(createSubjectSchema, req.body);
    res.status(201).json({ subject: await academic.createSubject(actorOf(req), req.academicAreaId!, input) });
  });
  router.patch(`${BASE}/subjects/:subjectId`, ...inArea('subject', 'subjectId'), async (req, res) => {
    const input = parseBody(updateSubjectSchema, req.body);
    res.json({ subject: await academic.updateSubject(actorOf(req), idParam(req, 'subjectId'), input) });
  });
  router.delete(`${BASE}/subjects/:subjectId`, ...inArea('subject', 'subjectId'), async (req, res) => {
    await academic.deleteSubject(actorOf(req), idParam(req, 'subjectId'));
    res.status(204).end();
  });
  router.post(`${BASE}/subjects/:subjectId/units`, ...inArea('subject', 'subjectId'), async (req, res) => {
    const input = parseBody(createUnitSchema, req.body);
    res.status(201).json({ unit: await academic.createUnit(actorOf(req), idParam(req, 'subjectId'), input) });
  });
  router.patch(`${BASE}/units/:unitId`, ...inArea('unit', 'unitId'), async (req, res) => {
    const input = parseBody(updateUnitSchema, req.body);
    res.json({ unit: await academic.updateUnit(actorOf(req), idParam(req, 'unitId'), input) });
  });
  router.delete(`${BASE}/units/:unitId`, ...inArea('unit', 'unitId'), async (req, res) => {
    await academic.deleteUnit(actorOf(req), idParam(req, 'unitId'));
    res.status(204).end();
  });

  // Sections (CU-03, RF-65): code, mode, capacity, expiry, teacher, archive.
  router.get(`${BASE}/areas/:areaId/sections`, ...inArea('area', 'areaId'), async (req, res) => {
    const termId = req.query.termId === undefined ? null : parseId(req.query.termId);
    if (req.query.termId !== undefined && termId === null) throw notFound();
    res.json({ sections: await academic.listSections(req.academicAreaId!, termId) });
  });
  router.post(`${BASE}/subjects/:subjectId/sections`, ...inArea('subject', 'subjectId'), async (req, res) => {
    const input = parseBody(createSectionSchema, req.body);
    res.status(201).json({ section: await academic.createSection(actorOf(req), idParam(req, 'subjectId'), input) });
  });
  router.patch(`${BASE}/sections/:sectionId`, ...inArea('section', 'sectionId'), async (req, res) => {
    const input = parseBody(updateSectionSchema, req.body);
    res.json({ section: await academic.updateSection(actorOf(req), idParam(req, 'sectionId'), input) });
  });
  router.post(`${BASE}/sections/:sectionId/code`, ...inArea('section', 'sectionId'), async (req, res) => {
    res.json({ section: await academic.renewSectionCode(actorOf(req), idParam(req, 'sectionId')) });
  });

  // Teachers: active ones for the assignment, and the ones waiting for confirmation (RF-67; an institution or area admin confirms them).
  router.get(`${BASE}/teachers`, ...admins, async (req, res) => {
    res.json({ teachers: await academic.listTeachers(req.scope!.institutionId) });
  });
  router.get(`${BASE}/pending-teachers`, ...admins, async (req, res) => {
    res.json({ teachers: await academic.listPendingTeachers(req.scope!.institutionId) });
  });
  router.post(`${BASE}/pending-teachers/:membershipId/approve`, ...admins, async (req, res) => {
    res.json(await academic.reviewTeacher(actorOf(req), idParam(req, 'membershipId'), 'active'));
  });
  router.post(`${BASE}/pending-teachers/:membershipId/reject`, ...admins, async (req, res) => {
    res.json(await academic.reviewTeacher(actorOf(req), idParam(req, 'membershipId'), 'rejected'));
  });

  return router;
}
