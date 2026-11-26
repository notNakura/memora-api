// Institution and role scoping (RNF-12, RNF-13, CLAUDE.md rule 8) and GET /institutions/:id/context.
import express from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { requireAuth } from '../src/auth/auth.routes.js';
import { createAuthService } from '../src/auth/auth.service.js';
import { createEmailCodes } from '../src/auth/email-codes.js';
import { createTokenService } from '../src/auth/tokens.js';
import { createUserRepository } from '../src/auth/user.repository.js';
import { ApiError, errorHandler } from '../src/http/errors.js';
import { createScoping, scopedRouter } from '../src/scoping/index.js';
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
  const scoping = createScoping(ctx.pool);
  const scoped = [requireAuth(auth), scoping.requireInstitution()];

  app = express();
  app.use(express.json());
  app.use(scopedRouter({ auth, pool: ctx.pool }));
  // Probe routes that exercise the guards the way the admin/teacher endpoints will.
  app.get('/probe', ...scoped, (req, res) => {
    res.json({ scope: req.scope });
  });
  app.post('/probe', ...scoped, (_req, res) => {
    res.json({ ok: true });
  });
  app.delete('/probe', ...scoped, (_req, res) => {
    res.json({ ok: true });
  });
  app.get('/probe/admin', ...scoped, scoping.requireRole('institution_admin', 'area_admin'), (_req, res) => {
    res.json({ ok: true });
  });
  app.get(
    '/probe/areas/:areaId',
    ...scoped,
    scoping.requireAreaScope((req) => Number(req.params.areaId)),
    (_req, res) => {
      res.json({ ok: true });
    },
  );
  app.use((_req, _res, next) => next(new ApiError(404, 'NOT_FOUND', 'No encontramos lo que buscas.')));
  app.use(errorHandler);
});
afterAll(async () => {
  await ctx.close();
}, 60_000);

let codeCounter = 700;
const nextCode = () => {
  const ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
  codeCounter += 1;
  let n = codeCounter;
  let out = '';
  for (let i = 0; i < 8; i += 1) {
    out = ALPHABET[n % ALPHABET.length] + out;
    n = Math.floor(n / ALPHABET.length);
  }
  return out.replace(/^2/, 'S');
};

/** Institution with an active institution_admin and two areas. */
async function insertInstitution(status: 'active' | 'suspended' = 'active') {
  const admin = await signUpComplete(ctx);
  const code = nextCode();
  const { rows } = await ctx.pool.query(
    `INSERT INTO institution (name, type, join_code, status, created_by)
     VALUES ($1, 'university', $2, $3, $4) RETURNING institution_id`,
    [`Universidad ${code}`, code, status, admin.id],
  );
  const institutionId = rows[0].institution_id as number;
  await addMembership(admin.id, institutionId, 'institution_admin');
  const areaA = await insertArea(institutionId, 'Ingeniería');
  const areaB = await insertArea(institutionId, 'Medicina');
  return { institutionId, name: `Universidad ${code}`, admin, areaA, areaB };
}

async function insertArea(institutionId: number, name: string) {
  const { rows } = await ctx.pool.query(
    `INSERT INTO area (institution_id, name) VALUES ($1, $2) RETURNING area_id`,
    [institutionId, name],
  );
  return rows[0].area_id as number;
}

async function addMembership(
  userId: number,
  institutionId: number,
  role: string,
  status = 'active',
  areaId: number | null = null,
) {
  await ctx.pool.query(
    `INSERT INTO membership (user_id, institution_id, role, status, area_id) VALUES ($1, $2, $3, $4, $5)`,
    [userId, institutionId, role, status, areaId],
  );
}

const get = (path: string, token: string, institutionId?: number) => {
  const r = request(app).get(path).set('Authorization', `Bearer ${token}`);
  return institutionId === undefined ? r : r.set('X-Institution-Id', String(institutionId));
};

