// Institution administration: screens 34, 36 and 37.
import express from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminRouter } from '../src/admin/index.js';
import { createAuthService } from '../src/auth/auth.service.js';
import { createEmailCodes } from '../src/auth/email-codes.js';
import { createPasswordResetService } from '../src/auth/password-reset.js';
import { createTokenService } from '../src/auth/tokens.js';
import { createUserRepository } from '../src/auth/user.repository.js';
import { ApiError, errorHandler } from '../src/http/errors.js';
import { createAuthLimiters } from '../src/http/rate-limit.js';
import { createFakeMailer, createTestContext, signUpComplete } from './helpers.js';

let ctx: Awaited<ReturnType<typeof createTestContext>>;
let app: express.Express;

beforeAll(async () => {
  ctx = await createTestContext();
  const users = createUserRepository(ctx.pool);
  const codes = createEmailCodes(ctx.config.jwtSecret);
  const { mailer } = createFakeMailer();
  const auth = createAuthService({
    pool: ctx.pool,
    users,
    codes,
    tokens: createTokenService(ctx.config.jwtSecret, {
      access: ctx.config.accessTokenTtl,
      refresh: ctx.config.refreshTokenTtl,
    }),
    mailer,
  });
  const resets = createPasswordResetService({ pool: ctx.pool, users, codes, mailer });
  // The same middleware order as createApp: JSON (100 kb) first, then the router.
  app = express();
  app.use(express.json({ limit: '100kb' }));
  app.use(adminRouter({ auth, resets, limits: createAuthLimiters('off'), pool: ctx.pool }));
  app.use((_req, _res, next) => next(new ApiError(404, 'NOT_FOUND', 'No encontramos lo que buscas.')));
  app.use(errorHandler);
});
afterAll(async () => {
  await ctx.close();
}, 60_000);

let codeCounter = 900;
const nextCode = (length = 8) => {
  const ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
  codeCounter += 1;
  let n = codeCounter;
  let out = '';
  for (let i = 0; i < length; i += 1) {
    out = ALPHABET[n % ALPHABET.length] + out;
    n = Math.floor(n / ALPHABET.length);
  }
  return out.replace(/^2/, 'T');
};

type Person = Awaited<ReturnType<typeof signUpComplete>>;

async function addMembership(userId: number, institutionId: number, role: string, status = 'active', areaId: number | null = null) {
  const { rows } = await ctx.pool.query(
    `INSERT INTO membership (user_id, institution_id, role, status, area_id) VALUES ($1, $2, $3, $4, $5) RETURNING membership_id`,
    [userId, institutionId, role, status, areaId],
  );
  return rows[0].membership_id as number;
}

async function insertArea(institutionId: number, name: string) {
  const { rows } = await ctx.pool.query(`INSERT INTO area (institution_id, name) VALUES ($1, $2) RETURNING area_id`, [
    institutionId,
    name,
  ]);
  return rows[0].area_id as number;
}

/** Institution with one active institution admin (Pedro) and one area (Odontología). */
async function insertInstitution(status: 'active' | 'suspended' = 'active') {
  const admin = await signUpComplete(ctx, { firstNames: 'Pedro', lastNames: 'Gómez' });
  const code = nextCode();
  const { rows } = await ctx.pool.query(
    `INSERT INTO institution (name, type, join_code, status, created_by) VALUES ($1, 'university', $2, $3, $4) RETURNING institution_id`,
    [`Universidad ${code}`, code, status, admin.id],
  );
  const institutionId = rows[0].institution_id as number;
  const adminMembershipId = await addMembership(admin.id, institutionId, 'institution_admin');
  const areaId = await insertArea(institutionId, 'Odontología');
  return { institutionId, name: `Universidad ${code}`, code, admin, adminMembershipId, areaId };
}

/** Section «A» of a new subject and term; returns its code. */
async function insertSection(institutionId: number, areaId: number, capacity: number | null = null) {
  const subject = await ctx.pool.query(
    `INSERT INTO subject (area_id, code, name) VALUES ($1, $2, 'Sistemas de Información III') RETURNING subject_id`,
    [areaId, `SI${codeCounter}`],
  );
  const term = await ctx.pool.query(
    `INSERT INTO academic_term (institution_id, name, starts_on, ends_on) VALUES ($1, $2, '2026-09-01', '2027-01-31') RETURNING term_id`,
    [institutionId, `T${codeCounter}`],
  );
  const code = nextCode(6);
  await ctx.pool.query(
    `INSERT INTO section (subject_id, term_id, name, join_code, capacity) VALUES ($1, $2, 'A', $3, $4)`,
    [subject.rows[0].subject_id, term.rows[0].term_id, code, capacity],
  );
  return code;
}

/** With its zone, so the phone does not read it as its own time. */
const UTC_MOMENT = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/;

const base = (institutionId: number) => `/admin/institutions/${institutionId}`;
const as = (person: Person) => ({
  get: (path: string) => request(app).get(path).set('Authorization', `Bearer ${person.accessToken}`),
  post: (path: string, body?: object) =>
    request(app).post(path).set('Authorization', `Bearer ${person.accessToken}`).send(body ?? {}),
  patch: (path: string, body: object) => request(app).patch(path).set('Authorization', `Bearer ${person.accessToken}`).send(body),
  delete: (path: string) => request(app).delete(path).set('Authorization', `Bearer ${person.accessToken}`),
});

const auditRows = async (institutionId: number, action?: string) =>
  (
    await ctx.pool.query(
      `SELECT user_id, action, table_name, record_id, old_value, new_value FROM audit_log
        WHERE institution_id = $1 AND ($2::text IS NULL OR action = $2) ORDER BY audit_id`,
      [institutionId, action ?? null],
    )
  ).rows;

const membership = async (membershipId: number) =>
  (await ctx.pool.query(`SELECT role, status, area_id, approved_by FROM membership WHERE membership_id = $1`, [membershipId]))
    .rows[0];

describe('scoping of the admin routes', () => {
  it('requires a session', async () => {
    const inst = await insertInstitution();
    const res = await request(app).get(`${base(inst.institutionId)}/overview`);
    expect(res.status).toBe(401);
  });

  it('answers 403 NOT_A_MEMBER to a person of another institution', async () => {
    const inst = await insertInstitution();
    const other = await insertInstitution();
    const res = await as(other.admin).get(`${base(inst.institutionId)}/overview`);
    expect(res.status).toBe(403);
    expect(res.body.error).toMatchObject({ code: 'NOT_A_MEMBER', message: 'No perteneces a esta institución.' });
  });

  it('answers 403 ROLE_REQUIRED to a teacher and to an area admin on institution-admin routes', async () => {
    const inst = await insertInstitution();
    const teacher = await signUpComplete(ctx);
    await addMembership(teacher.id, inst.institutionId, 'teacher');
    const areaAdmin = await signUpComplete(ctx);
    await addMembership(areaAdmin.id, inst.institutionId, 'area_admin', 'active', inst.areaId);
    for (const who of [teacher, areaAdmin]) {
      const res = await as(who).get(`${base(inst.institutionId)}/members`);
      expect(res.status).toBe(403);
      expect(res.body.error).toMatchObject({
        code: 'ROLE_REQUIRED',
        message: 'No tienes permiso para hacer esto en esta institución.',
      });
    }
  });

  it('keeps a suspended institution read-only: reads work, writes answer 403 INSTITUTION_SUSPENDED and change nothing', async () => {
    const inst = await insertInstitution('suspended');
    expect((await as(inst.admin).get(`${base(inst.institutionId)}/overview`)).status).toBe(200);
    const res = await as(inst.admin).post(`${base(inst.institutionId)}/areas`, { name: 'Medicina' });
    expect(res.status).toBe(403);
    expect(res.body.error).toMatchObject({
      code: 'INSTITUTION_SUSPENDED',
      message: 'Esta institución no está disponible por ahora.',
    });
    const { rowCount } = await ctx.pool.query(`SELECT 1 FROM area WHERE institution_id = $1 AND name = 'Medicina'`, [
      inst.institutionId,
    ]);
    expect(rowCount).toBe(0);
    expect(await auditRows(inst.institutionId)).toEqual([]);
  });
});

