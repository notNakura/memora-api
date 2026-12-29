// Joining an institution with its 8-character code (screen 22, RF-59, RF-67) and registering one (screen 33, RF-57, CU-33).
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestContext, signUpComplete } from './helpers.js';

let ctx: Awaited<ReturnType<typeof createTestContext>>;
beforeAll(async () => {
  ctx = await createTestContext();
});
afterAll(async () => {
  await ctx.close();
});

const ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
let codeCounter = 300;
const nextCode = () => {
  codeCounter += 1;
  let n = codeCounter;
  let out = '';
  for (let i = 0; i < 8; i += 1) {
    out = ALPHABET[n % ALPHABET.length] + out;
    n = Math.floor(n / ALPHABET.length);
  }
  return out.replace(/^2/, 'R');
};

/** Inserts an institution with its own active admin. */
async function insertInstitution(
  options: { mode?: 'open' | 'approval' | 'roster'; status?: 'active' | 'suspended'; expiresInDays?: number } = {},
) {
  const admin = await signUpComplete(ctx);
  const code = nextCode();
  const { rows } = await ctx.pool.query(
    `INSERT INTO institution (name, type, join_code, join_mode, status, code_expires_at, created_by)
     VALUES ($1, 'institute', $2, $3, $4,
             CASE WHEN $5::int IS NULL THEN NULL ELSE LOCALTIMESTAMP + make_interval(days => $5::int) END, $6)
     RETURNING institution_id, name`,
    [`Instituto ${code}`, code, options.mode ?? 'approval', options.status ?? 'active', options.expiresInDays ?? null, admin.id],
  );
  const institutionId = rows[0].institution_id as number;
  await ctx.pool.query(
    `INSERT INTO membership (user_id, institution_id, role, status) VALUES ($1, $2, 'institution_admin', 'active')`,
    [admin.id, institutionId],
  );
  return { institutionId, name: rows[0].name as string, code, adminId: admin.id };
}

const lookup = (token: string, code: string, role?: string) =>
  request(ctx.app)
    .get(`/institutions/by-code/${encodeURIComponent(code)}`)
    .query(role === undefined ? {} : { role })
    .set('Authorization', `Bearer ${token}`);
const join = (token: string, body: object) =>
  request(ctx.app).post('/institutions/join').set('Authorization', `Bearer ${token}`).send(body);
const create = (token: string, body: object) =>
  request(ctx.app).post('/institutions').set('Authorization', `Bearer ${token}`).send(body);

const membershipRows = async (userId: number) =>
  (
    await ctx.pool.query(
      'SELECT institution_id, role, status FROM membership WHERE user_id = $1 ORDER BY membership_id',
      [userId],
    )
  ).rows;
const notificationRows = async (userId: number) =>
  (await ctx.pool.query('SELECT type, body, link FROM notification WHERE user_id = $1', [userId])).rows;

describe('GET /institutions/by-code/:code', () => {
  it('previews the institution and the outcome for the role (student by default)', async () => {
    const inst = await insertInstitution({ mode: 'open' });
    const person = await signUpComplete(ctx);

    const res = await lookup(person.accessToken, inst.code.toLowerCase().replace(/(.{4})/, '$1 '));

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      institution: { code: inst.code, name: inst.name, type: 'institute', outcome: 'active' },
    });
    expect((await lookup(person.accessToken, inst.code, 'teacher')).body.institution.outcome).toBe('pending');
    expect(await membershipRows(person.id)).toEqual([]);
  });

  it('rejects a wrong format or role with 400 VALIDATION', async () => {
    const person = await signUpComplete(ctx);
    const inst = await insertInstitution();
    for (const res of [
      await lookup(person.accessToken, 'ABCDEFG'),
      await lookup(person.accessToken, 'ODONT-26'),
      await lookup(person.accessToken, inst.code, 'admin'),
    ]) {
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION');
    }
  });
});

