// Gestión académica (35): terms, subjects, units, sections and pending teachers.
import express from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { academicRouter } from '../src/academic/index.js';
import { createAuthService } from '../src/auth/auth.service.js';
import { createEmailCodes } from '../src/auth/email-codes.js';
import { createTokenService } from '../src/auth/tokens.js';
import { createUserRepository } from '../src/auth/user.repository.js';
import { ApiError, errorHandler } from '../src/http/errors.js';
import { localDay, localTime } from '../src/sync/local-day.js';
import { createFakeMailer, createTestContext, signUpComplete } from './helpers.js';

let ctx: Awaited<ReturnType<typeof createTestContext>>;
let app: express.Express;

beforeAll(async () => {
  ctx = await createTestContext();
  const auth = createAuthService({
    pool: ctx.pool,
    users: createUserRepository(ctx.pool),
    codes: createEmailCodes(ctx.config.jwtSecret),
    tokens: createTokenService(ctx.config.jwtSecret, {
      access: ctx.config.accessTokenTtl,
      refresh: ctx.config.refreshTokenTtl,
    }),
    mailer: createFakeMailer().mailer,
  });
  app = express();
  app.use(express.json());
  app.use(academicRouter({ auth, pool: ctx.pool }));
  app.use((_req, _res, next) => next(new ApiError(404, 'NOT_FOUND', 'No encontramos lo que buscas.')));
  app.use(errorHandler);
});
afterAll(async () => {
  await ctx.close();
}, 60_000);

let codeCounter = 900;
const nextCode = () => {
  const ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
  codeCounter += 1;
  let n = codeCounter;
  let out = '';
  for (let i = 0; i < 8; i += 1) {
    out = ALPHABET[n % ALPHABET.length] + out;
    n = Math.floor(n / ALPHABET.length);
  }
  return out.replace(/^2/, 'T');
};

type Person = Awaited<ReturnType<typeof signUpComplete>>;

async function addMembership(userId: number, institutionId: number, role: string, status = 'active', areaId: number | null = null) {
  const { rows } = await ctx.pool.query(
    `INSERT INTO membership (user_id, institution_id, role, status, area_id) VALUES ($1, $2, $3, $4, $5)
     RETURNING membership_id`,
    [userId, institutionId, role, status, areaId],
  );
  return rows[0].membership_id as number;
}

/** Institution with an institution admin, two areas, an area admin of area A and an active teacher. */
async function insertInstitution() {
  const admin = await signUpComplete(ctx);
  const code = nextCode();
  const { rows } = await ctx.pool.query(
    `INSERT INTO institution (name, type, join_code, created_by) VALUES ($1, 'university', $2, $3) RETURNING institution_id`,
    [`Universidad ${code}`, code, admin.id],
  );
  const id = rows[0].institution_id as number;
  await addMembership(admin.id, id, 'institution_admin');
  const area = async (name: string) =>
    (await ctx.pool.query(`INSERT INTO area (institution_id, name) VALUES ($1, $2) RETURNING area_id`, [id, name]))
      .rows[0].area_id as number;
  const areaA = await area('Ingeniería de Sistemas');
  const areaB = await area('Odontología');
  const areaAdmin = await signUpComplete(ctx);
  await addMembership(areaAdmin.id, id, 'area_admin', 'active', areaA);
  const teacher = await signUpComplete(ctx, { firstNames: 'María', lastNames: 'Hernández' });
  await addMembership(teacher.id, id, 'teacher');
  const term = (
    await ctx.pool.query(
      `INSERT INTO academic_term (institution_id, name, starts_on, ends_on) VALUES ($1, '2026-II', '2026-09-14', '2027-01-29')
       RETURNING term_id`,
      [id],
    )
  ).rows[0].term_id as number;
  return { id, admin, areaA, areaB, areaAdmin, teacher, term };
}

const api = (method: 'get' | 'post' | 'patch' | 'delete', path: string, who: Person, body?: object) => {
  const r = request(app)[method](path).set('Authorization', `Bearer ${who.accessToken}`);
  return body === undefined ? r : r.send(body);
};

