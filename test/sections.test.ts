// Joining a section with its 6-character code (screen 5, RF-04, RF-60, RF-63, RF-65, CU-35).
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
let codeCounter = 100;
/** A unique valid code: digits 2-9 and letters without I or O. */
const nextCode = (length: number) => {
  codeCounter += 1;
  let n = codeCounter;
  let out = '';
  for (let i = 0; i < length; i += 1) {
    out = ALPHABET[n % ALPHABET.length] + out;
    n = Math.floor(n / ALPHABET.length);
  }
  return out.replace(/^2/, 'Q');
};

type SectionOptions = {
  mode?: 'open' | 'approval' | 'roster';
  capacity?: number | null;
  expiresInDays?: number | null;
  archived?: boolean;
  teacherId?: number | null;
  institutionStatus?: 'active' | 'suspended';
};

/** Inserts an institution (with its own admin), area, subject, term and section; returns their ids. */
async function insertSection(options: SectionOptions = {}) {
  const admin = await signUpComplete(ctx, { firstNames: 'Admin', lastNames: 'De Prueba' });
  const inst = await ctx.pool.query(
    `INSERT INTO institution (name, type, join_code, status, created_by) VALUES ($1, 'university', $2, $3, $4)
     RETURNING institution_id`,
    [`Universidad ${nextCode(4)}`, nextCode(8), options.institutionStatus ?? 'active', admin.id],
  );
  const institutionId = inst.rows[0].institution_id as number;
  await ctx.pool.query(
    `INSERT INTO membership (user_id, institution_id, role, status) VALUES ($1, $2, 'institution_admin', 'active')`,
    [admin.id, institutionId],
  );
  const area = await ctx.pool.query(
    `INSERT INTO area (institution_id, name) VALUES ($1, 'Odontología') RETURNING area_id`,
    [institutionId],
  );
  const areaId = area.rows[0].area_id as number;
  const subject = await ctx.pool.query(
    `INSERT INTO subject (area_id, code, name) VALUES ($1, 'ANAT', 'Anatomía Dental') RETURNING subject_id`,
    [areaId],
  );
  const term = await ctx.pool.query(
    `INSERT INTO academic_term (institution_id, name, starts_on, ends_on) VALUES ($1, '2026-II', '2026-09-14', '2027-01-29')
     RETURNING term_id`,
    [institutionId],
  );
  const code = nextCode(6);
  const expires = options.expiresInDays ?? null;
  const section = await ctx.pool.query(
    `INSERT INTO section (subject_id, term_id, teacher_id, name, join_code, code_expires_at, join_mode, capacity, is_archived)
     VALUES ($1, $2, $3, 'Sección 2', $4,
             CASE WHEN $5::int IS NULL THEN NULL ELSE LOCALTIMESTAMP + make_interval(days => $5::int) END,
             $6, $7, $8)
     RETURNING section_id`,
    [
      subject.rows[0].subject_id,
      term.rows[0].term_id,
      options.teacherId === undefined ? null : options.teacherId,
      code,
      expires,
      options.mode ?? 'roster',
      options.capacity ?? null,
      options.archived ?? false,
    ],
  );
  return { institutionId, adminId: admin.id, sectionId: section.rows[0].section_id as number, code };
}

const lookup = (token: string, code: string) =>
  request(ctx.app).get(`/sections/by-code/${encodeURIComponent(code)}`).set('Authorization', `Bearer ${token}`);
const join = (token: string, code: unknown) =>
  request(ctx.app).post('/sections/join').set('Authorization', `Bearer ${token}`).send({ code });

const enrollmentRows = async (userId: number) =>
  (
    await ctx.pool.query('SELECT section_id, status FROM enrollment WHERE student_id = $1 ORDER BY section_id', [
      userId,
    ])
  ).rows;
const membershipRows = async (userId: number) =>
  (
    await ctx.pool.query(
      'SELECT institution_id, role, status FROM membership WHERE user_id = $1 ORDER BY membership_id',
      [userId],
    )
  ).rows;
const notificationRows = async (userId: number) =>
  (await ctx.pool.query('SELECT type, title, body, link FROM notification WHERE user_id = $1', [userId])).rows;