describe('POST /institutions/join', () => {
  it('open + student: active membership, no notification', async () => {
    const inst = await insertInstitution({ mode: 'open' });
    const person = await signUpComplete(ctx);

    const res = await join(person.accessToken, { code: inst.code, role: 'student' });

    expect(res.status).toBe(200);
    expect(res.body.result).toBe('active');
    expect(res.body.user.memberships).toEqual([
      {
        institutionId: inst.institutionId,
        institutionName: inst.name,
        institutionType: 'institute',
        role: 'student',
        status: 'active',
        areaId: null,
        sectionCount: 0,
      },
    ]);
    expect(await membershipRows(person.id)).toEqual([
      { institution_id: inst.institutionId, role: 'student', status: 'active' },
    ]);
    expect(await notificationRows(inst.adminId)).toEqual([]);
  });

  it('teacher role always stays pending, even in open mode (RF-67), and notifies the admins', async () => {
    const inst = await insertInstitution({ mode: 'open' });
    const person = await signUpComplete(ctx, { firstNames: 'Julio', lastNames: 'Paz' });

    const res = await join(person.accessToken, { code: inst.code, role: 'teacher' });

    expect(res.body.result).toBe('pending');
    expect(await membershipRows(person.id)).toEqual([
      { institution_id: inst.institutionId, role: 'teacher', status: 'pending' },
    ]);
    expect(await notificationRows(inst.adminId)).toEqual([
      { type: 'join_request', body: expect.stringContaining('Julio Paz'), link: `usuarios/institucion/${inst.institutionId}` },
    ]);
  });

  it('approval mode: student stays pending', async () => {
    const inst = await insertInstitution({ mode: 'approval' });
    const person = await signUpComplete(ctx);
    const res = await join(person.accessToken, { code: inst.code, role: 'student' });
    expect(res.body.result).toBe('pending');
    expect(await membershipRows(person.id)).toEqual([
      { institution_id: inst.institutionId, role: 'student', status: 'pending' },
    ]);
  });

  it('roster mode: an invited teacher is activated by step 3 and then answers already; someone not on the list stays pending', async () => {
    // A roster invitation makes the profile incomplete until step 3 confirms the data (CU-01 steps 7-9),
    // so the join routes answer PROFILE_INCOMPLETE and step 3 activates the teacher membership.
    const inst = await insertInstitution({ mode: 'roster' });
    const invited = await signUpComplete(ctx, { nationalId: 'V-25111222' });
    await ctx.pool.query(
      `INSERT INTO membership (user_id, institution_id, role, status) VALUES ($1, $2, 'teacher', 'invited')`,
      [invited.id, inst.institutionId],
    );
    const stranger = await signUpComplete(ctx);

    const blocked = await join(invited.accessToken, { code: inst.code, role: 'teacher' });
    expect(blocked.status).toBe(403);
    expect(blocked.body.error.code).toBe('PROFILE_INCOMPLETE');
    const step3 = await request(ctx.app)
      .put('/me/profile')
      .set('Authorization', `Bearer ${invited.accessToken}`)
      .send({ nationalId: 'V-25111222', firstNames: 'Ana Sofía', lastNames: 'Torres Díaz' });
    expect(step3.status).toBe(200);

    expect((await lookup(invited.accessToken, inst.code, 'teacher')).body.institution.outcome).toBe('already');
    const res = await join(invited.accessToken, { code: inst.code, role: 'teacher' });
    expect(res.body.result).toBe('already');
    expect(await membershipRows(invited.id)).toEqual([
      { institution_id: inst.institutionId, role: 'teacher', status: 'active' },
    ]);

    const other = await join(stranger.accessToken, { code: inst.code, role: 'student' });
    expect(other.body.result).toBe('pending');
    expect(await notificationRows(inst.adminId)).toHaveLength(1);
  });

  it('already a member with that role: already, nothing created', async () => {
    const inst = await insertInstitution({ mode: 'approval' });
    const person = await signUpComplete(ctx);
    await join(person.accessToken, { code: inst.code, role: 'student' });

    expect((await lookup(person.accessToken, inst.code)).body.institution.outcome).toBe('already');
    const res = await join(person.accessToken, { code: inst.code, role: 'student' });

    expect(res.status).toBe(200);
    expect(res.body.result).toBe('already');
    expect(await membershipRows(person.id)).toHaveLength(1);
    expect(await notificationRows(inst.adminId)).toHaveLength(1);
  });

  it('unknown, expired and suspended codes', async () => {
    const person = await signUpComplete(ctx);
    const expired = await insertInstitution({ mode: 'open', expiresInDays: -1 });
    const suspended = await insertInstitution({ mode: 'open', status: 'suspended' });
    const cases = [
      { code: 'ZZZZZZZZ', status: 404, error: 'JOIN_CODE_NOT_FOUND', message: 'No encontramos ese código. Revísalo e intenta de nuevo.' },
      { code: expired.code, status: 410, error: 'JOIN_CODE_EXPIRED', message: 'Ese código ya venció. Pide uno nuevo a tu institución.' },
      { code: suspended.code, status: 403, error: 'INSTITUTION_SUSPENDED', message: 'Esta institución no está disponible por ahora.' },
    ];
    for (const c of cases) {
      for (const res of [await lookup(person.accessToken, c.code), await join(person.accessToken, { code: c.code, role: 'student' })]) {
        expect(res.status).toBe(c.status);
        expect(res.body.error).toEqual({ code: c.error, message: c.message });
      }
    }
    expect(await membershipRows(person.id)).toEqual([]);
  });

  it('validates the body and requires a complete profile', async () => {
    const person = await signUpComplete(ctx);
    const inst = await insertInstitution();
    const bad = await join(person.accessToken, { code: inst.code, role: 'admin' });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatchObject({ code: 'VALIDATION', fields: { role: expect.any(String) } });

    const reg = await request(ctx.app)
      .post('/auth/register')
      .send({ email: 'inst.incompleta@unerg.edu.ve', password: 'clave-segura-1' });
    const res = await join(reg.body.accessToken, { code: inst.code, role: 'student' });
    expect(res.status).toBe(403);
    expect(res.body.error).toEqual({ code: 'PROFILE_INCOMPLETE', message: 'Completa tus datos para continuar.' });
  });
});