describe('Áreas y administradores (screen 34)', () => {
  it('shows the code with its join mode and pending count, the areas with their admins and the admins', async () => {
    const inst = await insertInstitution();
    const ana = await signUpComplete(ctx, { firstNames: 'Ana', lastNames: 'Torres' });
    await addMembership(ana.id, inst.institutionId, 'teacher');
    const anaAdmin = await addMembership(ana.id, inst.institutionId, 'area_admin', 'active', inst.areaId);
    const sistemas = await insertArea(inst.institutionId, 'Ingeniería de Sistemas');
    await ctx.pool.query(`INSERT INTO subject (area_id, code, name) VALUES ($1, 'MAT1', 'Matemática I')`, [sistemas]);
    const joining = await signUpComplete(ctx);
    await addMembership(joining.id, inst.institutionId, 'teacher', 'pending');

    const res = await as(inst.admin).get(`${base(inst.institutionId)}/overview`);
    expect(res.status).toBe(200);
    expect(res.body.join).toEqual({
      code: inst.code,
      joinMode: 'approval',
      codeExpiresOn: null,
      codeExpired: false,
      pendingCount: 1,
    });
    expect(res.body.areas).toEqual([
      { areaId: sistemas, name: 'Ingeniería de Sistemas', subjectCount: 1, admins: [] },
      { areaId: inst.areaId, name: 'Odontología', subjectCount: 0, admins: [{ membershipId: anaAdmin, userId: ana.id, name: 'Ana Torres' }] },
    ]);
    expect(res.body.admins).toEqual([
      { membershipId: inst.adminMembershipId, userId: inst.admin.id, name: 'Pedro Gómez', areaId: null, areaName: null },
      { membershipId: anaAdmin, userId: ana.id, name: 'Ana Torres', areaId: inst.areaId, areaName: 'Odontología' },
    ]);
  });

  it('says how far the setup is, counting only this institution; what was closed or archived still counts', async () => {
    const inst = await insertInstitution();
    const other = await insertInstitution();
    const setup = async () => (await as(inst.admin).get(`${base(inst.institutionId)}/overview`)).body.setup;
    const nothing = { type: 'university', terms: 0, subjects: 0, sections: 0, teachers: 0, sectionsWithTeacher: 0, enrollments: 0 };
    expect(await setup()).toEqual(nothing);

    const fill = async ({ institutionId, areaId }: { institutionId: number; areaId: number }) => {
      const code = await insertSection(institutionId, areaId);
      const teacher = await signUpComplete(ctx);
      await addMembership(teacher.id, institutionId, 'teacher');
      await addMembership((await signUpComplete(ctx)).id, institutionId, 'teacher', 'pending');
      await ctx.pool.query(`UPDATE academic_term SET status = 'closed' WHERE institution_id = $1`, [institutionId]);
      await ctx.pool.query(
        `WITH s AS (UPDATE section SET teacher_id = $1, is_archived = TRUE WHERE join_code = $2 RETURNING section_id)
         INSERT INTO enrollment (section_id, student_id, status) SELECT section_id, $3, 'pending' FROM s`,
        [teacher.id, code, (await signUpComplete(ctx)).id],
      );
    };
    await fill(other);
    expect(await setup()).toEqual(nothing);
    await fill(inst);
    expect(await setup()).toEqual({ ...nothing, terms: 1, subjects: 1, sections: 1, teachers: 1, sectionsWithTeacher: 1, enrollments: 1 });
  });

  it('creates an area and audits it; a repeated name answers 409 AREA_NAME_TAKEN (CU-34 3a)', async () => {
    const inst = await insertInstitution();
    const res = await as(inst.admin).post(`${base(inst.institutionId)}/areas`, { name: '  Ciencias   de la Salud ' });
    expect(res.status).toBe(201);
    expect(res.body.area).toEqual({ areaId: expect.any(Number), name: 'Ciencias de la Salud' });
    expect(await auditRows(inst.institutionId, 'area_created')).toEqual([
      expect.objectContaining({
        user_id: inst.admin.id,
        table_name: 'area',
        record_id: String(res.body.area.areaId),
        new_value: JSON.stringify({ name: 'Ciencias de la Salud' }),
      }),
    ]);

    const again = await as(inst.admin).post(`${base(inst.institutionId)}/areas`, { name: 'Odontología' });
    expect(again.status).toBe(409);
    expect(again.body.error).toMatchObject({
      code: 'AREA_NAME_TAKEN',
      message: 'Ya existe un área con ese nombre en la institución.',
    });
    expect(await auditRows(inst.institutionId, 'area_created')).toHaveLength(1);
  });

  it('the same name with other capital letters is also taken, but an area can change its own', async () => {
    const inst = await insertInstitution();
    const areas = `${base(inst.institutionId)}/areas`;
    expect((await as(inst.admin).post(areas, { name: 'ODONTOLOGÍA' })).body.error?.code).toBe('AREA_NAME_TAKEN');
    const both = await Promise.all(['Medicina', 'MEDICINA'].map((name) => as(inst.admin).post(areas, { name })));
    expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
    const medicina = both.find((r) => r.status === 201)!.body.area.areaId;
    expect((await as(inst.admin).patch(`${areas}/${medicina}`, { name: 'odontología' })).status).toBe(409);
    expect((await as(inst.admin).patch(`${areas}/${inst.areaId}`, { name: 'ODONTOLOGÍA' })).status).toBe(200);
  });

  it('renames and deletes an area (audited); an area with subjects is kept (409 AREA_HAS_SUBJECTS)', async () => {
    const inst = await insertInstitution();
    const renamed = await as(inst.admin).patch(`${base(inst.institutionId)}/areas/${inst.areaId}`, { name: 'Odontología II' });
    expect(renamed.status).toBe(200);
    expect(renamed.body.area).toEqual({ areaId: inst.areaId, name: 'Odontología II' });

    const withSubjects = await insertArea(inst.institutionId, 'Medicina');
    await ctx.pool.query(`INSERT INTO subject (area_id, code, name) VALUES ($1, 'ANA1', 'Anatomía')`, [withSubjects]);
    const kept = await as(inst.admin).delete(`${base(inst.institutionId)}/areas/${withSubjects}`);
    expect(kept.status).toBe(409);
    expect(kept.body.error.code).toBe('AREA_HAS_SUBJECTS');

    const deleted = await as(inst.admin).delete(`${base(inst.institutionId)}/areas/${inst.areaId}`);
    expect(deleted.status).toBe(204);
    expect((await ctx.pool.query(`SELECT 1 FROM area WHERE area_id = $1`, [inst.areaId])).rowCount).toBe(0);
    expect((await auditRows(inst.institutionId)).map((r) => r.action)).toEqual(['area_renamed', 'area_deleted']);
  });

  it('an area of another institution is 404 AREA_NOT_FOUND', async () => {
    const inst = await insertInstitution();
    const other = await insertInstitution();
    const res = await as(inst.admin).patch(`${base(inst.institutionId)}/areas/${other.areaId}`, { name: 'X' });
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('AREA_NOT_FOUND');
  });

  it('names an active member area admin: membership, notice and audit row (CU-34 steps 5-7)', async () => {
    const inst = await insertInstitution();
    const ana = await signUpComplete(ctx, { firstNames: 'Ana', lastNames: 'Torres' });
    await addMembership(ana.id, inst.institutionId, 'teacher');

    const candidates = await as(inst.admin).get(`${base(inst.institutionId)}/admin-candidates`);
    expect(candidates.body.candidates.map((c: { userId: number }) => c.userId)).toEqual(
      expect.arrayContaining([ana.id, inst.admin.id]),
    );

    const res = await as(inst.admin).post(`${base(inst.institutionId)}/admins`, { userId: ana.id, areaId: inst.areaId });
    expect(res.status).toBe(201);
    expect(res.body.admin).toEqual({
      membershipId: expect.any(Number),
      userId: ana.id,
      name: 'Ana Torres',
      areaId: inst.areaId,
      areaName: 'Odontología',
    });
    expect(await membership(res.body.admin.membershipId)).toEqual({
      role: 'area_admin',
      status: 'active',
      area_id: inst.areaId,
      approved_by: inst.admin.id,
    });
    const notes = await ctx.pool.query(`SELECT type, title, body FROM notification WHERE user_id = $1`, [ana.id]);
    expect(notes.rows).toEqual([
      {
        type: 'membership_update',
        title: 'Nuevo rol de administrador',
        body: `Ahora administras el área Odontología en ${inst.name}.`,
      },
    ]);
    expect(await auditRows(inst.institutionId, 'admin_assigned')).toHaveLength(1);

    const again = await as(inst.admin).post(`${base(inst.institutionId)}/admins`, { userId: ana.id, areaId: inst.areaId });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('ALREADY_ADMIN');
  });

  it('names an institution admin (6a) and refuses people who are not active members', async () => {
    const inst = await insertInstitution();
    const luis = await signUpComplete(ctx);
    await addMembership(luis.id, inst.institutionId, 'student');
    const res = await as(inst.admin).post(`${base(inst.institutionId)}/admins`, { userId: luis.id });
    expect(res.status).toBe(201);
    expect(await membership(res.body.admin.membershipId)).toMatchObject({ role: 'institution_admin', status: 'active', area_id: null });

    const stranger = await signUpComplete(ctx);
    const refused = await as(inst.admin).post(`${base(inst.institutionId)}/admins`, { userId: stranger.id });
    expect(refused.status).toBe(404);
    expect(refused.body.error).toMatchObject({
      code: 'MEMBER_NOT_FOUND',
      message: 'No encontramos a esa persona en la institución.',
    });
  });

  it('the last active institution admin cannot drop the role (tr_keep_one_institution_admin, CU-34 7a)', async () => {
    const inst = await insertInstitution();
    const res = await as(inst.admin).delete(`${base(inst.institutionId)}/admins/${inst.adminMembershipId}`);
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({
      code: 'LAST_ADMIN',
      message: 'La institución siempre conserva al menos un administrador: el último no puede quitarse el rol.',
    });
    expect(await membership(inst.adminMembershipId)).toMatchObject({ status: 'active' });
    expect(await auditRows(inst.institutionId)).toEqual([]);
  });

  it('removes an admin role when another institution admin remains, and audits it', async () => {
    const inst = await insertInstitution();
    const second = await signUpComplete(ctx);
    const secondId = await addMembership(second.id, inst.institutionId, 'institution_admin');
    const res = await as(inst.admin).delete(`${base(inst.institutionId)}/admins/${secondId}`);
    expect(res.status).toBe(204);
    expect(await membership(secondId)).toMatchObject({ status: 'removed' });
    expect(await auditRows(inst.institutionId, 'admin_removed')).toEqual([
      expect.objectContaining({ record_id: String(secondId), new_value: JSON.stringify({ status: 'removed', name: 'Ana Sofía Torres Díaz' }) }),
    ]);
  });

  it('changes the join mode and expiry (RF-63), regenerates the code and audits both', async () => {
    const inst = await insertInstitution();
    const changed = await as(inst.admin).patch(`${base(inst.institutionId)}/join`, {
      joinMode: 'roster',
      codeExpiresOn: '2099-12-31',
    });
    expect(changed.status).toBe(200);
    expect(changed.body.join).toMatchObject({ code: inst.code, joinMode: 'roster', codeExpiresOn: '2099-12-31', codeExpired: false });
    const stored = await ctx.pool.query(
      `SELECT join_mode, to_char(code_expires_at, 'YYYY-MM-DD HH24:MI') AS expires FROM institution WHERE institution_id = $1`,
      [inst.institutionId],
    );
    expect(stored.rows[0]).toEqual({ join_mode: 'roster', expires: '2100-01-01 00:00' });

    const past = await as(inst.admin).patch(`${base(inst.institutionId)}/join`, { codeExpiresOn: '2020-01-01' });
    expect(past.status).toBe(400);
    expect(past.body.error.fields.codeExpiresOn).toBe('La fecha de vencimiento debe ser hoy o una fecha futura.');

    const regenerated = await as(inst.admin).post(`${base(inst.institutionId)}/join/code`);
    expect(regenerated.status).toBe(200);
    expect(regenerated.body.join.code).toMatch(/^[2-9A-HJ-NP-Z]{8}$/);
    expect(regenerated.body.join.code).not.toBe(inst.code);
    expect((await auditRows(inst.institutionId)).map((r) => r.action)).toEqual([
      'join_settings_changed',
      'join_code_regenerated',
    ]);
  });
});

