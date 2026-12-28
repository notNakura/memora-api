// PATCH /me (start guide, RF-53) and the onboarding fields of { user } (memberships and enrollments).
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

const patchMe = (token: string, body: object) =>
  request(ctx.app).patch('/me').set('Authorization', `Bearer ${token}`).send(body);
const me = (token: string) => request(ctx.app).get('/me').set('Authorization', `Bearer ${token}`);
const onboardingRow = async (id: number) =>
  (await ctx.pool.query('SELECT onboarding_completed FROM app_user WHERE user_id = $1', [id])).rows[0]
    .onboarding_completed;

describe('PATCH /me', () => {
  it('marks the start guide as seen and returns { user }', async () => {
    const person = await signUpComplete(ctx);
    expect(await onboardingRow(person.id)).toBe(false);

    const res = await patchMe(person.accessToken, { onboardingCompleted: true });

    expect(res.status).toBe(200);
    expect(Object.keys(res.body)).toEqual(['user']);
    expect(res.body.user).toMatchObject({ id: person.id, onboardingCompleted: true, enrollments: [] });
    expect(await onboardingRow(person.id)).toBe(true);
    expect((await me(person.accessToken)).body.user.onboardingCompleted).toBe(true);
  });

  it('rejects anything other than onboardingCompleted: true without changing the row', async () => {
    const person = await signUpComplete(ctx);
    for (const body of [{}, { onboardingCompleted: false }, { onboardingCompleted: 'yes' }]) {
      const res = await patchMe(person.accessToken, body);
      expect(res.status).toBe(400);
      expect(res.body.error).toMatchObject({ code: 'VALIDATION', fields: { onboardingCompleted: expect.any(String) } });
    }
    expect(await onboardingRow(person.id)).toBe(false);
  });

  it('requires a session', async () => {
    const res = await request(ctx.app).patch('/me').send({ onboardingCompleted: true });
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('UNAUTHENTICATED');
  });

  it('answers 403 PROFILE_INCOMPLETE before the email is verified or the profile is complete', async () => {
    const email = 'guia.incompleta@unerg.edu.ve';
    const reg = await request(ctx.app).post('/auth/register').send({ email, password: 'clave-segura-1' });
    const unverified = await patchMe(reg.body.accessToken, { onboardingCompleted: true });
    expect(unverified.status).toBe(403);
    expect(unverified.body.error).toEqual({
      code: 'PROFILE_INCOMPLETE',
      message: 'Completa tus datos para continuar.',
    });

    const verified = await request(ctx.app)
      .post('/auth/email/verify')
      .set('Authorization', `Bearer ${reg.body.accessToken}`)
      .send({ code: ctx.mail.lastCode(email) });
    const noProfile = await patchMe(verified.body.accessToken, { onboardingCompleted: true });
    expect(noProfile.status).toBe(403);
    expect(noProfile.body.error.code).toBe('PROFILE_INCOMPLETE');
    const row = await ctx.pool.query('SELECT onboarding_completed FROM app_user WHERE email = $1', [email]);
    expect(row.rows[0].onboarding_completed).toBe(false);
  });
});