describe('requireInstitution', () => {
  it('answers 400 INSTITUTION_REQUIRED without the X-Institution-Id header', async () => {
    const inst = await insertInstitution();
    const res = await get('/probe', inst.admin.accessToken);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatchObject({
      code: 'INSTITUTION_REQUIRED',
      message: 'Elige una institución para continuar.',
    });
  });

  it('answers 400 INSTITUTION_REQUIRED when the header is not an id', async () => {
    const inst = await insertInstitution();
    const res = await request(app)
      .get('/probe')
      .set('Authorization', `Bearer ${inst.admin.accessToken}`)
      .set('X-Institution-Id', 'abc');
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INSTITUTION_REQUIRED');
  });

  it('still requires a session (401) before looking at the institution', async () => {
    const res = await request(app).get('/probe').set('X-Institution-Id', '1');
    expect(res.status).toBe(401);
  });

  it('answers 403 NOT_A_MEMBER to someone without a membership', async () => {
    const inst = await insertInstitution();
    const outsider = await signUpComplete(ctx);
    const res = await get('/probe', outsider.accessToken, inst.institutionId);
    expect(res.status).toBe(403);
    expect(res.body.error).toMatchObject({ code: 'NOT_A_MEMBER', message: 'No perteneces a esta institución.' });
  });

  it('answers 403 NOT_A_MEMBER for an institution that does not exist', async () => {
    const someone = await signUpComplete(ctx);
    const res = await get('/probe', someone.accessToken, 999_999);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('NOT_A_MEMBER');
  });

  it.each(['pending', 'removed', 'invited', 'rejected'])('answers 403 NOT_A_MEMBER to a %s membership', async (status) => {
    const inst = await insertInstitution();
    const person = await signUpComplete(ctx);
    await addMembership(person.id, inst.institutionId, 'student', status);
    const res = await get('/probe', person.accessToken, inst.institutionId);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('NOT_A_MEMBER');
  });

  it('does not let a membership in another institution leak scope', async () => {
    const mine = await insertInstitution();
    const other = await insertInstitution();
    const res = await get('/probe', mine.admin.accessToken, other.institutionId);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('NOT_A_MEMBER');
  });

  it('exposes institutionId, active roles and area scope of the caller', async () => {
    const inst = await insertInstitution();
    const person = await signUpComplete(ctx);
    await addMembership(person.id, inst.institutionId, 'teacher');
    await addMembership(person.id, inst.institutionId, 'student', 'removed');
    await addMembership(person.id, inst.institutionId, 'area_admin', 'active', inst.areaA);
    const res = await get('/probe', person.accessToken, inst.institutionId);
    expect(res.status).toBe(200);
    expect(res.body.scope).toMatchObject({ institutionId: inst.institutionId, areaIds: [inst.areaA] });
    expect([...res.body.scope.roles].sort()).toEqual(['area_admin', 'teacher']);
  });

  it('ignores is_platform_admin: the role comes only from memberships', async () => {
    const inst = await insertInstitution();
    const platform = await signUpComplete(ctx);
    await ctx.pool.query(`UPDATE app_user SET is_platform_admin = TRUE WHERE user_id = $1`, [platform.id]);
    const res = await get('/probe', platform.accessToken, inst.institutionId);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('NOT_A_MEMBER');
  });

  it('lets members of a suspended institution read but not write (solo lectura)', async () => {
    const inst = await insertInstitution('suspended');
    const read = await get('/probe', inst.admin.accessToken, inst.institutionId);
    expect(read.status).toBe(200);
    for (const method of ['post', 'delete'] as const) {
      const res = await request(app)
        [method]('/probe')
        .set('Authorization', `Bearer ${inst.admin.accessToken}`)
        .set('X-Institution-Id', String(inst.institutionId));
      expect(res.status).toBe(403);
      expect(res.body.error).toMatchObject({
        code: 'INSTITUTION_SUSPENDED',
        message: 'Esta institución no está disponible por ahora.',
      });
    }
  });

  it('allows writes in an active institution', async () => {
    const inst = await insertInstitution();
    const res = await request(app)
      .post('/probe')
      .set('Authorization', `Bearer ${inst.admin.accessToken}`)
      .set('X-Institution-Id', String(inst.institutionId));
    expect(res.status).toBe(200);
  });
});

describe('requireRole', () => {
  it('answers 403 ROLE_REQUIRED to a member without one of the roles', async () => {
    const inst = await insertInstitution();
    const student = await signUpComplete(ctx);
    await addMembership(student.id, inst.institutionId, 'student');
    const res = await get('/probe/admin', student.accessToken, inst.institutionId);
    expect(res.status).toBe(403);
    expect(res.body.error).toMatchObject({
      code: 'ROLE_REQUIRED',
      message: 'No tienes permiso para hacer esto en esta institución.',
    });
  });

  it('lets through any of the listed roles', async () => {
    const inst = await insertInstitution();
    const areaAdmin = await signUpComplete(ctx);
    await addMembership(areaAdmin.id, inst.institutionId, 'area_admin', 'active', inst.areaA);
    expect((await get('/probe/admin', inst.admin.accessToken, inst.institutionId)).status).toBe(200);
    expect((await get('/probe/admin', areaAdmin.accessToken, inst.institutionId)).status).toBe(200);
  });
});

