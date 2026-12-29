import { SignJWT } from 'jose';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { deleteStaleUnverifiedAccounts } from '../src/auth/cleanup.js';
import { createTestContext, validProfile } from './helpers.js';

let ctx: Awaited<ReturnType<typeof createTestContext>>;
beforeAll(async () => {
  ctx = await createTestContext();
});
afterAll(async () => {
  await ctx.close();
});

const PASSWORD = 'clave-segura-1';
const register = (email: string, password = PASSWORD) =>
  request(ctx.app).post('/auth/register').send({ email, password });
const login = (email: string, password = PASSWORD) => request(ctx.app).post('/auth/login').send({ email, password });
const verify = (token: string, code: string) =>
  request(ctx.app).post('/auth/email/verify').set('Authorization', `Bearer ${token}`).send({ code });
const resend = (token: string) =>
  request(ctx.app).post('/auth/email/resend').set('Authorization', `Bearer ${token}`).send();
const putProfile = (token: string, body: object) =>
  request(ctx.app).put('/me/profile').set('Authorization', `Bearer ${token}`).send(body);
const me = (token: string) => request(ctx.app).get('/me').set('Authorization', `Bearer ${token}`);

let counter = 0;
const uniqueEmail = () => {
  counter += 1;
  return `persona${counter}@unerg.edu.ve`;
};
/** A different 6-digit code than the right one. */
const wrongCode = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, '0');

const userRow = async (email: string) =>
  (
    await ctx.pool.query(
      `SELECT user_id, password_hash, email_verified_at, national_id, first_names, last_names,
              to_char(birth_date, 'YYYY-MM-DD') AS birth_date, sex
       FROM app_user WHERE email = $1`,
      [email],
    )
  ).rows[0];
const codeRows = async (email: string) =>
  (
    await ctx.pool.query(
      `SELECT c.* FROM email_code c JOIN app_user u ON u.user_id = c.user_id
       WHERE u.email = $1 ORDER BY c.code_id`,
      [email],
    )
  ).rows;
/** Moves the account's codes into the past so the 60 s resend cooldown has passed. */
const backdateCodes = (email: string, seconds: number) =>
  ctx.pool.query(
    `UPDATE email_code SET created_at = created_at - make_interval(secs => $2)
     WHERE user_id = (SELECT user_id FROM app_user WHERE email = $1)`,
    [email, seconds],
  );
const refresh = (refreshToken: string) => request(ctx.app).post('/auth/refresh').send({ refreshToken });
const countUsers = async () => Number((await ctx.pool.query('SELECT COUNT(*) FROM app_user')).rows[0].count);

/** Steps 1 and 2: returns the verified session. */
async function signUpVerified(email = uniqueEmail()) {
  const reg = await register(email);
  const res = await verify(reg.body.accessToken, ctx.mail.lastCode(email));
  expect(res.status).toBe(200);
  return res.body as { user: { id: number }; accessToken: string; refreshToken: string };
}

/** Inserts a roster account (password_hash NULL) with an invited membership in UNERG. */
async function insertPreloaded(email: string, nationalId: string | null) {
  const { rows } = await ctx.pool.query(
    `INSERT INTO app_user (email, national_id, first_names, last_names)
     VALUES ($1, $2::varchar, CASE WHEN $2::varchar IS NULL THEN NULL ELSE 'Precargada' END,
             CASE WHEN $2::varchar IS NULL THEN NULL ELSE 'De Lista' END)
     RETURNING user_id`,
    [email, nationalId],
  );
  const id = rows[0].user_id as number;
  await ctx.pool.query(
    `INSERT INTO membership (user_id, institution_id, role, status) VALUES ($1, 1, 'student', 'invited')`,
    [id],
  );
  return id;
}