describe('Usuarios (screen 36)', () => {
  it('searches members by name, email or cédula and filters by role and status', async () => {
    const inst = await insertInstitution();
    const maria = await signUpComplete(ctx, { firstNames: 'María', lastNames: 'Hernández', nationalId: 'V-15000111' });
    const mariaId = await addMembership(maria.id, inst.institutionId, 'teacher');
    const tomas = await signUpComplete(ctx, { firstNames: 'Tomás', lastNames: 'Vera' });
    await addMembership(tomas.id, inst.institutionId, 'student', 'removed');

    const byName = await as(inst.admin).get(`${base(inst.institutionId)}/members?q=hernández`);
    expect(byName.status).toBe(200);
    expect(byName.body.members).toEqual([
      {
        membershipId: mariaId,
        userId: maria.id,
        name: 'María Hernández',
        email: maria.email,
        nationalId: 'V-15000111',
        role: 'teacher',
        status: 'active',
        areaId: null,
        areaName: null,
        emailEditable: false,
      },
    ]);
    const byId = await as(inst.admin).get(`${base(inst.institutionId)}/members?q=15000111`);
    expect(byId.body.members.map((m: { userId: number }) => m.userId)).toEqual([maria.id]);
    for (const typed of ['V-15.000.111', 'v15000111', '15.000.111', '15.000']) {
      const found = await as(inst.admin).get(`${base(inst.institutionId)}/members?q=${typed}`);
      expect(found.body.members.map((m: { userId: number }) => m.userId)).toEqual([maria.id]);
    }
    for (const typed of ['V-99.999.999', '..', '- -']) {
      const none = await as(inst.admin).get(`${base(inst.institutionId)}/members?q=${encodeURIComponent(typed)}`);
      expect(none.body.members).toEqual([]);
    }
    const removed = await as(inst.admin).get(`${base(inst.institutionId)}/members?status=removed&role=student`);
    expect(removed.body.members.map((m: { userId: number }) => m.userId)).toEqual([tomas.id]);
  });

  it('lists pending requests with the roster mark and approves them in bulk: status, notice and one audit row each', async () => {
    const inst = await insertInstitution();
    const jose = await signUpComplete(ctx, { firstNames: 'José', lastNames: 'Ramírez' });
    const joseId = await addMembership(jose.id, inst.institutionId, 'teacher', 'pending');
    const listed = await signUpComplete(ctx);
    const listedId = await addMembership(listed.id, inst.institutionId, 'teacher', 'pending');
    await addMembership(listed.id, inst.institutionId, 'student', 'invited');

    const list = await as(inst.admin).get(`${base(inst.institutionId)}/requests`);
    expect(list.status).toBe(200);
    expect(list.body.requests).toEqual([
      expect.objectContaining({ membershipId: joseId, name: 'José Ramírez', role: 'teacher', inRoster: false }),
      expect.objectContaining({ membershipId: listedId, role: 'teacher', inRoster: true }),
    ]);

    const res = await as(inst.admin).post(`${base(inst.institutionId)}/requests/decide`, {
      membershipIds: [joseId, listedId],
      decision: 'approve',
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ updated: 2 });
    expect(await membership(joseId)).toMatchObject({ status: 'active', approved_by: inst.admin.id });
    const note = await ctx.pool.query(`SELECT type, title, body FROM notification WHERE user_id = $1`, [jose.id]);
    expect(note.rows).toEqual([
      {
        type: 'membership_update',
        title: 'Solicitud aprobada',
        body: `Tu solicitud para unirte a ${inst.name} como profesor fue aprobada.`,
      },
    ]);
    expect(await auditRows(inst.institutionId, 'membership_approved')).toHaveLength(2);
  });

  it('rejects a request; a request that is no longer pending makes the whole batch fail (404) and changes nothing', async () => {
    const inst = await insertInstitution();
    const a = await signUpComplete(ctx);
    const aId = await addMembership(a.id, inst.institutionId, 'student', 'pending');
    const b = await signUpComplete(ctx);
    const bId = await addMembership(b.id, inst.institutionId, 'student', 'active');

    const mixed = await as(inst.admin).post(`${base(inst.institutionId)}/requests/decide`, {
      membershipIds: [aId, bId],
      decision: 'reject',
    });
    expect(mixed.status).toBe(404);
    expect(mixed.body.error.code).toBe('REQUEST_NOT_FOUND');
    expect(await membership(aId)).toMatchObject({ status: 'pending' });

    const res = await as(inst.admin).post(`${base(inst.institutionId)}/requests/decide`, { membershipIds: [aId], decision: 'reject' });
    expect(res.body).toEqual({ updated: 1 });
    expect(await membership(aId)).toMatchObject({ status: 'rejected' });
    expect(await auditRows(inst.institutionId, 'membership_rejected')).toHaveLength(1);
  });

  it('an area admin sees and decides only the requests that name its area', async () => {
    const inst = await insertInstitution();
    const areaAdmin = await signUpComplete(ctx);
    await addMembership(areaAdmin.id, inst.institutionId, 'area_admin', 'active', inst.areaId);
    const otherArea = await insertArea(inst.institutionId, 'Medicina');
    const mine = await signUpComplete(ctx);
    const mineId = await addMembership(mine.id, inst.institutionId, 'area_admin', 'pending', inst.areaId);
    const notMine = await signUpComplete(ctx);
    const notMineId = await addMembership(notMine.id, inst.institutionId, 'area_admin', 'pending', otherArea);
    const institutionWide = await signUpComplete(ctx);
    const wideId = await addMembership(institutionWide.id, inst.institutionId, 'teacher', 'pending');

    const list = await as(areaAdmin).get(`${base(inst.institutionId)}/requests`);
    expect(list.status).toBe(200);
    expect(list.body.requests.map((r: { membershipId: number }) => r.membershipId)).toEqual([mineId]);

    const refused = await as(areaAdmin).post(`${base(inst.institutionId)}/requests/decide`, {
      membershipIds: [wideId],
      decision: 'approve',
    });
    expect(refused.status).toBe(404);
    expect(await membership(wideId)).toMatchObject({ status: 'pending' });

    const ok = await as(areaAdmin).post(`${base(inst.institutionId)}/requests/decide`, { membershipIds: [mineId], decision: 'approve' });
    expect(ok.body).toEqual({ updated: 1 });
    expect(await membership(notMineId)).toMatchObject({ status: 'pending' });
  });

  it('changes a role, removes and reinstates a member, each audited', async () => {
    const inst = await insertInstitution();
    const luis = await signUpComplete(ctx, { firstNames: 'Luis', lastNames: 'Pérez' });
    const luisId = await addMembership(luis.id, inst.institutionId, 'student');
    const P = base(inst.institutionId);

    const role = await as(inst.admin).patch(`${P}/members/${luisId}/role`, { role: 'teacher' });
    expect(role.status).toBe(200);
    expect(role.body.member).toMatchObject({ membershipId: luisId, role: 'teacher', status: 'active' });
    const removed = await as(inst.admin).post(`${P}/members/${luisId}/remove`);
    expect(removed.body.member.status).toBe('removed');
    const again = await as(inst.admin).post(`${P}/members/${luisId}/reinstate`);
    expect(again.body.member.status).toBe('active');
    expect(await membership(luisId)).toMatchObject({ role: 'teacher', status: 'active', approved_by: inst.admin.id });
    expect((await auditRows(inst.institutionId)).map((r) => [r.action, r.old_value, r.new_value])).toEqual([
      ['role_changed', JSON.stringify({ role: 'student' }), JSON.stringify({ role: 'teacher', name: 'Luis Pérez' })],
      ['membership_removed', JSON.stringify({ status: 'active' }), JSON.stringify({ status: 'removed', name: 'Luis Pérez' })],
      ['membership_reinstated', JSON.stringify({ status: 'removed' }), JSON.stringify({ status: 'active', name: 'Luis Pérez' })],
    ]);

    const notRemoved = await as(inst.admin).post(`${P}/members/${luisId}/reinstate`);
    expect(notRemoved.status).toBe(409);
    expect(notRemoved.body.error.code).toBe('NOT_REMOVED');
  });

  it('removing the last institution admin membership answers 409 LAST_ADMIN', async () => {
    const inst = await insertInstitution();
    const res = await as(inst.admin).post(`${base(inst.institutionId)}/members/${inst.adminMembershipId}/remove`);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('LAST_ADMIN');
    expect(await membership(inst.adminMembershipId)).toMatchObject({ status: 'active' });
  });

  it('a membership of another institution is 404 MEMBER_NOT_FOUND', async () => {
    const inst = await insertInstitution();
    const other = await insertInstitution();
    const res = await as(inst.admin).post(`${base(inst.institutionId)}/members/${other.adminMembershipId}/remove`);
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('MEMBER_NOT_FOUND');
    expect(await membership(other.adminMembershipId)).toMatchObject({ status: 'active' });
  });

  it('8a: corrects the email of a preloaded roster person, never of a verified account', async () => {
    const inst = await insertInstitution();
    const { rows } = await ctx.pool.query(
      `INSERT INTO app_user (national_id, first_names, last_names, email) VALUES ('V-30555700', 'Daniela', 'Suárez', 'daniela.vieja@gmail.com') RETURNING user_id`,
    );
    const daniela = rows[0].user_id as number;
    await addMembership(daniela, inst.institutionId, 'student', 'invited');
    const P = base(inst.institutionId);

    const res = await as(inst.admin).patch(`${P}/users/${daniela}/email`, { email: ' Daniela.Suarez.Nueva@gmail.com ' });
    expect(res.status).toBe(200);
    expect(res.body.user).toEqual({ userId: daniela, email: 'daniela.suarez.nueva@gmail.com' });
    const stored = await ctx.pool.query(`SELECT email FROM app_user WHERE user_id = $1`, [daniela]);
    expect(stored.rows[0].email).toBe('daniela.suarez.nueva@gmail.com');
    expect(await auditRows(inst.institutionId, 'email_corrected')).toEqual([
      expect.objectContaining({
        old_value: JSON.stringify({ email: 'daniela.vieja@gmail.com' }),
        new_value: JSON.stringify({ email: 'daniela.suarez.nueva@gmail.com' }),
      }),
    ]);

    const verified = await signUpComplete(ctx);
    await addMembership(verified.id, inst.institutionId, 'student');
    const locked = await as(inst.admin).patch(`${P}/users/${verified.id}/email`, { email: 'otro@gmail.com' });
    expect(locked.status).toBe(409);
    expect(locked.body.error.code).toBe('EMAIL_LOCKED');

    const taken = await as(inst.admin).patch(`${P}/users/${daniela}/email`, { email: verified.email });
    expect(taken.status).toBe(409);
    expect(taken.body.error.code).toBe('EMAIL_TAKEN');
  });
});