async function auditRows(institutionId: number, action: string) {
  const { rows } = await ctx.pool.query(
    `SELECT user_id, table_name, record_id, old_value, new_value FROM audit_log
      WHERE institution_id = $1 AND action = $2 ORDER BY audit_id`,
    [institutionId, action],
  );
  return rows.map((r) => ({
    ...r,
    old_value: r.old_value === null ? null : JSON.parse(r.old_value),
    new_value: r.new_value === null ? null : JSON.parse(r.new_value),
  }));
}

describe('access (RNF-13, access guards)', () => {
  it('needs a session', async () => {
    const inst = await insertInstitution();
    const res = await request(app).get(`/institutions/${inst.id}/academic`);
    expect(res.status).toBe(401);
  });

  it('answers 403 ROLE_REQUIRED to a teacher or student', async () => {
    const inst = await insertInstitution();
    const res = await api('get', `/institutions/${inst.id}/academic`, inst.teacher);
    expect(res.status).toBe(403);
    expect(res.body.error).toMatchObject({
      code: 'ROLE_REQUIRED',
      message: 'No tienes permiso para hacer esto en esta institución.',
    });
  });

  it('answers 403 NOT_A_MEMBER for another institution', async () => {
    const inst = await insertInstitution();
    const other = await insertInstitution();
    const res = await api('get', `/institutions/${other.id}/academic`, inst.admin);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('NOT_A_MEMBER');
  });

  it('gives the institution admin every area and the term options', async () => {
    const inst = await insertInstitution();
    const res = await api('get', `/institutions/${inst.id}/academic`, inst.admin);
    expect(res.status).toBe(200);
    expect(res.body.academic).toEqual({
      institutionName: expect.stringMatching(/^Universidad /),
      canManageTerms: true,
      areas: [
        { areaId: inst.areaA, name: 'Ingeniería de Sistemas' },
        { areaId: inst.areaB, name: 'Odontología' },
      ],
      terms: [{ termId: inst.term, name: '2026-II', startsOn: '2026-09-14', endsOn: '2027-01-29', status: 'open' }],
      pendingTeacherCount: 0,
    });
  });

  it('gives the area admin only its area and no term options', async () => {
    const inst = await insertInstitution();
    const res = await api('get', `/institutions/${inst.id}/academic`, inst.areaAdmin);
    expect(res.status).toBe(200);
    expect(res.body.academic.canManageTerms).toBe(false);
    expect(res.body.academic.areas).toEqual([{ areaId: inst.areaA, name: 'Ingeniería de Sistemas' }]);
  });

  it('keeps a suspended institution read-only', async () => {
    const inst = await insertInstitution();
    await ctx.pool.query(`UPDATE institution SET status = 'suspended' WHERE institution_id = $1`, [inst.id]);
    expect((await api('get', `/institutions/${inst.id}/academic/areas/${inst.areaA}/subjects`, inst.admin)).status).toBe(200);
    const res = await api('post', `/institutions/${inst.id}/academic/areas/${inst.areaA}/subjects`, inst.admin, {
      code: 'SI3',
      name: 'Sistemas de Información III',
    });
    expect(res.status).toBe(403);
    expect(res.body.error).toMatchObject({
      code: 'INSTITUTION_SUSPENDED',
      message: 'Esta institución no está disponible por ahora.',
    });
    const { rows } = await ctx.pool.query(`SELECT count(*)::int AS n FROM subject WHERE area_id = $1`, [inst.areaA]);
    expect(rows[0].n).toBe(0);
  });
});