describe('requireAreaScope', () => {
  it('lets the institution_admin into any area of its institution', async () => {
    const inst = await insertInstitution();
    expect((await get(`/probe/areas/${inst.areaA}`, inst.admin.accessToken, inst.institutionId)).status).toBe(200);
    expect((await get(`/probe/areas/${inst.areaB}`, inst.admin.accessToken, inst.institutionId)).status).toBe(200);
  });

  it('keeps the institution_admin out of areas of another institution', async () => {
    const inst = await insertInstitution();
    const other = await insertInstitution();
    const res = await get(`/probe/areas/${other.areaA}`, inst.admin.accessToken, inst.institutionId);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('ROLE_REQUIRED');
  });

  it('lets an area_admin only into its own areas', async () => {
    const inst = await insertInstitution();
    const areaAdmin = await signUpComplete(ctx);
    await addMembership(areaAdmin.id, inst.institutionId, 'area_admin', 'active', inst.areaA);
    expect((await get(`/probe/areas/${inst.areaA}`, areaAdmin.accessToken, inst.institutionId)).status).toBe(200);
    const res = await get(`/probe/areas/${inst.areaB}`, areaAdmin.accessToken, inst.institutionId);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('ROLE_REQUIRED');
  });

  it('ignores a removed area_admin membership', async () => {
    const inst = await insertInstitution();
    const person = await signUpComplete(ctx);
    await addMembership(person.id, inst.institutionId, 'teacher');
    await addMembership(person.id, inst.institutionId, 'area_admin', 'removed', inst.areaA);
    const res = await get(`/probe/areas/${inst.areaA}`, person.accessToken, inst.institutionId);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('ROLE_REQUIRED');
  });

  it('keeps teachers and students out of area scope', async () => {
    const inst = await insertInstitution();
    const teacher = await signUpComplete(ctx);
    await addMembership(teacher.id, inst.institutionId, 'teacher');
    const res = await get(`/probe/areas/${inst.areaA}`, teacher.accessToken, inst.institutionId);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('ROLE_REQUIRED');
  });
});

describe('GET /institutions/:id/context', () => {
  it('returns the caller context for an institution_admin (every area of the institution)', async () => {
    const inst = await insertInstitution();
    const res = await get(`/institutions/${inst.institutionId}/context`, inst.admin.accessToken);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      context: {
        institutionId: inst.institutionId,
        name: inst.name,
        type: 'university',
        status: 'active',
        roles: ['institution_admin'],
        areas: [
          { areaId: inst.areaA, name: 'Ingeniería' },
          { areaId: inst.areaB, name: 'Medicina' },
        ],
      },
    });
  });

  it('returns only the own areas of an area_admin and none for a teacher', async () => {
    const inst = await insertInstitution();
    const areaAdmin = await signUpComplete(ctx);
    await addMembership(areaAdmin.id, inst.institutionId, 'area_admin', 'active', inst.areaB);
    const res = await get(`/institutions/${inst.institutionId}/context`, areaAdmin.accessToken);
    expect(res.body.context).toMatchObject({ roles: ['area_admin'], areas: [{ areaId: inst.areaB, name: 'Medicina' }] });

    const teacher = await signUpComplete(ctx);
    await addMembership(teacher.id, inst.institutionId, 'teacher');
    const t = await get(`/institutions/${inst.institutionId}/context`, teacher.accessToken);
    expect(t.body.context).toMatchObject({ roles: ['teacher'], areas: [] });
  });

  it('reports a suspended institution with status suspended (reads allowed)', async () => {
    const inst = await insertInstitution('suspended');
    const res = await get(`/institutions/${inst.institutionId}/context`, inst.admin.accessToken);
    expect(res.status).toBe(200);
    expect(res.body.context.status).toBe('suspended');
  });

  it('answers 403 NOT_A_MEMBER to a non-member and 401 without a session', async () => {
    const inst = await insertInstitution();
    const outsider = await signUpComplete(ctx);
    const res = await get(`/institutions/${inst.institutionId}/context`, outsider.accessToken);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('NOT_A_MEMBER');
    expect((await request(app).get(`/institutions/${inst.institutionId}/context`)).status).toBe(401);
  });

  it('answers 400 INSTITUTION_REQUIRED when :id is not an id', async () => {
    const someone = await signUpComplete(ctx);
    const res = await get('/institutions/abc/context', someone.accessToken);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INSTITUTION_REQUIRED');
  });
});