describe('GET /me onboarding fields', () => {
  it('counts the sections a person teaches in their teacher membership, and those they study in the student one', async () => {
    const person = await signUpComplete(ctx);
    await ctx.pool.query(
      `INSERT INTO membership (user_id, institution_id, role, status) VALUES ($1, 1, 'teacher', 'active'), ($1, 1, 'student', 'active')`,
      [person.id],
    );
    const { rows } = await ctx.pool.query(
      `INSERT INTO section (subject_id, term_id, name, join_code, teacher_id, is_archived) VALUES
         (1, 1, 'Dicta 1', 'MED234', $1, FALSE), (2, 1, 'Dicta 2', 'MEE234', $1, FALSE),
         (2, 1, 'Dicta 3', 'MEF234', $1, TRUE), (1, 1, 'Estudia', 'MEG234', NULL, FALSE)
       RETURNING section_id`,
      [person.id],
    );
    await ctx.pool.query('INSERT INTO enrollment (section_id, student_id) VALUES ($1, $2)', [rows[3].section_id, person.id]);
    const res = await me(person.accessToken);
    expect(res.body.user.memberships.map((m: { role: string; sectionCount: number }) => [m.role, m.sectionCount])).toEqual([
      ['teacher', 2],
      ['student', 1],
    ]);
  });

  it('adds institutionType and sectionCount to memberships and lists invited/pending/active enrollments', async () => {
    const person = await signUpComplete(ctx);
    const id = person.id;
    await ctx.pool.query(
      `INSERT INTO membership (user_id, institution_id, role, status) VALUES ($1, 1, 'student', 'active'), ($1, 2, 'student', 'pending')`,
      [id],
    );
    const { rows } = await ctx.pool.query(
      `INSERT INTO section (subject_id, term_id, name, join_code) VALUES
         (1, 1, 'Sección 7', 'MEA234'), (2, 1, 'Sección 8', 'MEB234'), (1, 1, 'Sección 9', 'MEC234')
       RETURNING section_id`,
    );
    const [s7, s8, s9] = rows.map((r) => r.section_id as number);
    await ctx.pool.query(
      `INSERT INTO enrollment (section_id, student_id, status, ended_at) VALUES
         ($2, $1, 'active', NULL), ($3, $1, 'pending', NULL), ($4, $1, 'left', LOCALTIMESTAMP)`,
      [id, s7, s8, s9],
    );

    const res = await me(person.accessToken);

    expect(res.status).toBe(200);
    expect(res.body.user.memberships).toEqual([
      {
        institutionId: 1,
        institutionName: 'Universidad Nacional Experimental Rómulo Gallegos (UNERG)',
        institutionType: 'university',
        role: 'student',
        status: 'active',
        areaId: null,
        sectionCount: 1,
      },
      {
        institutionId: 2,
        institutionName: 'Curso de Inglés Nivel 1 – Academia Llanos',
        institutionType: 'course',
        role: 'student',
        status: 'pending',
        areaId: null,
        sectionCount: 0,
      },
    ]);
    expect(res.body.user.enrollments).toEqual([
      {
        sectionId: s7,
        institutionId: 1,
        subjectName: 'Sistemas de Información III',
        sectionName: 'Sección 7',
        teacherName: null,
        status: 'active',
      },
      {
        sectionId: s8,
        institutionId: 1,
        subjectName: 'Anatomía Dental',
        sectionName: 'Sección 8',
        teacherName: null,
        status: 'pending',
      },
    ]);
  });
});