describe('roster CSV import (screen 36, docs/06_importacion_csv.md)', () => {
  const template = (prefix: string, sectionCode = '') =>
    [
      'cedula;nombres;apellidos;correo;rol;seccion',
      `V-30.555.${prefix}1;Daniela;Suárez;daniela.${prefix}@gmail.com;estudiante;${sectionCode}`,
      `V-20000${prefix}2;Luis Alberto;Pérez Gil;luis.${prefix}@gmail.com;;`,
      `V-14222${prefix}3;Gabriel;Rivas;gabriel.${prefix}@gmail.com;profesor;`,
    ].join('\n');

  const send = (inst: { institutionId: number; admin: Person }, kind: 'preview' | 'import', csv: string, fileName?: string) =>
    request(app)
      .post(`${base(inst.institutionId)}/roster/${kind}${fileName ? `?fileName=${encodeURIComponent(fileName)}` : ''}`)
      .set('Authorization', `Bearer ${inst.admin.accessToken}`)
      .set('Content-Type', 'text/csv')
      .send(csv);

  it('previews the rows with their outcome and writes nothing', async () => {
    const inst = await insertInstitution();
    const res = await send(inst, 'preview', template('71'));
    expect(res.status).toBe(200);
    expect(res.body.roster).toMatchObject({ totalRows: 3, created: 3, loaded: 3, errorCount: 0 });
    expect(res.body.roster.rows[0]).toEqual({
      line: 2,
      nationalId: 'V-30555711',
      firstNames: 'Daniela',
      lastNames: 'Suárez',
      email: 'daniela.71@gmail.com',
      role: 'student',
      section: null,
      outcome: 'created',
      error: null,
    });
    expect(res.body.roster.rows[2]).toMatchObject({ role: 'teacher' });
    const { rowCount } = await ctx.pool.query(`SELECT 1 FROM app_user WHERE email LIKE '%.71@gmail.com'`);
    expect(rowCount).toBe(0);
    expect(await auditRows(inst.institutionId)).toEqual([]);
  });

  it('imports: preloaded accounts without password, invited memberships and enrollments, one audit row', async () => {
    const inst = await insertInstitution();
    const section = await insertSection(inst.institutionId, inst.areaId);
    const res = await send(inst, 'import', template('72', section), 'inscritos_SI3_2026-II.csv');
    expect(res.status).toBe(200);
    expect(res.body.roster).toMatchObject({ fileName: 'inscritos_SI3_2026-II.csv', totalRows: 3, created: 3, loaded: 3, errorCount: 0, rows: [] });

    const users = await ctx.pool.query(
      `SELECT u.national_id, u.password_hash, u.email_verified_at, m.role, m.status
         FROM app_user u JOIN membership m ON m.user_id = u.user_id AND m.institution_id = $1
        WHERE u.email LIKE '%.72@gmail.com' ORDER BY u.national_id`,
      [inst.institutionId],
    );
    expect(users.rows).toEqual([
      { national_id: 'V-14222723', password_hash: null, email_verified_at: null, role: 'teacher', status: 'invited' },
      { national_id: 'V-20000722', password_hash: null, email_verified_at: null, role: 'student', status: 'invited' },
      { national_id: 'V-30555721', password_hash: null, email_verified_at: null, role: 'student', status: 'invited' },
    ]);
    const enrollment = await ctx.pool.query(
      `SELECT e.status FROM enrollment e JOIN section s ON s.section_id = e.section_id JOIN app_user u ON u.user_id = e.student_id
        WHERE s.join_code = $1 AND u.email = 'daniela.72@gmail.com'`,
      [section],
    );
    expect(enrollment.rows).toEqual([{ status: 'invited' }]);
    const logged = await auditRows(inst.institutionId, 'roster_imported');
    expect(logged).toHaveLength(1);
    expect(JSON.parse(logged[0].new_value)).toEqual({
      fileName: 'inscritos_SI3_2026-II.csv',
      totalRows: 3,
      created: 3,
      loaded: 3,
      errors: [],
    });

    const last = await as(inst.admin).get(`${base(inst.institutionId)}/roster/last-import`);
    expect(last.body.lastImport).toMatchObject({ fileName: 'inscritos_SI3_2026-II.csv', created: 3, loaded: 3, errors: [] });
    expect(last.body.lastImport.occurredAt).toMatch(UTC_MOMENT);
    expect(Math.abs(Date.now() - Date.parse(last.body.lastImport.occurredAt))).toBeLessThan(60_000);
  });

  it('the enrollment date is when the list let the person in, not when they asked; someone already in keeps theirs', async () => {
    const inst = await insertInstitution();
    const code = await insertSection(inst.institutionId, inst.areaId);
    const people = [
      { nationalId: 'V-11111781', before: 'pending' },
      { nationalId: 'V-11111782', before: 'active' },
    ];
    const lines = ['cedula,nombres,apellidos,correo,rol,seccion'];
    for (const { nationalId, before } of people) {
      const person = await signUpComplete(ctx, { nationalId });
      await ctx.pool.query(
        `INSERT INTO enrollment (section_id, student_id, status, enrolled_at)
         SELECT s.section_id, u.user_id, $3, '2026-09-10 08:00' FROM section s, app_user u WHERE s.join_code = $1 AND u.email = $2`,
        [code, person.email, before],
      );
      lines.push(`${nationalId},Ana,Ríos,${person.email},estudiante,${code}`);
    }
    const res = await send(inst, 'import', lines.join('\n'));
    expect(res.body.roster).toMatchObject({ loaded: 2, errorCount: 0 });
    const { rows } = await ctx.pool.query(
      `SELECT u.national_id, e.status, e.enrolled_at > LOCALTIMESTAMP - INTERVAL '1 minute' AS now
         FROM enrollment e JOIN section s ON s.section_id = e.section_id JOIN app_user u ON u.user_id = e.student_id
        WHERE s.join_code = $1 ORDER BY u.national_id`,
      [code],
    );
    expect(rows).toEqual([
      { national_id: 'V-11111781', status: 'active', now: true },
      { national_id: 'V-11111782', status: 'active', now: false },
    ]);
  });

  it('marks row errors with their reason and loads only the valid rows', async () => {
    const inst = await insertInstitution();
    const holder = await signUpComplete(ctx, { nationalId: 'V-11111173' });
    const verified = await signUpComplete(ctx, { nationalId: 'V-11111174' });
    const csv = [
      'cedula,nombres,apellidos,correo,rol',
      `V-11111173,Ana,Ríos,distinto.73@gmail.com,estudiante`,
      `V-11111174,Eva,Luna,${verified.email},profesor`,
      `V-11111175,Juan,,juan.73@gmail.com,`,
      `V-11111176,Rosa,Paz,no-es-correo,`,
      `V-11111177,Leo,Mar,leo.73@gmail.com,director`,
      `V-11111178,Ada,Sol,ada.73@gmail.com,`,
      `V-11111178,Ada,Sol,ada2.73@gmail.com,`,
    ].join('\r\n');
    const res = await send(inst, 'import', csv);
    expect(res.status).toBe(200);
    expect(res.body.roster).toMatchObject({ totalRows: 7, created: 1, loaded: 2, errorCount: 5 });
    expect(res.body.roster.rows.map((r: { line: number; error: string }) => [r.line, r.error])).toEqual([
      [2, 'la cédula ya está registrada con otro correo'],
      [4, 'faltan los apellidos'],
      [5, 'correo no válido'],
      [6, 'rol no válido'],
      [8, 'cédula repetida en el archivo'],
    ]);
    // An existing verified account with that cédula and email is reused and becomes an active teacher (no confirmation).
    const teacher = await ctx.pool.query(
      `SELECT status FROM membership WHERE user_id = $1 AND institution_id = $2 AND role = 'teacher'`,
      [verified.id, inst.institutionId],
    );
    expect(teacher.rows).toEqual([{ status: 'active' }]);
    const untouched = await ctx.pool.query(`SELECT email FROM app_user WHERE user_id = $1`, [holder.id]);
    expect(untouched.rows[0].email).toBe(holder.email);
  });

  it('refuses a file without the required columns or with more than 2000 rows', async () => {
    const inst = await insertInstitution();
    const noColumns = await send(inst, 'preview', 'cedula;nombres\nV-1;A');
    expect(noColumns.status).toBe(400);
    expect(noColumns.body.error).toMatchObject({ code: 'ROSTER_COLUMNS', message: 'Al archivo le faltan columnas: apellidos, correo.' });

    const rows = Array.from({ length: 2001 }, (_, i) => `V-${40000000 + i};N;A;p${i}@x.com;;`);
    const big = await send(inst, 'preview', ['cedula;nombres;apellidos;correo;rol;seccion', ...rows].join('\n'));
    expect(big.status).toBe(400);
    expect(big.body.error.code).toBe('ROSTER_TOO_LARGE');
  });

  it('is only for institution admins', async () => {
    const inst = await insertInstitution();
    const areaAdmin = await signUpComplete(ctx);
    await addMembership(areaAdmin.id, inst.institutionId, 'area_admin', 'active', inst.areaId);
    const res = await send({ institutionId: inst.institutionId, admin: areaAdmin }, 'import', template('79'));
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('ROLE_REQUIRED');
  });
});