describe('POST /auth/register (paso 1)', () => {
  it('creates an unverified account, stores a bcrypt hash and a hashed 15-minute code, and sends it', async () => {
    const before = await countUsers();
    const res = await register('  Nueva.Persona@UNERG.edu.ve ');

    expect(res.status).toBe(201);
    expect(res.body.user).toEqual({
      id: expect.any(Number),
      email: 'nueva.persona@unerg.edu.ve',
      emailVerified: false,
      profileComplete: false,
      nationalId: null,
      firstNames: null,
      lastNames: null,
      birthDate: null,
      sex: null,
      onboardingCompleted: false,
      desiredRetention: 0.9,
      timeFactor: 1,
      dailyNewLimit: 20,
      notificationsEnabled: true,
      vibrationEnabled: true,
      reminderTime: '19:00',
      showNamePublicly: true,
      memberships: [],
      enrollments: [],
    });
    expect(typeof res.body.accessToken).toBe('string');
    expect(typeof res.body.refreshToken).toBe('string');
    expect(await countUsers()).toBe(before + 1);

    const row = await userRow('nueva.persona@unerg.edu.ve');
    expect(row.password_hash).toMatch(/^\$2[aby]\$12\$/);
    expect(row.email_verified_at).toBeNull();
    expect(row.national_id).toBeNull();
    expect(row.first_names).toBeNull();

    const code = ctx.mail.lastCode('nueva.persona@unerg.edu.ve');
    expect(code).toMatch(/^\d{6}$/);
    const codes = await codeRows('nueva.persona@unerg.edu.ve');
    expect(codes).toHaveLength(1);
    expect(codes[0]).toMatchObject({ purpose: 'verify_email', attempts: 0, used_at: null, requested_by: null });
    expect(codes[0].code_hash).not.toContain(code);
    const minutes = (codes[0].expires_at.getTime() - codes[0].created_at.getTime()) / 60_000;
    expect(minutes).toBeCloseTo(15, 3);
  });

  it('claims a preloaded account (password_hash NULL) without creating another or showing its data', async () => {
    const before = await countUsers();
    const res = await register('Daniela.Suarez@gmail.com');

    expect(res.status).toBe(201);
    expect(res.body.user).toMatchObject({
      id: 9,
      email: 'daniela.suarez@gmail.com',
      emailVerified: false,
      profileComplete: false,
      nationalId: null,
      firstNames: null,
      memberships: [],
    });
    expect(await countUsers()).toBe(before);
    const row = await userRow('daniela.suarez@gmail.com');
    expect(row.password_hash).toMatch(/^\$2[aby]\$12\$/);
    expect(row.email_verified_at).toBeNull();
    expect(row.national_id).toBe('V-30555777');
    expect(ctx.mail.lastCode('daniela.suarez@gmail.com')).toMatch(/^\d{6}$/);
  });

  it('repeating step 1 on an unverified account replaces the password and sends a new code', async () => {
    const email = uniqueEmail();
    const first = await register(email, 'primera-clave-1');
    const oldCode = ctx.mail.lastCode(email);
    await backdateCodes(email, 61);
    const second = await register(email, 'segunda-clave-2');

    expect(second.status).toBe(201);
    expect(second.body.user.id).toBe(first.body.user.id);
    expect((await login(email, 'primera-clave-1')).status).toBe(401);
    expect((await login(email, 'segunda-clave-2')).status).toBe(200);

    const newCode = ctx.mail.lastCode(email);
    const codes = await codeRows(email);
    expect(codes.filter((c) => c.used_at === null)).toHaveLength(1);
    if (oldCode !== newCode) {
      const old = await verify(second.body.accessToken, oldCode);
      expect(old.status).toBe(400);
      expect(old.body.error.code).toBe('CODE_INVALID');
    }
    expect((await verify(second.body.accessToken, newCode)).status).toBe(200);
  });

  it('answers 409 EMAIL_TAKEN for a verified account, offering sign in or password recovery, and changes nothing', async () => {
    const before = await userRow('pedro.gomez@gmail.com');
    const sentBefore = ctx.mail.sent.length;
    const res = await register('PEDRO.GOMEZ@gmail.com', 'otra-clave-123');

    expect(res.status).toBe(409);
    expect(res.body.error).toEqual({
      code: 'EMAIL_TAKEN',
      message: 'Ya existe una cuenta con este correo. Inicia sesión o recupera tu contraseña.',
      fields: { email: 'Ya existe una cuenta con este correo.' },
    });
    expect(await userRow('pedro.gomez@gmail.com')).toEqual(before);
    expect(await codeRows('pedro.gomez@gmail.com')).toHaveLength(0);
    expect(ctx.mail.sent.length).toBe(sentBefore);
  });

  it('reports invalid fields in Spanish and saves nothing', async () => {
    const before = await countUsers();
    const res = await request(ctx.app).post('/auth/register').send({ email: 'no-es-correo', password: 'corta' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION');
    expect(res.body.error.fields).toEqual({
      email: 'Escribe un correo válido.',
      password: 'La contraseña debe tener al menos 8 caracteres.',
    });
    expect(await countUsers()).toBe(before);
  });
});

describe('POST /auth/email/verify (paso 2)', () => {
  it('accepts the right code: marks the code used, verifies the email and returns a fresh session', async () => {
    const email = uniqueEmail();
    const reg = await register(email);
    const res = await verify(reg.body.accessToken, ctx.mail.lastCode(email));

    expect(res.status).toBe(200);
    expect(res.body.user).toMatchObject({ email, emailVerified: true, profileComplete: false });
    expect(res.body.accessToken).toBeTruthy();
    expect(res.body.refreshToken).toBeTruthy();
    expect((await userRow(email)).email_verified_at).toBeInstanceOf(Date);
    const [code] = await codeRows(email);
    expect(code.used_at).toBeInstanceOf(Date);
    expect(code.attempts).toBe(0);
  });

  it('rejects a wrong code with 400 CODE_INVALID, counts the attempt and says how many are left', async () => {
    const email = uniqueEmail();
    const reg = await register(email);
    const res = await verify(reg.body.accessToken, wrongCode(ctx.mail.lastCode(email)));

    expect(res.status).toBe(400);
    expect(res.body.error).toEqual({
      code: 'CODE_INVALID',
      message: 'El código no es correcto.',
      fields: { code: 'El código no es correcto. Te quedan 4 intentos.' },
      attemptsLeft: 4,
    });
    const [code] = await codeRows(email);
    expect(code.attempts).toBe(1);
    expect(code.used_at).toBeNull();
    expect((await userRow(email)).email_verified_at).toBeNull();
  });

  it('voids the code after 5 failed attempts (410 CODE_EXPIRED), even for the right code afterwards', async () => {
    const email = uniqueEmail();
    const reg = await register(email);
    const right = ctx.mail.lastCode(email);
    const statuses: number[] = [];
    for (let i = 0; i < 5; i += 1) statuses.push((await verify(reg.body.accessToken, wrongCode(right))).status);

    expect(statuses).toEqual([400, 400, 400, 400, 410]);
    const after = await verify(reg.body.accessToken, right);
    expect(after.status).toBe(410);
    expect(after.body.error).toEqual({
      code: 'CODE_EXPIRED',
      message: 'El código venció o se anuló. Pide uno nuevo.',
    });
    const [code] = await codeRows(email);
    expect(code.attempts).toBe(5);
    expect(code.used_at).toBeNull();
    expect((await userRow(email)).email_verified_at).toBeNull();
  });

  it('rejects an expired code with 410 CODE_EXPIRED', async () => {
    const email = uniqueEmail();
    const reg = await register(email);
    await ctx.pool.query(
      `UPDATE email_code SET created_at = created_at - INTERVAL '16 minutes', expires_at = expires_at - INTERVAL '16 minutes'
       WHERE user_id = $1`,
      [reg.body.user.id],
    );
    const res = await verify(reg.body.accessToken, ctx.mail.lastCode(email));
    expect(res.status).toBe(410);
    expect(res.body.error.code).toBe('CODE_EXPIRED');
    expect((await userRow(email)).email_verified_at).toBeNull();
    expect((await codeRows(email))[0].used_at).toBeNull();
  });

  it('returns the session again when the email is already verified', async () => {
    const session = await signUpVerified();
    const res = await verify(session.accessToken, '000000');
    expect(res.status).toBe(200);
    expect(res.body.user).toMatchObject({ id: session.user.id, emailVerified: true });
  });

  it('requires a session and a 6-digit code', async () => {
    expect((await request(ctx.app).post('/auth/email/verify').send({ code: '123456' })).status).toBe(401);
    const email = uniqueEmail();
    const reg = await register(email);
    const res = await verify(reg.body.accessToken, '12ab');
    expect(res.status).toBe(400);
    expect(res.body.error.fields.code).toBe('Escribe el código de 6 dígitos.');
    expect((await codeRows(email))[0].attempts).toBe(0);
  });
});

describe('POST /auth/email/resend', () => {
  it('answers 429 RESEND_TOO_SOON with retryAfter seconds when the last code is under 60 s old', async () => {
    const email = uniqueEmail();
    const reg = await register(email);
    const sentBefore = ctx.mail.sent.length;
    const res = await resend(reg.body.accessToken);

    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe('RESEND_TOO_SOON');
    expect(res.body.error.message).toMatch(/^Espera \d+ segundos antes de pedir otro código\.$/);
    expect(res.body.error.retryAfter).toBeGreaterThanOrEqual(1);
    expect(res.body.error.retryAfter).toBeLessThanOrEqual(60);
    expect(res.headers['retry-after']).toBe(String(res.body.error.retryAfter));
    expect(ctx.mail.sent.length).toBe(sentBefore);
    expect(await codeRows(email)).toHaveLength(1);
  });

  it('sends a new code after 60 s and voids the previous one (204)', async () => {
    const email = uniqueEmail();
    const reg = await register(email);
    const oldCode = ctx.mail.lastCode(email);
    await ctx.pool.query(
      `UPDATE email_code SET created_at = created_at - INTERVAL '61 seconds' WHERE user_id = $1`,
      [reg.body.user.id],
    );
    const res = await resend(reg.body.accessToken);

    expect(res.status).toBe(204);
    expect(res.text).toBe('');
    const newCode = ctx.mail.lastCode(email);
    const codes = await codeRows(email);
    expect(codes).toHaveLength(1);
    expect(codes[0]).toMatchObject({ attempts: 0, used_at: null });
    if (oldCode !== newCode) expect((await verify(reg.body.accessToken, oldCode)).status).toBe(400);
    expect((await verify(reg.body.accessToken, newCode)).status).toBe(200);
  });
});

describe('PUT /me/profile (paso 3)', () => {
  it('requires a verified email (403 EMAIL_NOT_VERIFIED) and changes nothing', async () => {
    const email = uniqueEmail();
    const reg = await register(email);
    const res = await putProfile(reg.body.accessToken, { ...validProfile, nationalId: 'V-29000001' });
    expect(res.status).toBe(403);
    expect(res.body.error).toEqual({
      code: 'EMAIL_NOT_VERIFIED',
      message: 'Verifica tu correo para continuar.',
    });
    expect((await userRow(email)).national_id).toBeNull();
  });

  it('saves the personal data and returns the session with profileComplete', async () => {
    const email = uniqueEmail();
    const session = await signUpVerified(email);
    const res = await putProfile(session.accessToken, validProfile);

    expect(res.status).toBe(200);
    expect(res.body.user).toMatchObject({
      email,
      emailVerified: true,
      profileComplete: true,
      nationalId: 'V-27123456',
      firstNames: 'Ana Sofía',
      lastNames: 'Torres Díaz',
      birthDate: '2005-02-14',
      sex: 'female',
      memberships: [],
    });
    expect(res.body.accessToken).toBeTruthy();
    expect(await userRow(email)).toMatchObject({
      national_id: 'V-27123456',
      first_names: 'Ana Sofía',
      last_names: 'Torres Díaz',
      birth_date: '2005-02-14',
      sex: 'female',
    });
  });

  it('reports invalid personal data in Spanish', async () => {
    const session = await signUpVerified();
    const res = await putProfile(session.accessToken, { nationalId: '123', firstNames: ' ', lastNames: '', birthDate: '1919-12-31', sex: 'otro' });
    expect(res.status).toBe(400);
    expect(res.body.error.fields).toEqual({
      nationalId: 'Escribe la cédula como V-20.000.001 o E-80.000.001.',
      firstNames: 'Escribe tus nombres.',
      lastNames: 'Escribe tus apellidos.',
      birthDate: 'La fecha de nacimiento no puede ser anterior a 1920.',
      sex: 'Elige una opción válida.',
    });
  });

  it('rejects a calendar date that does not exist with 400 VALIDATION', async () => {
    const email = uniqueEmail();
    const session = await signUpVerified(email);
    const res = await putProfile(session.accessToken, { ...validProfile, nationalId: 'V-29444555', birthDate: '2023-02-30' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION');
    expect(res.body.error.fields).toEqual({ birthDate: 'La fecha no es válida.' });
    expect((await userRow(email)).national_id).toBeNull();
  });

  it('answers 409 NATIONAL_ID_TAKEN for a cédula of another account without showing its data', async () => {
    const email = uniqueEmail();
    const session = await signUpVerified(email);
    const res = await putProfile(session.accessToken, { ...validProfile, nationalId: 'v 10.000.001' });
    expect(res.status).toBe(409);
    expect(res.body.error).toEqual({
      code: 'NATIONAL_ID_TAKEN',
      message: 'Esta cédula ya pertenece a otra cuenta. Si es tuya, recupera la contraseña de esa cuenta.',
      fields: { nationalId: 'Esta cédula ya pertenece a otra cuenta.' },
    });
    expect(JSON.stringify(res.body)).not.toMatch(/Pedro|Daniela|gmail/);
    expect((await userRow(email)).national_id).toBeNull();
  });

  it('asks to fix the email in the list when the cédula is in a roster with another email', async () => {
    const email = uniqueEmail();
    const session = await signUpVerified(email);
    const res = await putProfile(session.accessToken, { ...validProfile, nationalId: 'V-30555777' });
    expect(res.status).toBe(409);
    expect(res.body.error).toEqual({
      code: 'NATIONAL_ID_TAKEN',
      message:
        'Esta cédula está en la lista de inscritos de una institución con otro correo. Pide a tu institución que corrija tu correo en la lista.',
      fields: { nationalId: 'Esta cédula está en una lista de inscritos con otro correo.' },
    });
    expect(JSON.stringify(res.body)).not.toMatch(/Daniela|Suárez|gmail|UNERG/);
    expect((await userRow(email)).national_id).toBeNull();
  });

  it('activates the invited memberships and enrollments of a claimed roster account (CU-01 paso 9)', async () => {
    // Daniela (user 9) is preloaded with an invited membership in UNERG and an invited enrollment in section 1.
    const invitedAt = '2026-10-01T08:00:00';
    await ctx.pool.query('UPDATE enrollment SET enrolled_at = $1 WHERE student_id = 9', [invitedAt]);
    const reg = await register('daniela.suarez@gmail.com');
    const verified = await verify(reg.body.accessToken, ctx.mail.lastCode('daniela.suarez@gmail.com'));
    expect(verified.body.user).toMatchObject({
      emailVerified: true,
      profileComplete: false, // the roster data is shown to be reviewed in step 3
      nationalId: 'V-30555777',
      firstNames: 'Daniela',
      lastNames: 'Suárez',
      memberships: [
        {
          institutionId: 1,
          institutionName: 'Universidad Nacional Experimental Rómulo Gallegos (UNERG)',
          role: 'student',
          status: 'invited',
          areaId: null,
        },
      ],
    });

    const res = await putProfile(verified.body.accessToken, {
      nationalId: 'V-30555777',
      firstNames: 'Daniela',
      lastNames: 'Suárez Mora',
    });
    expect(res.status).toBe(200);
    expect(res.body.user).toMatchObject({
      profileComplete: true,
      lastNames: 'Suárez Mora',
      memberships: [expect.objectContaining({ institutionId: 1, status: 'active' })],
    });
    const membership = await ctx.pool.query('SELECT status FROM membership WHERE user_id = 9');
    expect(membership.rows).toEqual([{ status: 'active' }]);
    const enrollment = await ctx.pool.query('SELECT status, enrolled_at > $1::timestamp AS moved FROM enrollment WHERE student_id = 9', [invitedAt]);
    expect(enrollment.rows).toEqual([{ status: 'active', moved: true }]); // enrolled_at: when she got in, not when she was invited
  });

  it('repeats the whole step when PostgreSQL stops the activation of an enrollment by a deadlock', async () => {
    const email = 'lista.interbloqueo@unerg.edu.ve';
    const id = await insertPreloaded(email, null);
    await ctx.pool.query(`INSERT INTO enrollment (section_id, student_id, status) VALUES (1, $1, 'invited')`, [id]);
    const session = await signUpVerified(email);
    // Only the first try fails: a sequence is not undone with the transaction.
    await ctx.pool.query(`
      CREATE SEQUENCE activation_tries;
      CREATE FUNCTION stop_first_try() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF nextval('activation_tries') = 1 THEN RAISE EXCEPTION 'deadlock detected' USING ERRCODE = '40P01'; END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER stop_first_try BEFORE UPDATE ON enrollment FOR EACH ROW WHEN (NEW.student_id = ${id})
        EXECUTE FUNCTION stop_first_try()`);
    try {
      expect((await putProfile(session.accessToken, { ...validProfile, nationalId: 'V-29111333' })).status).toBe(200);
      const { rows } = await ctx.pool.query(
        `SELECT status, (SELECT last_value::int FROM activation_tries) AS tries FROM enrollment WHERE student_id = $1`,
        [id],
      );
      expect(rows).toEqual([{ status: 'active', tries: 2 }]);
    } finally {
      await ctx.pool.query('DROP TRIGGER stop_first_try ON enrollment; DROP FUNCTION stop_first_try(); DROP SEQUENCE activation_tries');
    }
  });

  it('leaves an enrollment invited when its section is full and still activates the rest', async () => {
    const email = 'lista.llena@unerg.edu.ve';
    const id = await insertPreloaded(email, null);
    const { rows } = await ctx.pool.query(
      `INSERT INTO section (subject_id, term_id, name, join_code, capacity) VALUES (1, 1, 'Sección llena', 'ZZ2345', 1)
       RETURNING section_id`,
    );
    const sectionId = rows[0].section_id;
    await ctx.pool.query(`INSERT INTO enrollment (section_id, student_id, status) VALUES ($1, 3, 'active'), ($1, $2, 'invited')`, [
      sectionId,
      id,
    ]);
    await ctx.pool.query(`INSERT INTO enrollment (section_id, student_id, status) VALUES (1, $1, 'invited')`, [id]);

    const session = await signUpVerified(email);
    const res = await putProfile(session.accessToken, { ...validProfile, nationalId: 'V-29111222' });

    expect(res.status).toBe(200);
    const enrollments = await ctx.pool.query(
      'SELECT section_id, status FROM enrollment WHERE student_id = $1 ORDER BY section_id',
      [id],
    );
    expect(enrollments.rows).toEqual([
      { section_id: 1, status: 'active' },
      { section_id: sectionId, status: 'invited' },
    ]);
    const membership = await ctx.pool.query('SELECT status FROM membership WHERE user_id = $1', [id]);
    expect(membership.rows).toEqual([{ status: 'active' }]);
    expect(res.body.user.profileComplete).toBe(true);
  });
});

describe('GET /me', () => {
  it('returns the contract shape, lists only invited/pending/active memberships and never the password hash', async () => {
    const email = uniqueEmail();
    const session = await signUpVerified(email);
    await putProfile(session.accessToken, { ...validProfile, nationalId: 'V-29333444' });
    const id = session.user.id;
    await ctx.pool.query(
      `INSERT INTO membership (user_id, institution_id, role, status) VALUES
         ($1, 1, 'teacher', 'pending'), ($1, 2, 'student', 'active'), ($1, 1, 'student', 'removed')`,
      [id],
    );

    const res = await me(session.accessToken);
    expect(res.status).toBe(200);
    expect(Object.keys(res.body)).toEqual(['user']);
    expect(Object.keys(res.body.user).sort()).toEqual(
      [
        'id',
        'email',
        'emailVerified',
        'profileComplete',
        'nationalId',
        'firstNames',
        'lastNames',
        'birthDate',
        'sex',
        'onboardingCompleted',
        'desiredRetention',
        'timeFactor',
        'dailyNewLimit',
        'notificationsEnabled',
        'vibrationEnabled',
        'reminderTime',
        'showNamePublicly',
        'memberships',
        'enrollments',
      ].sort(),
    );
    expect(JSON.stringify(res.body)).not.toMatch(/password|\$2[aby]\$/i);
    expect(res.body.user.memberships).toEqual(
      expect.arrayContaining([
        {
          institutionId: 1,
          institutionName: 'Universidad Nacional Experimental Rómulo Gallegos (UNERG)',
          institutionType: 'university',
          role: 'teacher',
          status: 'pending',
          areaId: null,
          sectionCount: 0,
        },
        {
          institutionId: 2,
          institutionName: 'Curso de Inglés Nivel 1 – Academia Llanos',
          institutionType: 'course',
          role: 'student',
          status: 'active',
          areaId: null,
          sectionCount: 0,
        },
      ]),
    );
    expect(res.body.user.memberships).toHaveLength(2);
  });
});

describe('POST /auth/login', () => {
  it('signs in an unverified account too, any email case', async () => {
    const email = uniqueEmail();
    await register(email);
    const res = await login(email.toUpperCase());
    expect(res.status).toBe(200);
    expect(res.body.user).toMatchObject({ email, emailVerified: false });
    expect(res.body.accessToken).toBeTruthy();
  });

  it('gives the same 401 for a wrong password, an unknown email and a preloaded account without password', async () => {
    await insertPreloaded('sin.clave@unerg.edu.ve', 'V-29555666');
    const verified = await signUpVerified();
    const verifiedEmail = (await me(verified.accessToken)).body.user.email;
    const results = [
      await login(verifiedEmail, 'otra-clave-123'),
      await login('nadie@unerg.edu.ve', 'otra-clave-123'),
      await login('sin.clave@unerg.edu.ve', 'otra-clave-123'),
      await login('luis.perez@gmail.com', 'cualquier-clave'), // sample data placeholder hash
    ];
    for (const res of results) {
      expect(res.status).toBe(401);
      expect(res.body.error).toEqual({
        code: 'INVALID_CREDENTIALS',
        message: 'El correo o la contraseña no son correctos.',
      });
    }
  });

  it('blocks deactivated accounts with 403 ACCOUNT_DISABLED', async () => {
    const email = uniqueEmail();
    await register(email);
    await ctx.pool.query('UPDATE app_user SET is_active = FALSE WHERE email = $1', [email]);
    const res = await login(email);
    expect(res.status).toBe(403);
    expect(res.body.error).toEqual({ code: 'ACCOUNT_DISABLED', message: 'Tu cuenta está desactivada. Comunícate con el equipo de Memora.' });
    const app = createApp({ ...ctx.config, supportEmail: 'ayuda@example.com' }, ctx.pool, { rateLimits: 'off' });
    const withSupport = await request(app).post('/auth/login').send({ email, password: PASSWORD });
    expect(withSupport.body.error.message).toBe('Tu cuenta está desactivada. Escribe a ayuda@example.com.');
  });
});

describe('tokens (GET /me, POST /auth/refresh)', () => {
  it('rejects missing, forged, refresh-type and expired tokens', async () => {
    const { body } = await register(uniqueEmail());
    const forged = await new SignJWT({ typ: 'access' })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(String(body.user.id))
      .setExpirationTime('15m')
      .sign(new TextEncoder().encode('another-secret-another-secret-12345'));
    const expired = await new SignJWT({ typ: 'access' })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(String(body.user.id))
      .setExpirationTime(Math.floor(Date.now() / 1000) - 10)
      .sign(new TextEncoder().encode(ctx.config.jwtSecret));

    const none = await request(ctx.app).get('/me');
    expect(none.status).toBe(401);
    expect(none.body.error.code).toBe('UNAUTHENTICATED');
    for (const token of [forged, body.refreshToken, expired]) {
      const res = await me(token);
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('SESSION_EXPIRED');
    }
  });

  it('cuts access immediately when the account is deactivated', async () => {
    const email = uniqueEmail();
    const reg = await register(email);
    await ctx.pool.query('UPDATE app_user SET is_active = FALSE WHERE email = $1', [email]);
    expect((await me(reg.body.accessToken)).status).toBe(403);
    expect((await resend(reg.body.accessToken)).status).toBe(403);
    const refreshed = await request(ctx.app).post('/auth/refresh').send({ refreshToken: reg.body.refreshToken });
    expect(refreshed.status).toBe(403);
    expect(refreshed.body.error.code).toBe('ACCOUNT_DISABLED');
  });

  it('exchanges a refresh token for a new session and rejects an access token there', async () => {
    const session = await signUpVerified();
    const ok = await request(ctx.app).post('/auth/refresh').send({ refreshToken: session.refreshToken });
    expect(ok.status).toBe(200);
    expect(ok.body.user).toMatchObject({ id: session.user.id, emailVerified: true });
    expect(ok.body.accessToken).toBeTruthy();
    const wrongType = await request(ctx.app).post('/auth/refresh').send({ refreshToken: session.accessToken });
    expect(wrongType.status).toBe(401);
    expect(wrongType.body.error.code).toBe('SESSION_EXPIRED');
  });
});

describe('deleteStaleUnverifiedAccounts (cuentas del paso 1 sin verificar a los 7 días)', () => {
  it('deletes only self-registered unverified accounts older than 7 days', async () => {
    const insert = (email: string, sql: string) =>
      ctx.pool.query(
        `INSERT INTO app_user (email, password_hash, email_verified_at, national_id, first_names, last_names, created_at)
         VALUES ($1, ${sql}) RETURNING user_id`,
        [email],
      );
    const old = `LOCALTIMESTAMP - INTERVAL '8 days'`;
    const stale = (await insert('viejo@unerg.edu.ve', `'$2b$12$hash', NULL, NULL, NULL, NULL, ${old}`)).rows[0].user_id;
    await ctx.pool.query(
      `INSERT INTO email_code (user_id, purpose, code_hash, created_at, expires_at)
       VALUES ($1, 'verify_email', 'x', ${old}, ${old} + INTERVAL '15 minutes')`,
      [stale],
    );
    await insert('reciente@unerg.edu.ve', `'$2b$12$hash', NULL, NULL, NULL, NULL, LOCALTIMESTAMP - INTERVAL '6 days'`);
    await insert('verificado@unerg.edu.ve', `'$2b$12$hash', ${old}, NULL, NULL, NULL, ${old}`);
    await insert('con.datos@unerg.edu.ve', `'$2b$12$hash', NULL, 'V-29777888', 'A', 'B', ${old}`);
    await insert('precargado.viejo@unerg.edu.ve', `NULL, NULL, NULL, NULL, NULL, ${old}`);
    const claimedRoster = await insertPreloaded('reclamado.lista@unerg.edu.ve', null);
    await ctx.pool.query(
      `UPDATE app_user SET password_hash = '$2b$12$hash', created_at = ${old} WHERE user_id = $1`,
      [claimedRoster],
    );
    const before = await countUsers();

    const deleted = await deleteStaleUnverifiedAccounts(ctx.pool, new Date());

    expect(deleted).toBe(1);
    expect(await countUsers()).toBe(before - 1);
    expect(await userRow('viejo@unerg.edu.ve')).toBeUndefined();
    expect((await ctx.pool.query('SELECT 1 FROM email_code WHERE user_id = $1', [stale])).rowCount).toBe(0);
    for (const kept of [
      'reciente@unerg.edu.ve',
      'verificado@unerg.edu.ve',
      'con.datos@unerg.edu.ve',
      'precargado.viejo@unerg.edu.ve',
      'reclamado.lista@unerg.edu.ve',
      'daniela.suarez@gmail.com',
    ]) {
      expect(await userRow(kept)).toBeDefined();
    }
  });
});

describe('sessions are bound to the current password (repeating step 1)', () => {
  /** Every use of the old session must answer 401 SESSION_EXPIRED and reveal nothing. */
  async function expectRevoked(session: { accessToken: string; refreshToken: string }, code: string) {
    const results = [
      await me(session.accessToken),
      await refresh(session.refreshToken),
      await putProfile(session.accessToken, { ...validProfile, nationalId: 'V-29000999' }),
      await verify(session.accessToken, code),
    ];
    for (const res of results) {
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('SESSION_EXPIRED');
      expect(JSON.stringify(res.body)).not.toMatch(/nationalId|memberships|accessToken/);
    }
  }

  it('revokes the tokens issued before another person replaced the password of an unverified account', async () => {
    const email = uniqueEmail();
    const attacker = (await register(email, 'clave-atacante-1')).body;
    const owner = (await register(email, 'clave-duena-22')).body;
    const code = ctx.mail.lastCode(email);
    const verified = await verify(owner.accessToken, code);
    expect(verified.status).toBe(200);
    const completed = await putProfile(verified.body.accessToken, { ...validProfile, nationalId: 'V-28111222' });
    expect(completed.status).toBe(200);

    await expectRevoked(attacker, code);
    expect((await userRow(email)).national_id).toBe('V-28111222');
  });

  it('never shows preloaded roster data to whoever registered the email before its owner', async () => {
    const email = 'precargada.robada@unerg.edu.ve';
    await insertPreloaded(email, 'V-28333444');
    const attacker = (await register(email, 'clave-atacante-1')).body;
    const owner = (await register(email, 'clave-duena-22')).body;
    const code = ctx.mail.lastCode(email);
    const verified = await verify(owner.accessToken, code);
    expect(verified.status).toBe(200);
    expect(verified.body.user.memberships).toHaveLength(1);
    const completed = await putProfile(verified.body.accessToken, {
      nationalId: 'V-28333444',
      firstNames: 'Precargada',
      lastNames: 'De Lista',
    });
    expect(completed.status).toBe(200);

    await expectRevoked(attacker, code);
  });

  it('keeps the owner signed in through verification and profile completion', async () => {
    const email = uniqueEmail();
    const reg = (await register(email)).body;
    const verified = await verify(reg.accessToken, ctx.mail.lastCode(email));
    expect(verified.status).toBe(200);
    expect((await me(reg.accessToken)).status).toBe(200);
    expect((await refresh(reg.refreshToken)).status).toBe(200);

    const completed = await putProfile(verified.body.accessToken, { ...validProfile, nationalId: 'V-28555666' });
    expect(completed.status).toBe(200);
    for (const session of [reg, verified.body]) {
      const res = await me(session.accessToken);
      expect(res.status).toBe(200);
      expect(res.body.user).toMatchObject({ profileComplete: true, nationalId: 'V-28555666' });
      expect((await refresh(session.refreshToken)).status).toBe(200);
    }
  });
});

describe('repeating step 1 obeys the 60 s resend cooldown', () => {
  it('sends at most one email for two registrations within 60 s and keeps the same code valid', async () => {
    const email = uniqueEmail();
    const sentBefore = ctx.mail.sent.length;
    await register(email, 'primera-clave-1');
    const code = ctx.mail.lastCode(email);
    const second = await register(email, 'segunda-clave-2');

    expect(second.status).toBe(201);
    expect(ctx.mail.sent.length).toBe(sentBefore + 1);
    expect(await codeRows(email)).toHaveLength(1);
    expect((await login(email, 'segunda-clave-2')).status).toBe(200);
    expect((await verify(second.body.accessToken, code)).status).toBe(200);
  });

  it('does not reset the attempts of an exhausted code until the cooldown passes', async () => {
    const email = uniqueEmail();
    const first = (await register(email)).body;
    const right = ctx.mail.lastCode(email);
    for (let i = 0; i < 5; i += 1) await verify(first.accessToken, wrongCode(right));
    const sentBefore = ctx.mail.sent.length;

    const again = await register(email);
    expect(again.status).toBe(201);
    expect(ctx.mail.sent.length).toBe(sentBefore);
    expect((await verify(again.body.accessToken, right)).status).toBe(410);
    expect((await codeRows(email)).map((c) => c.attempts)).toEqual([5]);

    await backdateCodes(email, 61);
    const later = await register(email);
    expect(later.status).toBe(201);
    expect(ctx.mail.sent.length).toBe(sentBefore + 1);
    const codes = await codeRows(email);
    expect(codes).toHaveLength(1);
    expect(codes[0]).toMatchObject({ attempts: 0, used_at: null });
    const fresh = ctx.mail.lastCode(email);
    const wrong = await verify(later.body.accessToken, wrongCode(fresh));
    expect(wrong.body.error.attemptsLeft).toBe(4);
    expect((await verify(later.body.accessToken, fresh)).status).toBe(200);
  });
});

describe('HTTP basics', () => {
  it('answers malformed JSON and unknown routes in Spanish', async () => {
    const bad = await request(ctx.app).post('/auth/login').set('Content-Type', 'application/json').send('{oops');
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('INVALID_JSON');
    const missing = await request(ctx.app).get('/nada');
    expect(missing.status).toBe(404);
  });
});