describe('POST /institutions', () => {
  it('registers the institution with an 8-character code and makes the person its first admin (CU-33)', async () => {
    const person = await signUpComplete(ctx);

    const res = await create(person.accessToken, { name: '  Academia   Los Llanos  ', type: 'course' });

    expect(res.status).toBe(201);
    expect(res.body.institution).toEqual({
      id: expect.any(Number),
      name: 'Academia Los Llanos',
      type: 'course',
      joinCode: expect.stringMatching(/^[2-9A-HJ-NP-Z]{8}$/),
    });
    const id = res.body.institution.id;
    expect(res.body.user.memberships).toEqual([
      expect.objectContaining({ institutionId: id, role: 'institution_admin', status: 'active', institutionType: 'course' }),
    ]);
    const row = await ctx.pool.query(
      'SELECT name, type, join_code, join_mode, status, created_by FROM institution WHERE institution_id = $1',
      [id],
    );
    expect(row.rows[0]).toEqual({
      name: 'Academia Los Llanos',
      type: 'course',
      join_code: res.body.institution.joinCode,
      join_mode: 'approval',
      status: 'active',
      created_by: person.id,
    });
    expect(await membershipRows(person.id)).toEqual([
      { institution_id: id, role: 'institution_admin', status: 'active' },
    ]);
  });

  it('a course starts with one area, «General», in the audit log; the other types with none', async () => {
    const person = await signUpComplete(ctx);
    const areasOf = async (type: string) => {
      const res = await create(person.accessToken, { name: `Institución ${type}`, type });
      const { id } = res.body.institution;
      const areas = await ctx.pool.query('SELECT area_id, name FROM area WHERE institution_id = $1', [id]);
      const logged = await ctx.pool.query(
        `SELECT user_id, action, record_id, new_value FROM audit_log WHERE institution_id = $1`,
        [id],
      );
      return { areas: areas.rows, logged: logged.rows };
    };
    const course = await areasOf('course');
    expect(course.areas).toEqual([{ area_id: expect.any(Number), name: 'General' }]);
    expect(course.logged).toEqual([
      { user_id: person.id, action: 'area_created', record_id: String(course.areas[0].area_id), new_value: '{"name":"General"}' },
    ]);
    for (const type of ['university', 'institute']) expect(await areasOf(type)).toEqual({ areas: [], logged: [] });
  });

  it('asks to confirm a duplicate name (409 INSTITUTION_NAME_TAKEN), then creates it with confirmDuplicate', async () => {
    const person = await signUpComplete(ctx);
    const before = Number((await ctx.pool.query('SELECT COUNT(*) FROM institution')).rows[0].count);

    const res = await create(person.accessToken, {
      name: 'universidad nacional experimental  rómulo gallegos (UNERG)',
      type: 'university',
    });
    expect(res.status).toBe(409);
    expect(res.body.error).toEqual({
      code: 'INSTITUTION_NAME_TAKEN',
      message: 'Ya existe una institución con ese nombre. Confirma que se trata de otra.',
    });
    expect(Number((await ctx.pool.query('SELECT COUNT(*) FROM institution')).rows[0].count)).toBe(before);
    expect(await membershipRows(person.id)).toEqual([]);

    const confirmed = await create(person.accessToken, {
      name: 'Universidad Nacional Experimental Rómulo Gallegos (UNERG)',
      type: 'university',
      confirmDuplicate: true,
    });
    expect(confirmed.status).toBe(201);
    expect(confirmed.body.institution.joinCode).not.toBe('UNERGK26');
    expect(await membershipRows(person.id)).toEqual([
      { institution_id: confirmed.body.institution.id, role: 'institution_admin', status: 'active' },
    ]);
  });

  it('does not count a suspended institution with the same name', async () => {
    const suspended = await insertInstitution({ status: 'suspended' });
    const person = await signUpComplete(ctx);
    const res = await create(person.accessToken, { name: suspended.name, type: 'institute' });
    expect(res.status).toBe(201);
  });

  it('validates name and type and requires a complete profile', async () => {
    const person = await signUpComplete(ctx);
    const res = await create(person.accessToken, { name: '  ', type: 'school' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatchObject({
      code: 'VALIDATION',
      fields: { name: expect.any(String), type: expect.any(String) },
    });
    const long = await create(person.accessToken, { name: 'x'.repeat(121), type: 'course' });
    expect(long.status).toBe(400);

    const reg = await request(ctx.app)
      .post('/auth/register')
      .send({ email: 'registra.incompleta@unerg.edu.ve', password: 'clave-segura-1' });
    const incomplete = await create(reg.body.accessToken, { name: 'Otra', type: 'course' });
    expect(incomplete.status).toBe(403);
    expect(incomplete.body.error.code).toBe('PROFILE_INCOMPLETE');
  });
});

describe('join code lockout (RNF-14)', () => {
  let limited: Awaited<ReturnType<typeof createTestContext>>;
  let clock = Date.now();
  beforeAll(async () => {
    limited = await createTestContext({}, { now: () => clock, rateLimits: 'default' });
  });
  afterAll(async () => {
    await limited.close();
  });

  let ip = 0;
  const freshIp = () => {
    ip += 1;
    return `10.9.0.${ip}`;
  };
  const sectionJoin = (token: string, code: string, from = freshIp()) =>
    request(limited.app)
      .post('/sections/join')
      .set('X-Forwarded-For', from)
      .set('Authorization', `Bearer ${token}`)
      .send({ code });
  const institutionLookup = (token: string, code: string, from = freshIp()) =>
    request(limited.app)
      .get(`/institutions/by-code/${code}`)
      .set('X-Forwarded-For', from)
      .set('Authorization', `Bearer ${token}`);

  function expectTooMany(res: request.Response) {
    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe('TOO_MANY_ATTEMPTS');
    expect(res.headers['retry-after']).toBe(String(res.body.error.retryAfter));
  }

  it('checks at most 5 unknown codes of one user even when they arrive at the same time', async () => {
    const person = await signUpComplete(limited);
    const results = await Promise.all([
      ...Array.from({ length: 10 }, () => sectionJoin(person.accessToken, 'ZZZZZZ')),
      ...Array.from({ length: 10 }, () => institutionLookup(person.accessToken, 'ZZZZZZZZ')),
    ]);
    expect(results.filter((r) => r.status === 404)).toHaveLength(5);
    expect(results.filter((r) => r.status === 429)).toHaveLength(15);
  });

  it('checks at most 5 unknown codes from one address even when they arrive at the same time', async () => {
    const address = '10.9.8.8';
    const people = await Promise.all(Array.from({ length: 12 }, () => signUpComplete(limited)));
    const results = await Promise.all(people.map((p) => sectionJoin(p.accessToken, 'ZZZZZZ', address)));
    expect(results.filter((r) => r.status === 404)).toHaveLength(5);
    expect(results.filter((r) => r.status === 429)).toHaveLength(7);
  });

  it('blocks a user after 5 failed codes in 15 minutes from any address, then lifts it', async () => {
    const person = await signUpComplete(limited);
    for (let i = 0; i < 3; i += 1) expect((await sectionJoin(person.accessToken, 'ZZZZZZ')).status).toBe(404);
    for (let i = 0; i < 2; i += 1) expect((await institutionLookup(person.accessToken, 'ZZZZZZZZ')).status).toBe(404);

    expectTooMany(await institutionLookup(person.accessToken, 'LLANS7K9'));
    expectTooMany(await sectionJoin(person.accessToken, 'ZZZZZZ'));

    clock += 15 * 60_000 + 1000;
    const res = await institutionLookup(person.accessToken, 'LLANS7K9');
    expect(res.status).toBe(200);
    expect(res.body.institution.outcome).toBe('active');
  });

  it('blocks an address after 5 failed codes from different users; format errors and good codes do not count', async () => {
    const address = '10.9.9.9';
    const people = await Promise.all([1, 2, 3, 4, 5, 6].map(() => signUpComplete(limited)));
    expect((await sectionJoin(people[0].accessToken, 'ABC', address)).status).toBe(400);
    expect((await institutionLookup(people[0].accessToken, 'LLANS7K9', address)).status).toBe(200);
    for (let i = 0; i < 5; i += 1) expect((await sectionJoin(people[i].accessToken, 'ZZZZZZ', address)).status).toBe(404);

    expectTooMany(await institutionLookup(people[5].accessToken, 'LLANS7K9', address));
    expect((await institutionLookup(people[5].accessToken, 'LLANS7K9')).status).toBe(200);
  });
});

describe('removed members cannot let themselves back in', () => {
  it('a student removed from an open institution waits for approval when joining again with its code', async () => {
    const inst = await insertInstitution({ mode: 'open' });
    const person = await signUpComplete(ctx);
    await ctx.pool.query(
      `INSERT INTO membership (user_id, institution_id, role, status) VALUES ($1, $2, 'student', 'removed')`,
      [person.id, inst.institutionId],
    );
    const res = await join(person.accessToken, { code: inst.code, role: 'student' });
    expect(res.status).toBe(200);
    expect(res.body.result).toBe('pending');
    expect(await membershipRows(person.id)).toEqual([
      expect.objectContaining({ institution_id: inst.institutionId, role: 'student', status: 'pending' }),
    ]);
  });

  it('a person removed in any role of an open institution waits for approval when joining as student', async () => {
    const inst = await insertInstitution({ mode: 'open' });
    const person = await signUpComplete(ctx);
    await ctx.pool.query(
      `INSERT INTO membership (user_id, institution_id, role, status) VALUES ($1, $2, 'teacher', 'removed')`,
      [person.id, inst.institutionId],
    );
    const preview = await lookup(person.accessToken, inst.code, 'student');
    expect(preview.status).toBe(200);
    expect(preview.body.institution.outcome).toBe('pending');
    const res = await join(person.accessToken, { code: inst.code, role: 'student' });
    expect(res.status).toBe(200);
    expect(res.body.result).toBe('pending');
    expect(await membershipRows(person.id)).toEqual([
      expect.objectContaining({ institution_id: inst.institutionId, role: 'teacher', status: 'removed' }),
      expect.objectContaining({ institution_id: inst.institutionId, role: 'student', status: 'pending' }),
    ]);
  });
});