describe('Moderación y bitácora (screen 37)', () => {
  async function reportedDeck(inst: { institutionId: number; areaId: number }, reports: number) {
    const author = await signUpComplete(ctx, { firstNames: 'Carla', lastNames: 'Rojas' });
    const subject = await ctx.pool.query(
      `INSERT INTO subject (area_id, code, name) VALUES ($1, $2, 'Física I') RETURNING subject_id`,
      [inst.areaId, `FI${codeCounter++}`],
    );
    const deck = await ctx.pool.query(
      `INSERT INTO deck (author_id, subject_id, name, visibility) VALUES ($1, $2, 'Física I – fórmulas', 'institution') RETURNING deck_id`,
      [author.id, subject.rows[0].subject_id],
    );
    const deckId = deck.rows[0].deck_id as number;
    const card = await ctx.pool.query(
      `INSERT INTO card (deck_id, front, back) VALUES ($1, 'F = ?', 'm·a') RETURNING card_id`,
      [deckId],
    );
    const cardId = card.rows[0].card_id as number;
    for (let i = 0; i < reports; i += 1) {
      const reporter = await signUpComplete(ctx);
      await ctx.pool.query(`INSERT INTO error_report (card_id, reporter_id, reason) VALUES ($1, $2, 'inappropriate')`, [
        cardId,
        reporter.id,
      ]);
    }
    return { deckId, cardId };
  }

  it('lists reported public decks and cards of the institution only', async () => {
    const inst = await insertInstitution();
    const other = await insertInstitution();
    const { deckId, cardId } = await reportedDeck(inst, 3);
    await reportedDeck(other, 1);

    const res = await as(inst.admin).get(`${base(inst.institutionId)}/moderation`);
    expect(res.status).toBe(200);
    expect(res.body.decks).toEqual([
      {
        deckId,
        name: 'Física I – fórmulas',
        visibility: 'institution',
        authorName: 'Carla Rojas',
        cardCount: 1,
        studentCount: 0,
        reportCount: 3,
        isHidden: false,
      },
    ]);
    expect(res.body.cards).toEqual([
      {
        cardId,
        deckId,
        deckName: 'Física I – fórmulas',
        type: 'basic',
        front: 'F = ?',
        back: 'm·a',
        imageId: null,
        zones: [],
        reportCount: 3,
        reports: Array(3).fill({ description: null, reportedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), daysAgo: 0 }),
        isHidden: false,
      },
    ]);
  });

  it('gives the comment and the day of each report, newest first, and never who sent it', async () => {
    const inst = await insertInstitution();
    const { deckId, cardId } = await reportedDeck(inst, 1);
    const reporter = await signUpComplete(ctx, { firstNames: 'Wilfredo', lastNames: 'Quintanilla' });
    const report = (reason: string, description: string, at: string) =>
      ctx.pool.query(`INSERT INTO error_report (card_id, reporter_id, reason, description, reported_at) VALUES ($1, $2, $3, $4, ${at})`, [
        cardId, reporter.id, reason, description,
      ]);
    // 2 in the morning in UTC is still the day before where the students are; the clock of that phone was ahead.
    await report('inappropriate', 'Se burla de un compañero', "(CURRENT_DATE - 3) + TIME '02:00'");
    await report('inappropriate', 'Tiene un insulto', "LOCALTIMESTAMP + INTERVAL '5 days'");
    await report('wrong_answer', 'Falta la unidad', 'LOCALTIMESTAMP'); // that one is for its author
    const P = base(inst.institutionId);
    const list = await as(inst.admin).get(`${P}/moderation`);
    const reports = list.body.cards[0].reports;
    expect(reports.map((r: { description: string | null }) => r.description)).toEqual(['Tiene un insulto', 'Se burla de un compañero', null]);
    expect(reports[0].daysAgo).toBe(0);
    const day = await ctx.pool.query(`SELECT to_char(CURRENT_DATE - 4, 'YYYY-MM-DD') AS day`);
    expect(reports[1].reportedAt).toBe(day.rows[0].day);
    const deck = await as(inst.admin).get(`${P}/moderation/decks/${deckId}`);
    expect(deck.body.cards[0].reports).toEqual(reports);
    for (const res of [list, deck]) {
      expect(JSON.stringify(res.body)).not.toMatch(/Wilfredo|Quintanilla|reporter/i);
      for (const r of res.body.cards[0].reports) expect(Object.keys(r).sort()).toEqual(['daysAgo', 'description', 'reportedAt']);
    }
  });

  it('opens a deck of the list to read it: all its cards by pages, with their answer and which are hidden', async () => {
    const inst = await insertInstitution();
    const { deckId, cardId } = await reportedDeck(inst, 1);
    const add = async (front: string, type = 'basic') =>
      (await ctx.pool.query(`INSERT INTO card (deck_id, type, front, back) VALUES ($1, $2, $3, 'ok') RETURNING card_id`, [deckId, type, front])).rows[0]
        .card_id as number;
    const quiz = await add('¿Unidad de la fuerza?');
    await ctx.pool.query(`INSERT INTO card_option (card_id, text, is_correct) VALUES ($1, 'Newton', TRUE), ($1, 'Joule', FALSE)`, [quiz]);
    const deleted = await add('Borrada por su autor');
    await ctx.pool.query('UPDATE card SET is_active = FALSE WHERE card_id = $1', [deleted]);
    const P = base(inst.institutionId);
    await as(inst.admin).post(`${P}/moderation/cards/${cardId}/hide`);

    const first = await as(inst.admin).get(`${P}/moderation/decks/${deckId}?limit=1`);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({
      deck: { deckId, name: 'Física I – fórmulas' },
      cards: [{ cardId, front: 'F = ?', back: 'm·a', unit: null, options: [], isHidden: true, reports: [{ daysAgo: 0 }] }],
      nextAfter: cardId,
    });
    const next = await as(inst.admin).get(`${P}/moderation/decks/${deckId}?limit=1&after=${cardId}`);
    expect(next.body).toMatchObject({ cards: [{ cardId: quiz, isHidden: false, reports: [] }], nextAfter: null });
    expect(next.body.cards[0].options).toMatchObject([{ text: 'Newton', isCorrect: true }, { text: 'Joule', isCorrect: false }]);
    expect((await as(inst.admin).get(`${P}/moderation/decks/${deckId}?limit=0`)).status).toBe(400);
  });

  it('does not open a deck that nobody reported, a private or deleted one, or one of another institution', async () => {
    const inst = await insertInstitution();
    const P = base(inst.institutionId);
    const clean = await reportedDeck(inst, 0);
    const kept = await reportedDeck(inst, 1);
    await as(inst.admin).post(`${P}/moderation/decks/${kept.deckId}/keep`);
    const secret = await reportedDeck(inst, 1);
    await ctx.pool.query(`UPDATE deck SET visibility = 'private' WHERE deck_id = $1`, [secret.deckId]);
    const deleted = await reportedDeck(inst, 1);
    await ctx.pool.query('UPDATE deck SET is_deleted = TRUE WHERE deck_id = $1', [deleted.deckId]);
    const foreign = await reportedDeck(await insertInstitution(), 1);
    for (const { deckId } of [clean, kept, secret, deleted, foreign]) {
      const res = await as(inst.admin).get(`${P}/moderation/decks/${deckId}`);
      expect([res.status, res.body.error?.code]).toEqual([404, 'DECK_NOT_FOUND']);
    }
    expect((await as(inst.admin).get(`${P}/moderation/decks/x`)).status).toBe(404);
  });

  it('is only for the administrators of the institution: not of an area, nor its teachers', async () => {
    const inst = await insertInstitution();
    const { deckId, cardId } = await reportedDeck(inst, 1);
    const areaAdmin = await signUpComplete(ctx);
    await addMembership(areaAdmin.id, inst.institutionId, 'area_admin', 'active', inst.areaId);
    const teacher = await signUpComplete(ctx);
    await addMembership(teacher.id, inst.institutionId, 'teacher');
    const foreign = (await insertInstitution()).admin;
    const P = base(inst.institutionId);
    for (const who of [areaAdmin, teacher, foreign]) {
      for (const path of ['moderation', `moderation/decks/${deckId}`, 'audit']) expect((await as(who).get(`${P}/${path}`)).status).toBe(403);
      expect((await as(who).post(`${P}/moderation/cards/${cardId}/keep`)).status).toBe(403);
    }
  });

  it('keeps a reported card: its reports are dismissed, whoever sent them is told and the log says it', async () => {
    const inst = await insertInstitution();
    const { deckId, cardId } = await reportedDeck(inst, 2);
    const P = base(inst.institutionId);
    const res = await as(inst.admin).post(`${P}/moderation/cards/${cardId}/keep`);
    expect([res.status, res.body.card]).toEqual([200, { cardId, isHidden: false }]);
    expect((await as(inst.admin).get(`${P}/moderation`)).body).toEqual({ decks: [], cards: [] });
    const { rows } = await ctx.pool.query('SELECT status, reviewer_id FROM error_report WHERE card_id = $1', [cardId]);
    expect(rows).toEqual(Array(2).fill({ status: 'dismissed', reviewer_id: inst.admin.id }));
    const { body } = await as(inst.admin).get(`${P}/audit?action=card_report_dismissed`);
    expect(body.entries).toMatchObject([{ recordId: String(cardId), target: { deck: 'Física I – fórmulas' } }]);
    // It is not taken for the copy that a question keeps (asked-cards.ts), so it can still be moderated.
    expect((await as(inst.admin).post(`${P}/moderation/cards/${cardId}/hide`)).status).toBe(200);

    const foreign = await reportedDeck(await insertInstitution(), 1);
    expect((await as(inst.admin).post(`${P}/moderation/cards/${foreign.cardId}/keep`)).status).toBe(404);
    expect(deckId).not.toBe(foreign.deckId);
  });

  it('counts the students of the sections that have the deck assigned, once each', async () => {
    const inst = await insertInstitution();
    const { deckId } = await reportedDeck(inst, 1);
    const [added, both, twice, left] = [await signUpComplete(ctx), await signUpComplete(ctx), await signUpComplete(ctx), await signUpComplete(ctx)];
    const codes = [await insertSection(inst.institutionId, inst.areaId), await insertSection(inst.institutionId, inst.areaId)];
    for (const code of codes) {
      await ctx.pool.query(`INSERT INTO deck_assignment (deck_id, section_id) SELECT $1, section_id FROM section WHERE join_code = $2`, [deckId, code]);
    }
    const enroll = (code: string, userId: number, status: string) =>
      ctx.pool.query(
        `INSERT INTO enrollment (section_id, student_id, status, ended_at)
         SELECT section_id, $2, $3::varchar, CASE WHEN $3::varchar = 'left' THEN LOCALTIMESTAMP END FROM section WHERE join_code = $1`,
        [code, userId, status],
      );
    await enroll(codes[0], both.id, 'active');
    await enroll(codes[0], twice.id, 'active');
    await enroll(codes[1], twice.id, 'active');
    await enroll(codes[0], left.id, 'left');
    await ctx.pool.query(`INSERT INTO deck_subscription (student_id, deck_id) VALUES ($1, $3), ($2, $3)`, [added.id, both.id, deckId]);
    const res = await as(inst.admin).get(`${base(inst.institutionId)}/moderation`);
    expect(res.body.decks).toEqual([expect.objectContaining({ deckId, studentCount: 3 })]);
  });

  it('hides and restores a deck (RF-49): is_hidden, reports closed, audit rows', async () => {
    const inst = await insertInstitution();
    const { deckId } = await reportedDeck(inst, 2);
    const P = base(inst.institutionId);
    const hidden = await as(inst.admin).post(`${P}/moderation/decks/${deckId}/hide`);
    expect(hidden.status).toBe(200);
    expect(hidden.body.deck).toEqual({ deckId, isHidden: true });
    const deck = await ctx.pool.query(`SELECT is_hidden FROM deck WHERE deck_id = $1`, [deckId]);
    expect(deck.rows[0].is_hidden).toBe(true);
    const reports = await ctx.pool.query(
      `SELECT DISTINCT r.status, r.reviewer_id FROM error_report r JOIN card c ON c.card_id = r.card_id WHERE c.deck_id = $1`,
      [deckId],
    );
    expect(reports.rows).toEqual([{ status: 'fixed', reviewer_id: inst.admin.id }]);

    const restored = await as(inst.admin).post(`${P}/moderation/decks/${deckId}/restore`);
    expect(restored.body.deck).toEqual({ deckId, isHidden: false });
    expect((await auditRows(inst.institutionId)).map((r) => r.action)).toEqual(['deck_hidden', 'deck_restored']);
  });

  it('"Mantener" dismisses the reports and keeps the deck public', async () => {
    const inst = await insertInstitution();
    const { deckId } = await reportedDeck(inst, 1);
    const res = await as(inst.admin).post(`${base(inst.institutionId)}/moderation/decks/${deckId}/keep`);
    expect(res.body.deck).toEqual({ deckId, isHidden: false });
    const reports = await ctx.pool.query(
      `SELECT r.status FROM error_report r JOIN card c ON c.card_id = r.card_id WHERE c.deck_id = $1`,
      [deckId],
    );
    expect(reports.rows).toEqual([{ status: 'dismissed' }]);
    expect((await as(inst.admin).get(`${base(inst.institutionId)}/moderation`)).body.decks).toEqual([]);
    expect(await auditRows(inst.institutionId, 'deck_kept')).toHaveLength(1);
  });

  it('hides and restores a reported card', async () => {
    const inst = await insertInstitution();
    const { cardId } = await reportedDeck(inst, 1);
    const P = base(inst.institutionId);
    expect((await as(inst.admin).post(`${P}/moderation/cards/${cardId}/hide`)).body.card).toEqual({ cardId, isHidden: true });
    expect((await ctx.pool.query(`SELECT is_active FROM card WHERE card_id = $1`, [cardId])).rows[0].is_active).toBe(false);
    expect((await as(inst.admin).get(`${P}/moderation`)).body.cards).toEqual([expect.objectContaining({ cardId, isHidden: true })]);
    expect((await as(inst.admin).post(`${P}/moderation/cards/${cardId}/restore`)).body.card).toEqual({ cardId, isHidden: false });
    expect((await auditRows(inst.institutionId)).map((r) => r.action)).toEqual(['card_hidden', 'card_restored']);
  });

  it('a deck of another institution is 404 DECK_NOT_FOUND and is not touched', async () => {
    const inst = await insertInstitution();
    const other = await insertInstitution();
    const { deckId } = await reportedDeck(other, 1);
    const res = await as(inst.admin).post(`${base(inst.institutionId)}/moderation/decks/${deckId}/hide`);
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('DECK_NOT_FOUND');
    expect((await ctx.pool.query(`SELECT is_hidden FROM deck WHERE deck_id = $1`, [deckId])).rows[0].is_hidden).toBe(false);
  });

  it('queries the audit log of the institution with filters and a cursor (RF-54)', async () => {
    const inst = await insertInstitution();
    const P = base(inst.institutionId);
    await as(inst.admin).post(`${P}/areas`, { name: 'Medicina' });
    await as(inst.admin).post(`${P}/areas`, { name: 'Derecho' });
    await as(inst.admin).post(`${P}/join/code`);
    const other = await insertInstitution();
    await as(other.admin).post(`${base(other.institutionId)}/areas`, { name: 'Ajena' });

    const all = await as(inst.admin).get(`${P}/audit?limit=2`);
    expect(all.status).toBe(200);
    expect(all.body.entries.map((e: { action: string }) => e.action)).toEqual(['join_code_regenerated', 'area_created']);
    expect(all.body.entries[1]).toMatchObject({ actorName: 'Pedro Gómez', userId: inst.admin.id, newValue: { name: 'Derecho' } });
    expect(all.body.entries[1].occurredAt).toMatch(UTC_MOMENT);
    expect(Math.abs(Date.now() - Date.parse(all.body.entries[1].occurredAt))).toBeLessThan(60_000);
    expect(all.body.nextBefore).toEqual(all.body.entries[1].auditId);

    const next = await as(inst.admin).get(`${P}/audit?limit=2&before=${all.body.nextBefore}`);
    expect(next.body.entries.map((e: { newValue: unknown }) => e.newValue)).toEqual([{ name: 'Medicina' }]);
    expect(next.body.nextBefore).toBeNull();

    const filtered = await as(inst.admin).get(`${P}/audit?action=area_created&userId=${inst.admin.id}`);
    expect(filtered.body.entries).toHaveLength(2);
  });
});