describe('terms (RF-03: "El administrador de área no gestiona lapsos")', () => {
  it('creates a term with an audit row', async () => {
    const inst = await insertInstitution();
    const res = await api('post', `/institutions/${inst.id}/academic/terms`, inst.admin, {
      name: '2027-I',
      startsOn: '2027-03-01',
      endsOn: '2027-07-15',
    });
    expect(res.status).toBe(201);
    expect(res.body.term).toEqual({
      termId: expect.any(Number),
      name: '2027-I',
      startsOn: '2027-03-01',
      endsOn: '2027-07-15',
      status: 'open',
    });
    const { rows } = await ctx.pool.query(`SELECT name, status FROM academic_term WHERE term_id = $1`, [res.body.term.termId]);
    expect(rows[0]).toEqual({ name: '2027-I', status: 'open' });
    expect(await auditRows(inst.id, 'term_created')).toEqual([
      {
        user_id: inst.admin.id,
        table_name: 'academic_term',
        record_id: String(res.body.term.termId),
        old_value: null,
        new_value: res.body.term,
      },
    ]);
  });

  it('rejects an end date before the start and a repeated name', async () => {
    const inst = await insertInstitution();
    const bad = await api('post', `/institutions/${inst.id}/academic/terms`, inst.admin, {
      name: '2027-I',
      startsOn: '2027-07-15',
      endsOn: '2027-03-01',
    });
    expect(bad.status).toBe(400);
    expect(bad.body.error.fields.endsOn).toBe('La fecha de cierre debe ser posterior a la de inicio.');
    const dup = await api('post', `/institutions/${inst.id}/academic/terms`, inst.admin, {
      name: '2026-II',
      startsOn: '2027-03-01',
      endsOn: '2027-07-15',
    });
    expect(dup.status).toBe(409);
    expect(dup.body.error).toMatchObject({ code: 'TERM_NAME_TAKEN', message: 'Ya existe un lapso con ese nombre.' });
  });

  it('closes and reopens a term with audit rows', async () => {
    const inst = await insertInstitution();
    const close = await api('patch', `/institutions/${inst.id}/academic/terms/${inst.term}`, inst.admin, { status: 'closed' });
    expect(close.status).toBe(200);
    expect(close.body.term.status).toBe('closed');
    const audits = await auditRows(inst.id, 'term_closed');
    expect(audits).toHaveLength(1);
    expect(audits[0].old_value.status).toBe('open');
    expect(audits[0].new_value.status).toBe('closed');
    const reopen = await api('patch', `/institutions/${inst.id}/academic/terms/${inst.term}`, inst.admin, { status: 'open' });
    expect(reopen.body.term.status).toBe('open');
    expect(await auditRows(inst.id, 'term_reopened')).toHaveLength(1);
  });

  it('closing a term archives its sections, and reopening it does not bring them back (RF-47)', async () => {
    const inst = await insertInstitution();
    const P = `/institutions/${inst.id}/academic`;
    const other = await api('post', `${P}/terms`, inst.admin, { name: '2027-I', startsOn: '2027-03-01', endsOn: '2027-07-15' });
    const subject = await api('post', `${P}/areas/${inst.areaA}/subjects`, inst.admin, { code: 'SI3', name: 'Sistemas III' });
    const create = async (termId: number, name: string) =>
      (await api('post', `${P}/subjects/${subject.body.subject.subjectId}/sections`, inst.admin, { termId, name, joinMode: 'open' })).body
        .section;
    const [open, archived, next] = [
      await create(inst.term, 'Sección 1'),
      await create(inst.term, 'Sección 2'),
      await create(other.body.term.termId, 'Sección 1'),
    ];
    await api('patch', `${P}/sections/${archived.sectionId}`, inst.admin, { isArchived: true });
    const isArchived = async () =>
      (await ctx.pool.query('SELECT is_archived FROM section WHERE section_id = ANY($1) ORDER BY section_id', [
        [open, archived, next].map((s) => s.sectionId),
      ])).rows.map((r) => r.is_archived);
    const student = await signUpComplete(ctx);
    const lookup = () => request(ctx.app).get(`/sections/by-code/${open.joinCode}`).set('Authorization', `Bearer ${student.accessToken}`);
    expect((await lookup()).status).toBe(200);

    // Another change of the term archives nothing.
    await api('patch', `${P}/terms/${inst.term}`, inst.admin, { endsOn: '2027-01-30' });
    expect(await isArchived()).toEqual([false, true, false]);
    await api('patch', `${P}/terms/${inst.term}`, inst.admin, { status: 'closed' });
    expect(await isArchived()).toEqual([true, true, false]);
    expect((await lookup()).body.error.code).toBe('JOIN_CODE_NOT_FOUND');
    const audits = await auditRows(inst.id, 'section_archived');
    expect(audits.map((a) => a.record_id)).toEqual([String(archived.sectionId), String(open.sectionId)]);
    expect(audits[1]).toMatchObject({ user_id: inst.admin.id, old_value: { isArchived: false }, new_value: { isArchived: true } });

    await api('patch', `${P}/terms/${inst.term}`, inst.admin, { status: 'open' });
    expect(await isArchived()).toEqual([true, true, false]);
  });

  it('a section created while its term is being closed waits, and is not left open in it', async () => {
    const inst = await insertInstitution();
    const P = `/institutions/${inst.id}/academic`;
    const subject = await api('post', `${P}/areas/${inst.areaA}/subjects`, inst.admin, { code: 'SI3', name: 'Sistemas III' });
    const closing = await ctx.pool.connect();
    try {
      await closing.query('BEGIN');
      await closing.query(`UPDATE academic_term SET status = 'closed' WHERE term_id = $1`, [inst.term]);
      const creating = api('post', `${P}/subjects/${subject.body.subject.subjectId}/sections`, inst.admin, { termId: inst.term, name: 'Tarde' }).then((r) => r);
      await expect
        .poll(async () => (await ctx.pool.query(
          `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
        )).rows[0].n)
        .toBe(1);
      await closing.query('COMMIT');
      expect((await creating).body.error.code).toBe('TERM_CLOSED');
    } finally {
      closing.release();
    }
  });

  it('deletes an unused term but not one with sections', async () => {
    const inst = await insertInstitution();
    const created = await api('post', `/institutions/${inst.id}/academic/terms`, inst.admin, {
      name: '2027-I',
      startsOn: '2027-03-01',
      endsOn: '2027-07-15',
    });
    const del = await api('delete', `/institutions/${inst.id}/academic/terms/${created.body.term.termId}`, inst.admin);
    expect(del.status).toBe(204);
    expect(await auditRows(inst.id, 'term_deleted')).toHaveLength(1);

    const subject = await api('post', `/institutions/${inst.id}/academic/areas/${inst.areaA}/subjects`, inst.admin, {
      code: 'SI3',
      name: 'Sistemas de Información III',
    });
    await api('post', `/institutions/${inst.id}/academic/subjects/${subject.body.subject.subjectId}/sections`, inst.admin, {
      termId: inst.term,
      name: 'Sección 1',
    });
    const inUse = await api('delete', `/institutions/${inst.id}/academic/terms/${inst.term}`, inst.admin);
    expect(inUse.status).toBe(409);
    expect(inUse.body.error.code).toBe('TERM_IN_USE');
  });

  it('does not let an area admin create, close or delete terms', async () => {
    const inst = await insertInstitution();
    const create = await api('post', `/institutions/${inst.id}/academic/terms`, inst.areaAdmin, {
      name: '2027-I',
      startsOn: '2027-03-01',
      endsOn: '2027-07-15',
    });
    expect(create.status).toBe(403);
    expect(create.body.error.code).toBe('ROLE_REQUIRED');
    const close = await api('patch', `/institutions/${inst.id}/academic/terms/${inst.term}`, inst.areaAdmin, { status: 'closed' });
    expect(close.status).toBe(403);
    expect((await api('delete', `/institutions/${inst.id}/academic/terms/${inst.term}`, inst.areaAdmin)).status).toBe(403);
    const { rows } = await ctx.pool.query(`SELECT status FROM academic_term WHERE term_id = $1`, [inst.term]);
    expect(rows[0].status).toBe('open');
    expect(await auditRows(inst.id, 'term_closed')).toHaveLength(0);
  });

  it('does not touch a term of another institution', async () => {
    const inst = await insertInstitution();
    const other = await insertInstitution();
    const res = await api('patch', `/institutions/${inst.id}/academic/terms/${other.term}`, inst.admin, { status: 'closed' });
    expect(res.status).toBe(404);
  });
});

describe('subjects and units (RF-03)', () => {
  it('lets the area admin manage subjects and units of its area, with audit rows', async () => {
    const inst = await insertInstitution();
    const created = await api('post', `/institutions/${inst.id}/academic/areas/${inst.areaA}/subjects`, inst.areaAdmin, {
      code: ' si3 ',
      name: 'Sistemas de Información III',
    });
    expect(created.status).toBe(201);
    const subjectId = created.body.subject.subjectId;
    expect(created.body.subject).toEqual({ subjectId, code: 'SI3', name: 'Sistemas de Información III', units: [] });
    expect(await auditRows(inst.id, 'subject_created')).toHaveLength(1);

    const unit = await api('post', `/institutions/${inst.id}/academic/subjects/${subjectId}/units`, inst.areaAdmin, {
      number: 1,
      name: 'Fundamentos de bases de datos',
    });
    expect(unit.status).toBe(201);
    expect(unit.body.unit).toEqual({ unitId: expect.any(Number), number: 1, name: 'Fundamentos de bases de datos' });

    const renamed = await api('patch', `/institutions/${inst.id}/academic/units/${unit.body.unit.unitId}`, inst.areaAdmin, {
      name: 'Bases de datos',
    });
    expect(renamed.body.unit.name).toBe('Bases de datos');
    expect(await auditRows(inst.id, 'unit_updated')).toHaveLength(1);

    const list = await api('get', `/institutions/${inst.id}/academic/areas/${inst.areaA}/subjects`, inst.areaAdmin);
    expect(list.body.subjects).toEqual([
      {
        subjectId,
        code: 'SI3',
        name: 'Sistemas de Información III',
        units: [{ unitId: unit.body.unit.unitId, number: 1, name: 'Bases de datos' }],
      },
    ]);

    const dup = await api('post', `/institutions/${inst.id}/academic/areas/${inst.areaA}/subjects`, inst.areaAdmin, {
      code: 'SI3',
      name: 'Otra',
    });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('SUBJECT_CODE_TAKEN');

    const delUnit = await api('delete', `/institutions/${inst.id}/academic/units/${unit.body.unit.unitId}`, inst.areaAdmin);
    expect(delUnit.status).toBe(204);
    expect(await auditRows(inst.id, 'unit_deleted')).toHaveLength(1);
    const delSubject = await api('delete', `/institutions/${inst.id}/academic/subjects/${subjectId}`, inst.areaAdmin);
    expect(delSubject.status).toBe(204);
    const { rows } = await ctx.pool.query(`SELECT count(*)::int AS n FROM subject WHERE subject_id = $1`, [subjectId]);
    expect(rows[0].n).toBe(0);
    expect(await auditRows(inst.id, 'subject_deleted')).toHaveLength(1);
  });

  it('does not let an area admin read or write another area', async () => {
    const inst = await insertInstitution();
    const read = await api('get', `/institutions/${inst.id}/academic/areas/${inst.areaB}/subjects`, inst.areaAdmin);
    expect(read.status).toBe(403);
    expect(read.body.error.code).toBe('ROLE_REQUIRED');
    const write = await api('post', `/institutions/${inst.id}/academic/areas/${inst.areaB}/subjects`, inst.areaAdmin, {
      code: 'ANAT1',
      name: 'Anatomía Dental',
    });
    expect(write.status).toBe(403);
    const subjectB = await api('post', `/institutions/${inst.id}/academic/areas/${inst.areaB}/subjects`, inst.admin, {
      code: 'ANAT1',
      name: 'Anatomía Dental',
    });
    const patch = await api('patch', `/institutions/${inst.id}/academic/subjects/${subjectB.body.subject.subjectId}`, inst.areaAdmin, {
      name: 'Cambiado',
    });
    expect(patch.status).toBe(403);
    const { rows } = await ctx.pool.query(`SELECT name FROM subject WHERE subject_id = $1`, [subjectB.body.subject.subjectId]);
    expect(rows[0].name).toBe('Anatomía Dental');
    expect(await auditRows(inst.id, 'subject_updated')).toHaveLength(0);
  });

  it('validates the subject fields', async () => {
    const inst = await insertInstitution();
    const res = await api('post', `/institutions/${inst.id}/academic/areas/${inst.areaA}/subjects`, inst.admin, { code: '', name: '' });
    expect(res.status).toBe(400);
    expect(res.body.error.fields).toEqual({
      code: 'Escribe el código de la materia.',
      name: 'Escribe el nombre de la materia.',
    });
  });
});

describe('sections (code, mode, capacity, expiry, archive, teacher)', () => {
  async function withSubject() {
    const inst = await insertInstitution();
    const subject = await api('post', `/institutions/${inst.id}/academic/areas/${inst.areaA}/subjects`, inst.admin, {
      code: 'SI3',
      name: 'Sistemas de Información III',
    });
    return { inst, subjectId: subject.body.subject.subjectId as number };
  }

  it('creates a section with a six-character code (RNF-14) and the defaults', async () => {
    const { inst, subjectId } = await withSubject();
    const res = await api('post', `/institutions/${inst.id}/academic/subjects/${subjectId}/sections`, inst.areaAdmin, {
      termId: inst.term,
      name: 'Sección 1',
      teacherId: inst.teacher.id,
      capacity: 40,
      codeExpiresAt: '2036-09-30',
    });
    expect(res.status).toBe(201);
    expect(res.body.section).toEqual({
      sectionId: expect.any(Number),
      subjectId,
      subjectCode: 'SI3',
      subjectName: 'Sistemas de Información III',
      termId: inst.term,
      termName: '2026-II',
      name: 'Sección 1',
      joinCode: expect.stringMatching(/^[2-9A-HJ-NP-Z]{6}$/),
      joinMode: 'roster',
      capacity: 40,
      codeExpiresAt: '2036-09-30T23:59:59',
      isArchived: false,
      teacherId: inst.teacher.id,
      teacherName: 'María Hernández',
      studentCount: 0,
    });
    const audits = await auditRows(inst.id, 'section_created');
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ user_id: inst.areaAdmin.id, table_name: 'section' });

    const list = await api('get', `/institutions/${inst.id}/academic/areas/${inst.areaA}/sections?termId=${inst.term}`, inst.areaAdmin);
    expect(list.body.sections).toEqual([res.body.section]);
  });

  it('the same name with other capital letters is taken in its subject and term (409 SECTION_NAME_TAKEN)', async () => {
    const { inst, subjectId } = await withSubject();
    const P = `/institutions/${inst.id}/academic`;
    const create = (name: string, subject = subjectId) =>
      api('post', `${P}/subjects/${subject}/sections`, inst.admin, { termId: inst.term, name });
    const first = await create('Sección A');
    const repeated = await create('sección a');
    expect(repeated.status).toBe(409);
    expect(repeated.body.error.code).toBe('SECTION_NAME_TAKEN');
    const both = await Promise.all([create('Sección B'), create('SECCIÓN B')]);
    expect(both.map((r) => r.status).sort()).toEqual([201, 409]);

    const other = await api('post', `${P}/areas/${inst.areaA}/subjects`, inst.admin, { code: 'SI4', name: 'Sistemas IV' });
    expect((await create('SECCIÓN A', other.body.subject.subjectId)).status).toBe(201);
    const rename = (name: string) => api('patch', `${P}/sections/${first.body.section.sectionId}`, inst.admin, { name });
    expect((await rename('sección b')).body.error.code).toBe('SECTION_NAME_TAKEN');
    expect((await rename('SECCIÓN A')).body.section.name).toBe('SECCIÓN A');
  });

  it('does not create a section whose code already expired; today still works', async () => {
    const { inst, subjectId } = await withSubject();
    const create = (name: string, codeExpiresAt: string) =>
      api('post', `/institutions/${inst.id}/academic/subjects/${subjectId}/sections`, inst.admin, { termId: inst.term, name, codeExpiresAt });
    const now = Date.now();
    for (const past of [localDay(new Date(now - 86_400_000)), localTime(new Date(now - 60_000))]) {
      const res = await create('Vencida', past);
      expect(res.status).toBe(400);
      expect(res.body.error.fields).toEqual({ codeExpiresAt: 'La fecha de vencimiento no puede estar en el pasado.' });
    }
    expect((await create('Hoy', localDay(new Date(now)))).status).toBe(201);
  });

  it('only assigns an active teacher of the institution', async () => {
    const { inst, subjectId } = await withSubject();
    const pending = await signUpComplete(ctx);
    await addMembership(pending.id, inst.id, 'teacher', 'pending');
    const res = await api('post', `/institutions/${inst.id}/academic/subjects/${subjectId}/sections`, inst.admin, {
      termId: inst.term,
      name: 'Sección 1',
      teacherId: pending.id,
    });
    expect(res.status).toBe(400);
    expect(res.body.error.fields.teacherId).toBe('Elige un profesor activo de la institución.');
  });

  it('does not open a section in a closed term', async () => {
    const { inst, subjectId } = await withSubject();
    await api('patch', `/institutions/${inst.id}/academic/terms/${inst.term}`, inst.admin, { status: 'closed' });
    const res = await api('post', `/institutions/${inst.id}/academic/subjects/${subjectId}/sections`, inst.admin, {
      termId: inst.term,
      name: 'Sección 1',
    });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({ code: 'TERM_CLOSED', message: 'Ese lapso está cerrado.' });
  });

  it('updates mode, capacity, teacher and archive, renews the code, all audited', async () => {
    const { inst, subjectId } = await withSubject();
    const created = await api('post', `/institutions/${inst.id}/academic/subjects/${subjectId}/sections`, inst.admin, {
      termId: inst.term,
      name: 'Sección 2',
    });
    const id = created.body.section.sectionId;
    expect(created.body.section.teacherName).toBeNull();

    const patched = await api('patch', `/institutions/${inst.id}/academic/sections/${id}`, inst.admin, {
      joinMode: 'approval',
      capacity: null,
      teacherId: inst.teacher.id,
      codeExpiresAt: null,
    });
    expect(patched.status).toBe(200);
    expect(patched.body.section).toMatchObject({ joinMode: 'approval', capacity: null, teacherId: inst.teacher.id });
    const updated = await auditRows(inst.id, 'section_updated');
    expect(updated).toHaveLength(1);
    expect(updated[0].old_value).toMatchObject({ joinMode: 'roster', teacherId: null });
    expect(updated[0].new_value).toMatchObject({ joinMode: 'approval', teacherId: inst.teacher.id });

    const renewed = await api('post', `/institutions/${inst.id}/academic/sections/${id}/code`, inst.admin);
    expect(renewed.status).toBe(200);
    expect(renewed.body.section.joinCode).toMatch(/^[2-9A-HJ-NP-Z]{6}$/);
    expect(renewed.body.section.joinCode).not.toBe(created.body.section.joinCode);
    expect(await auditRows(inst.id, 'section_code_renewed')).toHaveLength(1);

    const archived = await api('patch', `/institutions/${inst.id}/academic/sections/${id}`, inst.admin, { isArchived: true });
    expect(archived.body.section.isArchived).toBe(true);
    expect(await auditRows(inst.id, 'section_archived')).toHaveLength(1);
    const { rows } = await ctx.pool.query(`SELECT is_archived, join_mode FROM section WHERE section_id = $1`, [id]);
    expect(rows[0]).toEqual({ is_archived: true, join_mode: 'approval' });
  });

  it('does not let an area admin touch a section of another area', async () => {
    const { inst } = await withSubject();
    const subjectB = await api('post', `/institutions/${inst.id}/academic/areas/${inst.areaB}/subjects`, inst.admin, {
      code: 'ANAT1',
      name: 'Anatomía Dental',
    });
    const sectionB = await api('post', `/institutions/${inst.id}/academic/subjects/${subjectB.body.subject.subjectId}/sections`, inst.admin, {
      termId: inst.term,
      name: 'Sección 1',
    });
    const id = sectionB.body.section.sectionId;
    expect((await api('patch', `/institutions/${inst.id}/academic/sections/${id}`, inst.areaAdmin, { isArchived: true })).status).toBe(403);
    expect((await api('post', `/institutions/${inst.id}/academic/sections/${id}/code`, inst.areaAdmin)).status).toBe(403);
    expect((await api('get', `/institutions/${inst.id}/academic/areas/${inst.areaB}/sections`, inst.areaAdmin)).status).toBe(403);
    const create = await api('post', `/institutions/${inst.id}/academic/subjects/${subjectB.body.subject.subjectId}/sections`, inst.areaAdmin, {
      termId: inst.term,
      name: 'Sección 2',
    });
    expect(create.status).toBe(403);
    const { rows } = await ctx.pool.query(`SELECT is_archived FROM section WHERE section_id = $1`, [id]);
    expect(rows[0].is_archived).toBe(false);
  });

  it('lists the active teachers for the assignment', async () => {
    const { inst } = await withSubject();
    const res = await api('get', `/institutions/${inst.id}/academic/teachers`, inst.areaAdmin);
    expect(res.status).toBe(200);
    expect(res.body.teachers).toEqual([{ userId: inst.teacher.id, name: 'María Hernández' }]);
  });
});

describe('pending teachers ("Admin de institución o de área")', () => {
  it('lists, confirms and rejects teachers who joined as teacher, with audit and notice', async () => {
    const inst = await insertInstitution();
    const jose = await signUpComplete(ctx, { firstNames: 'José', lastNames: 'Ramírez' });
    const joseId = await addMembership(jose.id, inst.id, 'teacher', 'pending');
    const ana = await signUpComplete(ctx, { firstNames: 'Ana', lastNames: 'Pérez' });
    const anaId = await addMembership(ana.id, inst.id, 'teacher', 'pending');
    const student = await signUpComplete(ctx);
    await addMembership(student.id, inst.id, 'student', 'pending');

    const list = await api('get', `/institutions/${inst.id}/academic/pending-teachers`, inst.areaAdmin);
    expect(list.status).toBe(200);
    expect(list.body.teachers).toEqual([
      { membershipId: joseId, userId: jose.id, name: 'José Ramírez', email: jose.email, requestedAt: expect.any(String) },
      { membershipId: anaId, userId: ana.id, name: 'Ana Pérez', email: ana.email, requestedAt: expect.any(String) },
    ]);
    expect((await api('get', `/institutions/${inst.id}/academic`, inst.areaAdmin)).body.academic.pendingTeacherCount).toBe(2);

    const approve = await api('post', `/institutions/${inst.id}/academic/pending-teachers/${joseId}/approve`, inst.areaAdmin);
    expect(approve.status).toBe(200);
    expect(approve.body).toEqual({ membershipId: joseId, status: 'active' });
    const reject = await api('post', `/institutions/${inst.id}/academic/pending-teachers/${anaId}/reject`, inst.admin);
    expect(reject.body).toEqual({ membershipId: anaId, status: 'rejected' });

    const { rows } = await ctx.pool.query(
      `SELECT membership_id, status, approved_by FROM membership WHERE membership_id = ANY($1) ORDER BY membership_id`,
      [[joseId, anaId]],
    );
    expect(rows).toEqual([
      { membership_id: joseId, status: 'active', approved_by: inst.areaAdmin.id },
      { membership_id: anaId, status: 'rejected', approved_by: inst.admin.id },
    ]);
    expect(await auditRows(inst.id, 'teacher_approved')).toEqual([
      {
        user_id: inst.areaAdmin.id,
        table_name: 'membership',
        record_id: String(joseId),
        old_value: { status: 'pending' },
        new_value: { status: 'active' },
      },
    ]);
    expect(await auditRows(inst.id, 'teacher_rejected')).toHaveLength(1);
    const notices = await ctx.pool.query(
      `SELECT user_id, type FROM notification WHERE user_id = ANY($1) ORDER BY user_id`,
      [[jose.id, ana.id]],
    );
    expect(notices.rows).toEqual([
      { user_id: jose.id, type: 'membership_update' },
      { user_id: ana.id, type: 'membership_update' },
    ]);

    const again = await api('post', `/institutions/${inst.id}/academic/pending-teachers/${joseId}/approve`, inst.admin);
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('REQUEST_ALREADY_HANDLED');
  });

  it('does not confirm a student request or a request of another institution', async () => {
    const inst = await insertInstitution();
    const other = await insertInstitution();
    const student = await signUpComplete(ctx);
    const studentReq = await addMembership(student.id, inst.id, 'student', 'pending');
    const otherTeacher = await signUpComplete(ctx);
    const otherReq = await addMembership(otherTeacher.id, other.id, 'teacher', 'pending');
    expect((await api('post', `/institutions/${inst.id}/academic/pending-teachers/${studentReq}/approve`, inst.admin)).status).toBe(404);
    expect((await api('post', `/institutions/${inst.id}/academic/pending-teachers/${otherReq}/approve`, inst.admin)).status).toBe(404);
    const { rows } = await ctx.pool.query(`SELECT status FROM membership WHERE membership_id = ANY($1)`, [[studentReq, otherReq]]);
    expect(rows.map((r) => r.status)).toEqual(['pending', 'pending']);
  });

  it('does not let a teacher confirm requests', async () => {
    const inst = await insertInstitution();
    const p = await signUpComplete(ctx);
    const reqId = await addMembership(p.id, inst.id, 'teacher', 'pending');
    expect((await api('post', `/institutions/${inst.id}/academic/pending-teachers/${reqId}/approve`, inst.teacher)).status).toBe(403);
  });
});