describe('GET /sections/by-code/:code', () => {
  it('previews the section with the teacher display name, counts and the outcome', async () => {
    const teacher = await signUpComplete(ctx, { firstNames: 'María', lastNames: 'Hernández' });
    const s = await insertSection({ mode: 'open', teacherId: teacher.id });
    const deck = await ctx.pool.query(
      `INSERT INTO deck (author_id, subject_id, name) VALUES ($1, (SELECT subject_id FROM section WHERE section_id = $2), 'Mazo')
       RETURNING deck_id`,
      [teacher.id, s.sectionId],
    );
    const deckId = deck.rows[0].deck_id;
    await ctx.pool.query('INSERT INTO deck_assignment (deck_id, section_id) VALUES ($1, $2)', [deckId, s.sectionId]);
    await ctx.pool.query(
      `INSERT INTO assessment (deck_id, section_id, type, status, title) VALUES
         ($1, $2, 'teacher', 'published', 'Uno'), ($1, $2, 'teacher', 'draft', 'Borrador')`,
      [deckId, s.sectionId],
    );
    const student = await signUpComplete(ctx);

    const res = await lookup(student.accessToken, ` ${s.code.toLowerCase().slice(0, 3)} ${s.code.toLowerCase().slice(3)}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      section: {
        code: s.code,
        institutionName: expect.stringMatching(/^Universidad /),
        areaName: 'Odontología',
        subjectName: 'Anatomía Dental',
        sectionName: 'Sección 2',
        termName: '2026-II',
        teacherName: 'María Hernández',
        deckCount: 1,
        assessmentCount: 1,
        outcome: 'active',
      },
    });
    expect(JSON.stringify(res.body)).not.toMatch(/@|V-\d|nationalId|email/);
    expect(await enrollmentRows(student.id)).toEqual([]);
  });

  it('predicts pending for approval mode and for roster mode without an invitation, null teacher when unassigned', async () => {
    const student = await signUpComplete(ctx);
    const approval = await insertSection({ mode: 'approval' });
    const roster = await insertSection({ mode: 'roster' });
    const a = await lookup(student.accessToken, approval.code);
    expect(a.body.section).toMatchObject({ outcome: 'pending', teacherName: null, deckCount: 0, assessmentCount: 0 });
    expect((await lookup(student.accessToken, roster.code)).body.section.outcome).toBe('pending');
  });

  it('answers 400 VALIDATION for a wrong format', async () => {
    const student = await signUpComplete(ctx);
    for (const code of ['ABC12', 'ABCDEFG', 'ABCD1O', 'ABC-23']) {
      const res = await lookup(student.accessToken, code);
      expect(res.status).toBe(400);
      expect(res.body.error).toMatchObject({ code: 'VALIDATION', fields: { code: expect.any(String) } });
    }
  });
});

describe('POST /sections/join', () => {
  it('open mode: active enrollment and active student membership in the section institution (RF-60)', async () => {
    const s = await insertSection({ mode: 'open' });
    const student = await signUpComplete(ctx);

    const res = await join(student.accessToken, s.code);

    expect(res.status).toBe(200);
    expect(res.body.result).toBe('active');
    expect(res.body.user.enrollments).toEqual([
      {
        sectionId: s.sectionId,
        institutionId: s.institutionId,
        subjectName: 'Anatomía Dental',
        sectionName: 'Sección 2',
        teacherName: null,
        status: 'active',
      },
    ]);
    expect(res.body.user.memberships).toEqual([
      expect.objectContaining({ institutionId: s.institutionId, role: 'student', status: 'active', sectionCount: 1 }),
    ]);
    expect(await enrollmentRows(student.id)).toEqual([{ section_id: s.sectionId, status: 'active' }]);
    expect(await membershipRows(student.id)).toEqual([
      { institution_id: s.institutionId, role: 'student', status: 'active' },
    ]);
    expect(await notificationRows(s.adminId)).toEqual([]);
  });

  it('approval mode: pending enrollment and membership; notifies the admins and the assigned teacher', async () => {
    const teacher = await signUpComplete(ctx);
    const s = await insertSection({ mode: 'approval', teacherId: teacher.id });
    const student = await signUpComplete(ctx, { firstNames: 'Rita', lastNames: 'Mora' });

    const res = await join(student.accessToken, s.code);

    expect(res.status).toBe(200);
    expect(res.body.result).toBe('pending');
    expect(await enrollmentRows(student.id)).toEqual([{ section_id: s.sectionId, status: 'pending' }]);
    expect(await membershipRows(student.id)).toEqual([
      { institution_id: s.institutionId, role: 'student', status: 'pending' },
    ]);
    const forAdmin = await notificationRows(s.adminId);
    expect(forAdmin).toEqual([
      { type: 'join_request', title: expect.any(String), body: expect.stringContaining('Rita Mora'), link: `usuarios/institucion/${s.institutionId}` },
    ]);
    expect(await notificationRows(teacher.id)).toEqual([
      { type: 'join_request', title: expect.any(String), body: expect.stringContaining('Rita Mora'), link: `solicitudes/seccion/${s.sectionId}` },
    ]);
    expect(await notificationRows(student.id)).toEqual([]);
  });

  it('roster mode with an invited enrollment: enters directly', async () => {
    const s = await insertSection({ mode: 'roster' });
    const student = await signUpComplete(ctx);
    await ctx.pool.query(`INSERT INTO enrollment (section_id, student_id, status) VALUES ($1, $2, 'invited')`, [
      s.sectionId,
      student.id,
    ]);

    expect((await lookup(student.accessToken, s.code)).body.section.outcome).toBe('active');
    const res = await join(student.accessToken, s.code);

    expect(res.status).toBe(200);
    expect(res.body.result).toBe('active');
    expect(await enrollmentRows(student.id)).toEqual([{ section_id: s.sectionId, status: 'active' }]);
    expect(await membershipRows(student.id)).toEqual([
      { institution_id: s.institutionId, role: 'student', status: 'active' },
    ]);
    expect(await notificationRows(s.adminId)).toEqual([]);
  });

  it('roster mode without an invitation: stays pending and notifies the admins', async () => {
    const s = await insertSection({ mode: 'roster' });
    const student = await signUpComplete(ctx);

    const res = await join(student.accessToken, s.code);

    expect(res.body.result).toBe('pending');
    expect(await enrollmentRows(student.id)).toEqual([{ section_id: s.sectionId, status: 'pending' }]);
    expect(await notificationRows(s.adminId)).toHaveLength(1);
  });

  it('keeps an existing active membership when the enrollment stays pending', async () => {
    const s = await insertSection({ mode: 'approval' });
    const student = await signUpComplete(ctx);
    await ctx.pool.query(
      `INSERT INTO membership (user_id, institution_id, role, status) VALUES ($1, $2, 'student', 'active')`,
      [student.id, s.institutionId],
    );

    const res = await join(student.accessToken, s.code);

    expect(res.body.result).toBe('pending');
    expect(await membershipRows(student.id)).toEqual([
      { institution_id: s.institutionId, role: 'student', status: 'active' },
    ]);
  });

  it('already a member (CU-35 6b): answers already and creates nothing', async () => {
    const s = await insertSection({ mode: 'open' });
    const student = await signUpComplete(ctx);
    expect((await join(student.accessToken, s.code)).body.result).toBe('active');

    expect((await lookup(student.accessToken, s.code)).body.section.outcome).toBe('already');
    const again = await join(student.accessToken, s.code);

    expect(again.status).toBe(200);
    expect(again.body.result).toBe('already');
    expect(await enrollmentRows(student.id)).toHaveLength(1);
    expect(await membershipRows(student.id)).toHaveLength(1);

    const pendingSection = await insertSection({ mode: 'approval' });
    await join(student.accessToken, pendingSection.code);
    const pendingAgain = await join(student.accessToken, pendingSection.code);
    expect(pendingAgain.body.result).toBe('already');
    expect(await notificationRows(pendingSection.adminId)).toHaveLength(1);
  });

  it('full section: 409 SECTION_FULL on lookup and join, nothing created (RF-65)', async () => {
    const s = await insertSection({ mode: 'open', capacity: 1 });
    const first = await signUpComplete(ctx);
    expect((await join(first.accessToken, s.code)).body.result).toBe('active');
    const second = await signUpComplete(ctx);

    for (const res of [await lookup(second.accessToken, s.code), await join(second.accessToken, s.code)]) {
      expect(res.status).toBe(409);
      expect(res.body.error).toEqual({ code: 'SECTION_FULL', message: 'Esta sección ya no tiene cupo.' });
    }
    expect(await enrollmentRows(second.id)).toEqual([]);
    expect(await membershipRows(second.id)).toEqual([]);
  });

  it('maps the capacity trigger to SECTION_FULL when an invited enrollment would overflow the section', async () => {
    const s = await insertSection({ mode: 'roster', capacity: 1 });
    const invited = await signUpComplete(ctx);
    const other = await signUpComplete(ctx);
    await ctx.pool.query(
      `INSERT INTO enrollment (section_id, student_id, status) VALUES ($1, $2, 'active'), ($1, $3, 'invited')`,
      [s.sectionId, other.id, invited.id],
    );

    const res = await join(invited.accessToken, s.code);

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('SECTION_FULL');
    expect(await enrollmentRows(invited.id)).toEqual([{ section_id: s.sectionId, status: 'invited' }]);
  });

  it('unknown or archived code: 404 JOIN_CODE_NOT_FOUND', async () => {
    const archived = await insertSection({ mode: 'open', archived: true });
    const student = await signUpComplete(ctx);
    for (const code of ['ZZZZZZ', archived.code]) {
      for (const res of [await lookup(student.accessToken, code), await join(student.accessToken, code)]) {
        expect(res.status).toBe(404);
        expect(res.body.error).toEqual({
          code: 'JOIN_CODE_NOT_FOUND',
          message: 'No encontramos ese código. Revísalo e intenta de nuevo.',
        });
      }
    }
    expect(await enrollmentRows(student.id)).toEqual([]);
  });

  it('expired code: 410 JOIN_CODE_EXPIRED (the sample section SK3A26 expired on 2026-09-30)', async () => {
    const expired = await insertSection({ mode: 'open', expiresInDays: -1 });
    const student = await signUpComplete(ctx);
    for (const code of [expired.code, 'SK3A26']) {
      for (const res of [await lookup(student.accessToken, code), await join(student.accessToken, code)]) {
        expect(res.status).toBe(410);
        expect(res.body.error).toEqual({
          code: 'JOIN_CODE_EXPIRED',
          message: 'Ese código ya venció. Pide uno nuevo a tu institución.',
        });
      }
    }
    expect(await enrollmentRows(student.id)).toEqual([]);
    const valid = await insertSection({ mode: 'open', expiresInDays: 2 });
    expect((await join(student.accessToken, valid.code)).body.result).toBe('active');
  });

  it('suspended institution: 403 INSTITUTION_SUSPENDED', async () => {
    const s = await insertSection({ mode: 'open', institutionStatus: 'suspended' });
    const student = await signUpComplete(ctx);
    for (const res of [await lookup(student.accessToken, s.code), await join(student.accessToken, s.code)]) {
      expect(res.status).toBe(403);
      expect(res.body.error).toEqual({
        code: 'INSTITUTION_SUSPENDED',
        message: 'Esta institución no está disponible por ahora.',
      });
    }
    expect(await enrollmentRows(student.id)).toEqual([]);
  });

  it('validates the body', async () => {
    const student = await signUpComplete(ctx);
    for (const code of [undefined, 123, 'ABC']) {
      const res = await join(student.accessToken, code);
      expect(res.status).toBe(400);
      expect(res.body.error).toMatchObject({ code: 'VALIDATION', fields: { code: expect.any(String) } });
    }
  });

  it('requires a verified email and a complete profile (403 PROFILE_INCOMPLETE)', async () => {
    const s = await insertSection({ mode: 'open' });
    const email = 'seccion.incompleta@unerg.edu.ve';
    const reg = await request(ctx.app).post('/auth/register').send({ email, password: 'clave-segura-1' });
    for (const res of [await lookup(reg.body.accessToken, s.code), await join(reg.body.accessToken, s.code)]) {
      expect(res.status).toBe(403);
      expect(res.body.error).toEqual({ code: 'PROFILE_INCOMPLETE', message: 'Completa tus datos para continuar.' });
    }
    const rows = await ctx.pool.query(
      'SELECT 1 FROM enrollment e JOIN app_user u ON u.user_id = e.student_id WHERE u.email = $1',
      [email],
    );
    expect(rows.rowCount).toBe(0);
    expect((await request(ctx.app).post('/sections/join').send({ code: s.code })).status).toBe(401);
  });
});

// Ajustes y cuenta (23), RF-35: the student leaves a section.
describe('POST /sections/:sectionId/leave', () => {
  const leave = (token: string, sectionId: number | string) =>
    request(ctx.app).post(`/sections/${sectionId}/leave`).set('Authorization', `Bearer ${token}`).send();
  const enrollmentRow = async (sectionId: number, userId: number) =>
    (
      await ctx.pool.query(
        'SELECT status, ended_at IS NOT NULL AS ended FROM enrollment WHERE section_id = $1 AND student_id = $2',
        [sectionId, userId],
      )
    ).rows[0];

  it.each(['active', 'pending', 'invited'])(
    'sets a %s enrollment to left with ended_at, keeps the membership and returns { user }',
    async (status) => {
      const teacher = await signUpComplete(ctx, { firstNames: 'María', lastNames: 'Hernández' });
      const s = await insertSection({ mode: 'open', teacherId: teacher.id });
      const student = await signUpComplete(ctx);
      await ctx.pool.query(`INSERT INTO enrollment (section_id, student_id, status) VALUES ($1, $2, $3)`, [
        s.sectionId,
        student.id,
        status,
      ]);
      await ctx.pool.query(
        `INSERT INTO membership (user_id, institution_id, role, status) VALUES ($1, $2, 'student', 'active')`,
        [student.id, s.institutionId],
      );
      const before = await request(ctx.app).get('/me').set('Authorization', `Bearer ${student.accessToken}`);
      expect(before.body.user.enrollments).toEqual([
        {
          sectionId: s.sectionId,
          institutionId: s.institutionId,
          subjectName: 'Anatomía Dental',
          sectionName: 'Sección 2',
          teacherName: 'María Hernández',
          status,
        },
      ]);

      const res = await leave(student.accessToken, s.sectionId);

      expect(res.status).toBe(200);
      expect(Object.keys(res.body)).toEqual(['user']);
      expect(res.body.user.enrollments).toEqual([]);
      expect(await enrollmentRow(s.sectionId, student.id)).toEqual({ status: 'left', ended: true });
      expect(await membershipRows(student.id)).toEqual([
        { institution_id: s.institutionId, role: 'student', status: 'active' },
      ]);
      const audits = await ctx.pool.query(
        'SELECT institution_id, action, table_name, record_id, old_value, new_value FROM audit_log WHERE user_id = $1',
        [student.id],
      );
      expect(audits.rows).toEqual([
        {
          institution_id: s.institutionId,
          action: 'enrollment_left',
          table_name: 'enrollment',
          record_id: `${s.sectionId}-${student.id}`,
          old_value: JSON.stringify({ status }),
          new_value: JSON.stringify({ status: 'left' }),
        },
      ]);
    },
  );

  it('answers 404 when the caller has no such enrollment, or it already ended, and changes nothing', async () => {
    const s = await insertSection({ mode: 'open' });
    const student = await signUpComplete(ctx);
    const other = await signUpComplete(ctx);
    await ctx.pool.query(`INSERT INTO enrollment (section_id, student_id, status) VALUES ($1, $2, 'active')`, [
      s.sectionId,
      other.id,
    ]);
    await ctx.pool.query(
      `INSERT INTO enrollment (section_id, student_id, status, ended_at) VALUES ($1, $2, 'removed', LOCALTIMESTAMP)`,
      [s.sectionId, student.id],
    );

    for (const sectionId of [s.sectionId, 999999]) {
      const res = await leave(student.accessToken, sectionId);
      expect(res.status).toBe(404);
      expect(res.body.error).toEqual({ code: 'ENROLLMENT_NOT_FOUND', message: 'No estás en esta sección.' });
    }
    expect(await enrollmentRow(s.sectionId, student.id)).toEqual({ status: 'removed', ended: true });
    expect(await enrollmentRow(s.sectionId, other.id)).toEqual({ status: 'active', ended: false });
    expect((await ctx.pool.query('SELECT 1 FROM audit_log WHERE user_id = $1', [student.id])).rows).toEqual([]);
  });

  it('validates the section id and requires a complete profile', async () => {
    const student = await signUpComplete(ctx);
    const bad = await leave(student.accessToken, 'abc');
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatchObject({ code: 'VALIDATION', fields: { sectionId: 'La sección no es válida.' } });
    expect((await request(ctx.app).post('/sections/1/leave')).status).toBe(401);
    const reg = await request(ctx.app)
      .post('/auth/register')
      .send({ email: 'salir.incompleta@unerg.edu.ve', password: 'clave-segura-1' });
    expect((await leave(reg.body.accessToken, 1)).status).toBe(403);
  });
});

describe('removed members cannot let themselves back in', () => {
  it('a person removed from the institution waits for approval even with the code of an open section', async () => {
    const { institutionId, code, sectionId } = await insertSection({ mode: 'open' });
    const person = await signUpComplete(ctx);
    await ctx.pool.query(
      `INSERT INTO membership (user_id, institution_id, role, status) VALUES ($1, $2, 'student', 'removed')`,
      [person.id, institutionId],
    );
    const res = await join(person.accessToken, code);
    expect(res.status).toBe(200);
    expect(res.body.result).toBe('pending');
    expect(await enrollmentRows(person.id)).toEqual([expect.objectContaining({ section_id: sectionId, status: 'pending' })]);
    expect((await membershipRows(person.id)).map((m: { status: string }) => m.status)).not.toContain('active');
  });

  it('a person removed from the section waits for approval even in open mode', async () => {
    const { code, sectionId } = await insertSection({ mode: 'open' });
    const person = await signUpComplete(ctx);
    await ctx.pool.query(
      `INSERT INTO enrollment (section_id, student_id, status, ended_at) VALUES ($1, $2, 'removed', LOCALTIMESTAMP)`,
      [sectionId, person.id],
    );
    const res = await join(person.accessToken, code);
    expect(res.body.result).toBe('pending');
    expect(await enrollmentRows(person.id)).toEqual([expect.objectContaining({ section_id: sectionId, status: 'pending' })]);
  });
});