// Perfil (21) and Ajustes y cuenta (23): preferences and personal data.
describe('PATCH /me/preferences', () => {
  const patchPreferences = (token: string, body: unknown) =>
    request(ctx.app).patch('/me/preferences').set('Authorization', `Bearer ${token}`).send(body as object);
  const preferenceRow = async (id: number) =>
    (
      await ctx.pool.query(
        `SELECT desired_retention::float8 AS desired_retention, time_factor::float8 AS time_factor, daily_new_limit,
                notifications_enabled, vibration_enabled, to_char(reminder_time, 'HH24:MI') AS reminder_time,
                show_name_publicly
         FROM app_user WHERE user_id = $1`,
        [id],
      )
    ).rows[0];
  const defaults = {
    desired_retention: 0.9,
    time_factor: 1,
    daily_new_limit: 20,
    notifications_enabled: true,
    vibration_enabled: true,
    reminder_time: '19:00',
    show_name_publicly: true,
  };

  it('returns the default preferences in { user }', async () => {
    const person = await signUpComplete(ctx);
    const res = await me(person.accessToken);
    expect(res.body.user).toMatchObject({
      desiredRetention: 0.9,
      timeFactor: 1,
      dailyNewLimit: 20,
      notificationsEnabled: true,
      vibrationEnabled: true,
      reminderTime: '19:00',
      showNamePublicly: true,
    });
  });

  it.each([
    ['desiredRetention', 0.95, { desired_retention: 0.95 }],
    ['desiredRetention', 0.7, { desired_retention: 0.7 }],
    ['desiredRetention', 0.97, { desired_retention: 0.97 }],
    ['timeFactor', 1.5, { time_factor: 1.5 }],
    ['timeFactor', 3, { time_factor: 3 }],
    ['dailyNewLimit', 0, { daily_new_limit: 0 }],
    ['dailyNewLimit', 200, { daily_new_limit: 200 }],
    ['notificationsEnabled', false, { notifications_enabled: false }],
    ['vibrationEnabled', false, { vibration_enabled: false }],
    ['reminderTime', '07:30', { reminder_time: '07:30' }],
    ['showNamePublicly', false, { show_name_publicly: false }],
  ])('saves %s = %s alone and returns it in { user }', async (field, value, row) => {
    const person = await signUpComplete(ctx);

    const res = await patchPreferences(person.accessToken, { [field]: value });

    expect(res.status).toBe(200);
    expect(Object.keys(res.body)).toEqual(['user']);
    expect(res.body.user).toMatchObject({ id: person.id, [field]: value });
    expect(await preferenceRow(person.id)).toEqual({ ...defaults, ...row });
  });

  it('saves several fields at once', async () => {
    const person = await signUpComplete(ctx);
    const res = await patchPreferences(person.accessToken, { dailyNewLimit: 35, vibrationEnabled: false });
    expect(res.status).toBe(200);
    expect(res.body.user).toMatchObject({ dailyNewLimit: 35, vibrationEnabled: false, desiredRetention: 0.9 });
    expect(await preferenceRow(person.id)).toEqual({ ...defaults, daily_new_limit: 35, vibration_enabled: false });
  });

  it.each([
    ['desiredRetention', 0.69, 'La meta de retención debe estar entre 70 % y 97 %.'],
    ['desiredRetention', 0.98, 'La meta de retención debe estar entre 70 % y 97 %.'],
    ['desiredRetention', '0.9', 'La meta de retención debe estar entre 70 % y 97 %.'],
    ['timeFactor', 0.99, 'El tiempo extendido debe estar entre 1 y 3 veces el tiempo normal.'],
    ['timeFactor', 3.01, 'El tiempo extendido debe estar entre 1 y 3 veces el tiempo normal.'],
    ['dailyNewLimit', -1, 'Las tarjetas nuevas por día deben ser un número entero entre 0 y 200.'],
    ['dailyNewLimit', 201, 'Las tarjetas nuevas por día deben ser un número entero entre 0 y 200.'],
    ['dailyNewLimit', 2.5, 'Las tarjetas nuevas por día deben ser un número entero entre 0 y 200.'],
    ['notificationsEnabled', 'yes', 'Elige activado o desactivado.'],
    ['vibrationEnabled', null, 'Elige activado o desactivado.'],
    ['showNamePublicly', 1, 'Elige activado o desactivado.'],
    ['reminderTime', '7:30', 'Escribe la hora del recordatorio como HH:MM.'],
    ['reminderTime', '24:00', 'Escribe la hora del recordatorio como HH:MM.'],
    ['reminderTime', '19:60', 'Escribe la hora del recordatorio como HH:MM.'],
  ])('rejects %s = %j with 400 VALIDATION and changes nothing', async (field, value, message) => {
    const person = await signUpComplete(ctx);

    const res = await patchPreferences(person.accessToken, { [field]: value, dailyNewLimit: field === 'dailyNewLimit' ? value : 10 });

    expect(res.status).toBe(400);
    expect(res.body.error).toEqual({ code: 'VALIDATION', message: 'Revisa los datos marcados.', fields: { [field]: message } });
    expect(await preferenceRow(person.id)).toEqual(defaults);
  });

  it('rejects an empty body and unknown fields', async () => {
    const person = await signUpComplete(ctx);
    const empty = await patchPreferences(person.accessToken, {});
    expect(empty.status).toBe(400);
    expect(empty.body.error).toEqual({
      code: 'VALIDATION',
      message: 'Revisa los datos marcados.',
      fields: { _: 'Envía al menos un ajuste.' },
    });
    const unknown = await patchPreferences(person.accessToken, { soundEnabled: true });
    expect(unknown.status).toBe(400);
    expect(unknown.body.error.code).toBe('VALIDATION');
    expect(await preferenceRow(person.id)).toEqual(defaults);
  });

  it('requires a session and a complete profile', async () => {
    expect((await request(ctx.app).patch('/me/preferences').send({ dailyNewLimit: 5 })).status).toBe(401);
    const email = 'ajustes.incompletos@unerg.edu.ve';
    const reg = await request(ctx.app).post('/auth/register').send({ email, password: 'clave-segura-1' });
    const res = await patchPreferences(reg.body.accessToken, { dailyNewLimit: 5 });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('PROFILE_INCOMPLETE');
    const row = await ctx.pool.query('SELECT daily_new_limit FROM app_user WHERE email = $1', [email]);
    expect(row.rows[0].daily_new_limit).toBe(20);
  });
});