describe('what each entry of the log was about (screen 37)', () => {
  const NOTHING = { person: null, section: null, area: null, subject: null, unit: null, deck: null, assessment: null };
  const log = (institutionId: number, actor: number, action: string, table: string, recordId: string, old: unknown = null, value: unknown = null) =>
    ctx.pool.query(
      `INSERT INTO audit_log (user_id, institution_id, action, table_name, record_id, old_value, new_value) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [actor, institutionId, action, table, recordId, old && JSON.stringify(old), value && JSON.stringify(value)],
    );
  /** Everything the log names, in an institution. */
  async function world() {
    const inst = await insertInstitution();
    const code = await insertSection(inst.institutionId, inst.areaId);
    const { rows } = await ctx.pool.query(
      `SELECT s.section_id AS "sectionId", s.name AS "sectionName", su.subject_id AS "subjectId", su.code FROM section s JOIN subject su USING (subject_id) WHERE s.join_code = $1`,
      [code],
    );
    const at = rows[0] as { sectionId: number; sectionName: string; subjectId: number; code: string };
    const student = await signUpComplete(ctx, { firstNames: 'Daniela', lastNames: 'Suárez' });
    const membershipId = await addMembership(student.id, inst.institutionId, 'student');
    const one = async (sql: string, values: unknown[]) => (await ctx.pool.query(sql, values)).rows[0].id as number;
    const unitId = await one(`INSERT INTO unit (subject_id, number, name) VALUES ($1, 1, 'Fundamentos') RETURNING unit_id AS id`, [at.subjectId]);
    const deckId = await one(
      `INSERT INTO deck (author_id, subject_id, name, visibility) VALUES ($1, $2, 'Repaso', 'section') RETURNING deck_id AS id`,
      [student.id, at.subjectId],
    );
    const cardId = await one(`INSERT INTO card (deck_id, front, back) VALUES ($1, 'a', 'b') RETURNING card_id AS id`, [deckId]);
    const assessmentId = await one(
      `INSERT INTO assessment (deck_id, section_id, type, title) VALUES ($1, $2, 'teacher', 'Parcial 1') RETURNING assessment_id AS id`,
      [deckId, at.sectionId],
    );
    return { inst, at, student, membershipId, unitId, deckId, cardId, assessmentId, section: { subjectCode: at.code, name: at.sectionName } };
  }
  type World = Awaited<ReturnType<typeof world>>;
  const entriesFor = ({ at, student, membershipId, unitId, deckId, cardId, assessmentId, inst }: World): [string, string, string, unknown?, unknown?][] => [
    ['section_code_renewed', 'section', `${at.sectionId}`],
    ['enrollment_approved', 'enrollment', `${at.sectionId}-${student.id}`],
    ['roster_imported', 'enrollment', `${at.sectionId}`],
    ['unit_unlocked', 'unit_unlock', `${student.id}-${unitId}`],
    ['exception_granted', 'assessment_exception', `${assessmentId}-${student.id}`],
    ['assessment_updated', 'assessment', `${assessmentId}`],
    ['attempt_voided', 'attempt', '0d9f7c1e-0000-4000-8000-000000000001', { assessmentId, studentId: student.id }],
    ['deck_unassigned', 'deck_assignment', `${deckId}`, { sectionId: at.sectionId }],
    ['card_hidden', 'card', `${cardId}`],
    ['teacher_approved', 'membership', `${membershipId}`],
    ['email_corrected', 'app_user', `${student.id}`],
    ['subject_deleted', 'subject', '2000000000', null, { areaId: inst.areaId }],
    ['unit_updated', 'unit', `${unitId}`],
  ];
  const targets = async (inst: World['inst']) =>
    (await as(inst.admin).get(`${base(inst.institutionId)}/audit`)).body.entries.map((e: { target: unknown }) => e.target).reverse();

  it('names the section, person, area, subject, deck or assessment, also in the entries of before', async () => {
    const w = await world();
    for (const e of entriesFor(w)) await log(w.inst.institutionId, w.inst.admin.id, ...e);
    const [person, section, area, subject] = ['Daniela Suárez', w.section, 'Odontología', 'Sistemas de Información III'];
    expect(await targets(w.inst)).toEqual(
      [
        { section },
        { section, person },
        { section },
        { person, unit: 'Fundamentos', subject, area },
        { person, section, assessment: 'Parcial 1' },
        { section, assessment: 'Parcial 1' },
        { person, section, assessment: 'Parcial 1' },
        { deck: 'Repaso', section },
        { deck: 'Repaso' },
        { person },
        { person },
        { area },
        { unit: 'Fundamentos', subject, area },
      ].map((t) => ({ ...NOTHING, ...t })),
    );
  });

  it('does not send the reason of the extra time nor of an unlocked unit, which may be about health', async () => {
    const inst = await insertInstitution();
    const [id, admin] = [inst.institutionId, inst.admin.id];
    await log(id, admin, 'exception_granted', 'assessment_exception', '1-1', { extraTimeSec: 300, reason: 'Consulta' }, { extraTimeSec: 600, reason: 'Reposo' });
    await log(id, admin, 'unit_unlocked', 'unit_unlock', '1-1', null, { unitId: 1, reason: 'Reposo' });
    await log(id, admin, 'institution_suspended', 'institution', `${id}`, null, { reason: 'Falta de pago' });
    const { body } = await as(inst.admin).get(`${base(id)}/audit`);
    expect(body.entries.map((e: { oldValue: unknown; newValue: unknown }) => [e.oldValue, e.newValue]).reverse()).toEqual([
      [{ extraTimeSec: 300 }, { extraTimeSec: 600 }],
      [null, { unitId: 1 }],
      [null, { reason: 'Falta de pago' }],
    ]);
  });

  it('names nothing of another institution nor a private deck, and stands ids that lead nowhere', async () => {
    const [w, other] = [await world(), await world()];
    for (const e of entriesFor(other)) await log(w.inst.institutionId, w.inst.admin.id, ...e);
    await ctx.pool.query(`UPDATE deck SET visibility = 'private' WHERE deck_id = $1`, [w.deckId]);
    await log(w.inst.institutionId, w.inst.admin.id, 'card_deleted', 'card', `${w.cardId}`);
    await log(w.inst.institutionId, w.inst.admin.id, 'deck_unassigned', 'deck_assignment', `${w.deckId}`);
    for (const id of ['', '-', '1-', '99999999999-x', 'abc', '2147483647']) await log(w.inst.institutionId, w.inst.admin.id, 'enrollment_left', 'enrollment', id);
    const all = await targets(w.inst);
    expect(all).toHaveLength(entriesFor(other).length + 8);
    for (const target of all) expect(target).toEqual(NOTHING);
  });
});

describe('oversized roster files (docs/06_importacion_csv.md: up to 1 MB)', () => {
  it('answers 413 PAYLOAD_TOO_LARGE to a file over 1 MB and writes nothing', async () => {
    const inst = await insertInstitution();
    const line = 'V-30555711;Daniela;Suárez;daniela.grande@gmail.com;estudiante;';
    const csv = ['cedula;nombres;apellidos;correo;rol;seccion', ...Array(20_000).fill(line)].join('\n');
    expect(Buffer.byteLength(csv)).toBeGreaterThan(1024 * 1024);
    const users = (await ctx.pool.query('SELECT COUNT(*)::int AS n FROM app_user')).rows[0].n;
    for (const kind of ['preview', 'import']) {
      const res = await request(app)
        .post(`${base(inst.institutionId)}/roster/${kind}`)
        .set('Authorization', `Bearer ${inst.admin.accessToken}`)
        .set('Content-Type', 'text/csv')
        .send(csv);
      expect(res.status).toBe(413);
      expect(res.body).toEqual({
        error: { code: 'PAYLOAD_TOO_LARGE', message: 'El archivo o la solicitud es demasiado grande.' },
      });
    }
    expect((await ctx.pool.query('SELECT COUNT(*)::int AS n FROM app_user')).rows[0].n).toBe(users);
    expect(await auditRows(inst.institutionId, 'roster_imported')).toHaveLength(0);
  });

  it('keeps 400 INVALID_JSON for malformed JSON', async () => {
    const inst = await insertInstitution();
    const res = await request(app)
      .post(`${base(inst.institutionId)}/roster/preview`)
      .set('Authorization', `Bearer ${inst.admin.accessToken}`)
      .set('Content-Type', 'application/json')
      .send('{"csv":');
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_JSON');
  });
});
