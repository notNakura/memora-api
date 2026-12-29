// Teacher panel API: screens 24-28 and the section roster CSV.
import express from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAuthService } from '../src/auth/auth.service.js';
import { createEmailCodes } from '../src/auth/email-codes.js';
import { createTokenService } from '../src/auth/tokens.js';
import { createUserRepository } from '../src/auth/user.repository.js';
import { ApiError, errorHandler } from '../src/http/errors.js';
import { teacherRouter } from '../src/teacher/index.js';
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
  app.use(express.json({ limit: '100kb' }));
  app.use(teacherRouter({ auth, pool: ctx.pool, publicUrl: ctx.config.publicUrl }));
  app.use((_req, _res, next) => next(new ApiError(404, 'NOT_FOUND', 'No encontramos lo que buscas.')));
  app.use(errorHandler);
});
afterAll(async () => {
  await ctx.close();
}, 60_000);

// ---------------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------------

const ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
let codeCounter = 900;
const nextCode = (length: number) => {
  codeCounter += 1;
  let n = codeCounter;
  let out = '';
  for (let i = 0; i < length; i += 1) {
    out = ALPHABET[n % ALPHABET.length] + out;
    n = Math.floor(n / ALPHABET.length);
  }
  return `T${out.slice(1)}`;
};

type Person = Awaited<ReturnType<typeof signUpComplete>>;

async function q<T = Record<string, unknown>>(sql: string, params: unknown[] = []) {
  return (await ctx.pool.query(sql, params)).rows as T[];
}

/** Institution with a teacher, a subject with 3 units and one section taught by that teacher. */
async function world(options: { joinMode?: string; capacity?: number | null; status?: string } = {}) {
  const admin = await signUpComplete(ctx);
  const [{ institution_id: institutionId }] = await q<{ institution_id: number }>(
    `INSERT INTO institution (name, type, join_code, status, created_by) VALUES ('Universidad T', 'university', $1, $2, $3)
     RETURNING institution_id`,
    [nextCode(8), options.status ?? 'active', admin.id],
  );
  await q(`INSERT INTO membership (user_id, institution_id, role, status) VALUES ($1, $2, 'institution_admin', 'active')`, [
    admin.id,
    institutionId,
  ]);
  const teacher = await signUpComplete(ctx, { firstNames: 'María', lastNames: 'Hernández' });
  await addMembership(teacher.id, institutionId, 'teacher');
  const [{ area_id: areaId }] = await q<{ area_id: number }>(
    `INSERT INTO area (institution_id, name) VALUES ($1, 'Ingeniería') RETURNING area_id`,
    [institutionId],
  );
  const [{ term_id: termId }] = await q<{ term_id: number }>(
    `INSERT INTO academic_term (institution_id, name, starts_on, ends_on) VALUES ($1, '2026-II', '2026-09-14', '2027-01-29')
     RETURNING term_id`,
    [institutionId],
  );
  const [{ subject_id: subjectId }] = await q<{ subject_id: number }>(
    `INSERT INTO subject (area_id, code, name) VALUES ($1, 'SI3', 'Sistemas de Información III') RETURNING subject_id`,
    [areaId],
  );
  const units: number[] = [];
  for (const [n, name] of [
    [1, 'Fundamentos'],
    [2, 'Modelo ER'],
    [3, 'Normalización'],
  ] as const) {
    const [{ unit_id }] = await q<{ unit_id: number }>(
      `INSERT INTO unit (subject_id, number, name) VALUES ($1, $2, $3) RETURNING unit_id`,
      [subjectId, n, name],
    );
    units.push(unit_id);
  }
  const sectionId = await addSection({ subjectId, termId, teacherId: teacher.id, name: 'Sección 1', ...options });
  return { institutionId, admin, teacher, areaId, termId, subjectId, units, sectionId };
}
type World = Awaited<ReturnType<typeof world>>;

async function addSection(s: {
  subjectId: number;
  termId: number;
  teacherId: number | null;
  name: string;
  joinMode?: string;
  capacity?: number | null;
}) {
  const [{ section_id }] = await q<{ section_id: number }>(
    `INSERT INTO section (subject_id, term_id, teacher_id, name, join_code, join_mode, capacity)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING section_id`,
    [s.subjectId, s.termId, s.teacherId, s.name, nextCode(6), s.joinMode ?? 'roster', s.capacity ?? null],
  );
  return section_id;
}

async function addMembership(userId: number, institutionId: number, role: string, status = 'active') {
  await q(`INSERT INTO membership (user_id, institution_id, role, status) VALUES ($1, $2, $3, $4)`, [
    userId,
    institutionId,
    role,
    status,
  ]);
}

async function addStudent(w: World, status = 'active', names: { firstNames?: string; lastNames?: string } = {}) {
  const student = await signUpComplete(ctx, names);
  await q(`UPDATE app_user SET birth_date = '2005-02-14', sex = 'female' WHERE user_id = $1`, [student.id]);
  await addMembership(student.id, w.institutionId, 'student', status === 'pending' ? 'pending' : 'active');
  await q(`INSERT INTO enrollment (section_id, student_id, status) VALUES ($1, $2, $3)`, [w.sectionId, student.id, status]);
  return student;
}

/** Deck assigned to the section with `perUnit` cards in each of the first two units. */
async function addDeck(w: World, perUnit = 2) {
  const [{ deck_id }] = await q<{ deck_id: number }>(
    `INSERT INTO deck (author_id, subject_id, name, visibility) VALUES ($1, $2, 'Modelo ER', 'section') RETURNING deck_id`,
    [w.teacher.id, w.subjectId],
  );
  await q(`INSERT INTO deck_assignment (deck_id, section_id) VALUES ($1, $2)`, [deck_id, w.sectionId]);
  const cards: { unit: number; cardId: number }[] = [];
  for (const unit of w.units.slice(0, 2)) {
    for (let i = 0; i < perUnit; i += 1) {
      const [{ card_id }] = await q<{ card_id: number }>(
        `INSERT INTO card (deck_id, unit_id, front, back) VALUES ($1, $2, $3, 'r') RETURNING card_id`,
        [deck_id, unit, `Pregunta ${unit}-${i}`],
      );
      cards.push({ unit, cardId: card_id });
    }
  }
  return { deckId: deck_id, cards };
}

async function setState(studentId: number, cardId: number, status: string, lapses = 0) {
  await q(
    `INSERT INTO card_state (student_id, card_id, status, stability, difficulty, last_review_at, lapses)
     VALUES ($1, $2, $3::varchar, CASE WHEN $3::varchar = 'new' THEN NULL ELSE 5 END, CASE WHEN $3::varchar = 'new' THEN NULL ELSE 5 END,
             LOCALTIMESTAMP, $4)`,
    [studentId, cardId, status, lapses],
  );
}

async function addReview(studentId: number, cardId: number, daysAgo: number, rating = 3) {
  await q(
    `INSERT INTO review_log (student_id, card_id, occurred_at, source, rating, applied_rating, response_time_ms, new_stability, new_difficulty)
     VALUES ($1, $2, LOCALTIMESTAMP - make_interval(days => $3), 'review', $4, $4, 3000, 5, 5)`,
    [studentId, cardId, daysAgo, rating],
  );
}

const base = (w: World) => `/institutions/${w.institutionId}/teacher`;
const auth = (r: request.Test, who: Person) => r.set('Authorization', `Bearer ${who.accessToken}`);
const get = (path: string, who: Person) => auth(request(app).get(path), who);
const post = (path: string, who: Person, body?: unknown) => auth(request(app).post(path), who).send(body ?? {});
const patch = (path: string, who: Person, body?: unknown) => auth(request(app).patch(path), who).send(body ?? {});

const auditRows = (action: string, recordId: string | number) =>
  q<{ user_id: number; institution_id: number; old_value: string | null; new_value: string | null; table_name: string }>(
    `SELECT user_id, institution_id, table_name, old_value, new_value FROM audit_log WHERE action = $1 AND record_id = $2`,
    [action, String(recordId)],
  );

// ---------------------------------------------------------------------------------------------------
// Scope
// ---------------------------------------------------------------------------------------------------

describe('scope (RNF-12, RNF-13)', () => {
  it('requires a session (401)', async () => {
    const w = await world();
    const res = await request(app).get(`${base(w)}/sections`);
    expect(res.status).toBe(401);
  });

  it('requires an active teacher membership in the institution (403 ROLE_REQUIRED, 403 NOT_A_MEMBER)', async () => {
    const w = await world();
    const student = await addStudent(w);
    const res = await get(`${base(w)}/sections`, student);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('ROLE_REQUIRED');

    const outsider = await signUpComplete(ctx);
    const res2 = await get(`${base(w)}/sections`, outsider);
    expect(res2.status).toBe(403);
    expect(res2.body.error.code).toBe('NOT_A_MEMBER');
  });

  it('answers 404 SECTION_NOT_FOUND for a section of another teacher, even of the same institution', async () => {
    const w = await world();
    const other = await signUpComplete(ctx);
    await addMembership(other.id, w.institutionId, 'teacher');
    const otherSection = await addSection({ subjectId: w.subjectId, termId: w.termId, teacherId: other.id, name: 'Sección 9' });
    const student = await addStudent(w);
    await q(`INSERT INTO enrollment (section_id, student_id, status) VALUES ($1, $2, 'active')`, [otherSection, student.id]);

    for (const path of [
      `/sections/${otherSection}`,
      `/sections/${otherSection}/requests`,
      `/sections/${otherSection}/students/${student.id}`,
    ]) {
      const res = await get(`${base(w)}${path}`, w.teacher);
      expect(res.status, path).toBe(404);
      expect(res.body.error).toMatchObject({ code: 'SECTION_NOT_FOUND', message: 'No encontramos esta sección.' });
    }
    const res = await post(`${base(w)}/sections/${otherSection}/join-code`, w.teacher);
    expect(res.status).toBe(404);
  });

  it('answers 404 SECTION_NOT_FOUND when the section belongs to another institution', async () => {
    const w = await world();
    const w2 = await world();
    await addMembership(w.teacher.id, w2.institutionId, 'teacher');
    // The teacher is a teacher in both, but the section of w2 is not theirs and the institution in the path is w.
    await q(`UPDATE section SET teacher_id = $1 WHERE section_id = $2`, [w.teacher.id, w2.sectionId]);
    const res = await get(`${base(w)}/sections/${w2.sectionId}`, w.teacher);
    expect(res.status).toBe(404);
  });

  it('a suspended institution is read-only (403 INSTITUTION_SUSPENDED on writes)', async () => {
    const w = await world({ status: 'suspended' });
    expect((await get(`${base(w)}/sections`, w.teacher)).status).toBe(200);
    const res = await post(`${base(w)}/sections/${w.sectionId}/join-code`, w.teacher);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('INSTITUTION_SUSPENDED');
  });
});

// ---------------------------------------------------------------------------------------------------
// Panel docente (24)
// ---------------------------------------------------------------------------------------------------

describe('GET /sections (screen 24, RF-24)', () => {
  it('lists only the teacher’s sections with unit mastery averages and the decks awaiting endorsement', async () => {
    const w = await world();
    const second = await addSection({ subjectId: w.subjectId, termId: w.termId, teacherId: w.teacher.id, name: 'Sección 2' });
    await addSection({ subjectId: w.subjectId, termId: w.termId, teacherId: null, name: 'Sección 3' });
    const archived = await addSection({ subjectId: w.subjectId, termId: w.termId, teacherId: w.teacher.id, name: 'Sección 4' });
    await q(`UPDATE section SET is_archived = TRUE WHERE section_id = $1`, [archived]);

    const { cards } = await addDeck(w, 2);
    const [u1a, u1b] = cards.filter((c) => c.unit === w.units[0]);
    const [u2a] = cards.filter((c) => c.unit === w.units[1]);
    const ana = await addStudent(w);
    const luis = await addStudent(w);
    await addStudent(w); // never reviewed: does not count in the averages
    await addStudent(w, 'pending');
    await setState(ana.id, u1a.cardId, 'mastered');
    await setState(ana.id, u1b.cardId, 'mastered');
    await setState(ana.id, u2a.cardId, 'learning');
    await setState(luis.id, u1a.cardId, 'review');

    // A student's deck waiting for the teacher's endorsement (RF-08).
    const [{ deck_id: studentDeck }] = await q<{ deck_id: number }>(
      `INSERT INTO deck (author_id, subject_id, name, visibility) VALUES ($1, $2, 'Resumen', 'section') RETURNING deck_id`,
      [ana.id, w.subjectId],
    );
    await q(`INSERT INTO deck_endorsement (deck_id, section_id) VALUES ($1, $2)`, [studentDeck, w.sectionId]);

    const res = await get(`${base(w)}/sections`, w.teacher);
    expect(res.status).toBe(200);
    expect(res.body.sections.map((s: { sectionName: string }) => s.sectionName)).toEqual(['Sección 1', 'Sección 2']);
    const [first, sec2] = res.body.sections;
    expect(first).toMatchObject({
      sectionId: w.sectionId,
      subjectCode: 'SI3',
      subjectName: 'Sistemas de Información III',
      sectionName: 'Sección 1',
      termName: '2026-II',
      activeCount: 3,
      pendingCount: 1,
      pendingEndorsementCount: 1,
    });
    // Ana 100 %, Luis 0 % in unit 1 -> 50 %; unit 2: Ana 0 % -> 0 %; unit 3 has no cards -> null.
    expect(first.units).toEqual([
      { unitId: w.units[0], number: 1, name: 'Fundamentos', mastery: 50 },
      { unitId: w.units[1], number: 2, name: 'Modelo ER', mastery: 0 },
      { unitId: w.units[2], number: 3, name: 'Normalización', mastery: null },
    ]);
    expect(sec2).toMatchObject({ sectionId: second, activeCount: 0, pendingEndorsementCount: 0 });
    expect(sec2.units.every((u: { mastery: number | null }) => u.mastery === null)).toBe(true);
  });

  it('answers an empty list when the teacher has no section yet', async () => {
    const w = await world();
    const fresh = await signUpComplete(ctx);
    await addMembership(fresh.id, w.institutionId, 'teacher');
    const res = await get(`${base(w)}/sections`, fresh);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ sections: [] });
  });
});

// ---------------------------------------------------------------------------------------------------
// Mi sección (25) and join settings
// ---------------------------------------------------------------------------------------------------

describe('GET /sections/:sectionId (screen 25)', () => {
  it('returns the section header, the roster with mastery and attention reasons, never birth date or sex', async () => {
    const w = await world({ capacity: 40 });
    const { cards } = await addDeck(w, 1);
    const carla = await addStudent(w, 'active', { firstNames: 'Carla', lastNames: 'Rojas' });
    const luis = await addStudent(w, 'active', { firstNames: 'Luis', lastNames: 'Pérez' });
    const zoe = await addStudent(w, 'active', { firstNames: 'Zoe', lastNames: 'Alba' });
    await addStudent(w, 'pending');
    await addStudent(w, 'invited');
    await setState(luis.id, cards[0].cardId, 'mastered');
    await setState(luis.id, cards[1].cardId, 'review');
    await addReview(luis.id, cards[0].cardId, 0);
    await setState(zoe.id, cards[0].cardId, 'mastered');
    await setState(zoe.id, cards[1].cardId, 'mastered');
    await addReview(zoe.id, cards[0].cardId, 1);
    await setState(carla.id, cards[0].cardId, 'learning');
    await addReview(carla.id, cards[0].cardId, 4);

    // Luis: last attempt below the minimum and a reinforcement plan not completed.
    const [{ deck_id }] = await q<{ deck_id: number }>(`SELECT deck_id FROM card WHERE card_id = $1`, [cards[0].cardId]);
    const [{ assessment_id }] = await q<{ assessment_id: number }>(
      `INSERT INTO assessment (deck_id, section_id, type, status, title, min_mastery, opens_at)
       VALUES ($1, $2, 'teacher', 'published', 'Unidad 2', 0.80, LOCALTIMESTAMP - INTERVAL '1 day') RETURNING assessment_id`,
      [deck_id, w.sectionId],
    );
    const [{ attempt_id }] = await q<{ attempt_id: string }>(
      `INSERT INTO attempt (assessment_id, student_id, finished_at, mastery_pct, grade) VALUES ($1, $2, LOCALTIMESTAMP, 50, 10)
       RETURNING attempt_id`,
      [assessment_id, luis.id],
    );
    await q(`INSERT INTO reinforcement_plan (attempt_id, days) VALUES ($1, 3)`, [attempt_id]);
    await q(
      `INSERT INTO attempt (assessment_id, student_id, finished_at, mastery_pct, grade) VALUES ($1, $2, LOCALTIMESTAMP, 90, 18)`,
      [assessment_id, zoe.id],
    );

    const res = await get(`${base(w)}/sections/${w.sectionId}`, w.teacher);
    expect(res.status).toBe(200);
    const [{ join_code }] = await q<{ join_code: string }>(`SELECT join_code FROM section WHERE section_id = $1`, [w.sectionId]);
    expect(res.body.section).toMatchObject({
      sectionId: w.sectionId,
      subjectCode: 'SI3',
      sectionName: 'Sección 1',
      termName: '2026-II',
      joinCode: join_code,
      inviteLink: `https://servidor.ejemplo:10000/u/${join_code}`,
      joinMode: 'roster',
      capacity: 40,
      codeExpiresOn: null,
      codeExpired: false,
      activeCount: 3,
      pendingCount: 1,
      invitedCount: 1,
    });
    const students = res.body.students as {
      studentId: number;
      name: string;
      mastery: number | null;
      daysSinceReview: number | null;
      attention: string[];
    }[];
    // Students who need attention first (CU-23 step 2), then by name.
    expect(students.map((s) => s.name)).toEqual(['Carla Rojas', 'Luis Pérez', 'Zoe Alba']);
    expect(students[0]).toMatchObject({ studentId: carla.id, mastery: 0, attention: ['inactive', 'assessment_missing'] });
    expect(students[0].daysSinceReview).toBe(4);
    expect(students[1]).toMatchObject({ studentId: luis.id, mastery: 50, attention: ['below_minimum', 'plan_incomplete'] });
    expect(students[2]).toMatchObject({ studentId: zoe.id, mastery: 100, attention: [] });
    const raw = JSON.stringify(res.body);
    expect(raw).not.toMatch(/birth|sex|2005-02-14|female/i);
  });

  it('marks a student who never reviewed with null mastery and the "inactive" reason', async () => {
    const w = await world();
    await addDeck(w, 1);
    const s = await addStudent(w);
    const res = await get(`${base(w)}/sections/${w.sectionId}`, w.teacher);
    expect(res.body.students).toEqual([
      expect.objectContaining({ studentId: s.id, mastery: null, lastReviewAt: null, daysSinceReview: null, attention: ['inactive'] }),
    ]);
  });
});

describe('PATCH /sections/:sectionId/join-settings (RF-63, RF-65)', () => {
  it('changes the join mode, capacity and code expiry, with an audit row in the same transaction', async () => {
    const w = await world();
    const res = await patch(`${base(w)}/sections/${w.sectionId}/join-settings`, w.teacher, {
      joinMode: 'approval',
      capacity: 35,
      codeExpiresOn: '2099-09-30',
    });
    expect(res.status).toBe(200);
    expect(res.body.section).toMatchObject({ joinMode: 'approval', capacity: 35, codeExpiresOn: '2099-09-30' });
    const [row] = await q<{ join_mode: string; capacity: number; expires: string }>(
      `SELECT join_mode, capacity, to_char(code_expires_at, 'YYYY-MM-DD HH24:MI') AS expires FROM section WHERE section_id = $1`,
      [w.sectionId],
    );
    expect(row).toEqual({ join_mode: 'approval', capacity: 35, expires: '2099-09-30 23:59' });
    const audits = await auditRows('section_join_updated', w.sectionId);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ user_id: w.teacher.id, institution_id: w.institutionId, table_name: 'section' });
    expect(JSON.parse(audits[0].old_value!)).toEqual({ joinMode: 'roster', capacity: null, codeExpiresOn: null });
    expect(JSON.parse(audits[0].new_value!)).toEqual({ joinMode: 'approval', capacity: 35, codeExpiresOn: '2099-09-30' });

    const clear = await patch(`${base(w)}/sections/${w.sectionId}/join-settings`, w.teacher, {
      capacity: null,
      codeExpiresOn: null,
    });
    expect(clear.body.section).toMatchObject({ joinMode: 'approval', capacity: null, codeExpiresOn: null });
  });

  it('rejects a capacity below the active students, a past date, an unknown mode and an empty body (400), changing nothing', async () => {
    const w = await world();
    await addStudent(w);
    await addStudent(w);
    const cases: [unknown, string, string][] = [
      [{ capacity: 1 }, 'capacity', 'El cupo no puede ser menor que los 2 estudiantes inscritos.'],
      [{ codeExpiresOn: '2020-01-01' }, 'codeExpiresOn', 'La fecha de vencimiento no puede estar en el pasado.'],
      [{ joinMode: 'everyone' }, 'joinMode', 'Elige un modo de ingreso válido.'],
      [{}, '_', 'No hay cambios que guardar.'],
    ];
    for (const [body, field, message] of cases) {
      const res = await patch(`${base(w)}/sections/${w.sectionId}/join-settings`, w.teacher, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION');
      expect(res.body.error.fields[field]).toBe(message);
    }
    const [row] = await q(`SELECT join_mode, capacity, code_expires_at FROM section WHERE section_id = $1`, [w.sectionId]);
    expect(row).toEqual({ join_mode: 'roster', capacity: null, code_expires_at: null });
    expect(await auditRows('section_join_updated', w.sectionId)).toHaveLength(0);
  });
});

describe('POST /sections/:sectionId/join-code (RF-45)', () => {
  it('generates a new 6-character code; the old one stops working; audited', async () => {
    const w = await world();
    const [{ join_code: old }] = await q<{ join_code: string }>(`SELECT join_code FROM section WHERE section_id = $1`, [
      w.sectionId,
    ]);
    const res = await post(`${base(w)}/sections/${w.sectionId}/join-code`, w.teacher);
    expect(res.status).toBe(200);
    const code = res.body.section.joinCode as string;
    expect(code).toMatch(/^[2-9A-HJ-NP-Z]{6}$/);
    expect(code).not.toBe(old);
    expect(res.body.section.inviteLink).toBe(`https://servidor.ejemplo:10000/u/${code}`);
    const [{ join_code }] = await q<{ join_code: string }>(`SELECT join_code FROM section WHERE section_id = $1`, [w.sectionId]);
    expect(join_code).toBe(code);
    expect(await q(`SELECT 1 FROM section WHERE join_code = $1`, [old])).toHaveLength(0);
    const audits = await auditRows('section_code_regenerated', w.sectionId);
    expect(audits).toHaveLength(1);
    expect(JSON.parse(audits[0].old_value!)).toEqual({ joinCode: old });
    expect(JSON.parse(audits[0].new_value!)).toEqual({ joinCode: code });
  });
});

// ---------------------------------------------------------------------------------------------------
// Solicitudes de ingreso (27)
// ---------------------------------------------------------------------------------------------------

describe('join requests (screen 27, RF-64, RF-66, CU-37)', () => {
  it('lists the pending requests with cédula and email (not birth date or sex) and the counts', async () => {
    const w = await world();
    await addStudent(w);
    const a = await addStudent(w, 'pending', { firstNames: 'Ricardo', lastNames: 'Luna' });
    const res = await get(`${base(w)}/sections/${w.sectionId}/requests`, w.teacher);
    expect(res.status).toBe(200);
    expect(res.body.section).toMatchObject({ sectionId: w.sectionId, joinMode: 'roster' });
    expect(res.body.summary).toEqual({ pending: 1, onRoster: 0, notOnRoster: 1, active: 1 });
    expect(res.body.requests).toHaveLength(1);
    expect(res.body.requests[0]).toMatchObject({ studentId: a.id, name: 'Ricardo Luna', email: a.email, onRoster: false });
    expect(res.body.requests[0].nationalId).toMatch(/^V-\d+$/);
    expect(JSON.stringify(res.body)).not.toMatch(/birth|sex|female/i);
  });

  it('approves one request: enrollment and membership active, reviewed_by, notification and audit', async () => {
    const w = await world();
    const s = await addStudent(w, 'pending');
    await q(`UPDATE enrollment SET enrolled_at = '2026-10-01T08:00:00' WHERE student_id = $1`, [s.id]);
    const { body: list } = await get(`${base(w)}/sections/${w.sectionId}/requests`, w.teacher);
    expect(list.requests[0].requestedAt).toBe('2026-10-01T08:00:00');
    const res = await post(`${base(w)}/sections/${w.sectionId}/requests/decision`, w.teacher, {
      decision: 'approve',
      studentIds: [s.id],
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ decided: 1 });
    // From now on it is the date the person got in; the audit row keeps the one of the request.
    expect(await q(`SELECT 1 FROM enrollment WHERE student_id = $1 AND enrolled_at > LOCALTIMESTAMP - INTERVAL '1 minute'`, [s.id])).toHaveLength(1);
    const [enr] = await q(`SELECT status, reviewed_by FROM enrollment WHERE section_id = $1 AND student_id = $2`, [
      w.sectionId,
      s.id,
    ]);
    expect(enr).toEqual({ status: 'active', reviewed_by: w.teacher.id });
    const [mem] = await q(`SELECT status FROM membership WHERE user_id = $1 AND role = 'student'`, [s.id]);
    expect(mem).toEqual({ status: 'active' });
    const notes = await q(`SELECT type, title, body, link FROM notification WHERE user_id = $1`, [s.id]);
    expect(notes).toEqual([
      {
        type: 'membership_update',
        title: 'Solicitud aprobada',
        body: 'Ya estás en Sistemas de Información III · Sección 1.',
        link: `inicio/institucion/${w.institutionId}`,
      },
    ]);
    const audits = await auditRows('enrollment_approved', `${w.sectionId}-${s.id}`);
    expect(audits).toHaveLength(1);
    expect(JSON.parse(audits[0].old_value!)).toEqual({ status: 'pending', requestedAt: '2026-10-01T08:00:00' });
    expect(JSON.parse(audits[0].new_value!)).toEqual({ status: 'active' });
  });

  it('rejects in bulk: each enrollment rejected, a notice and an audit row per person', async () => {
    const w = await world();
    const a = await addStudent(w, 'pending');
    const b = await addStudent(w, 'pending');
    const res = await post(`${base(w)}/sections/${w.sectionId}/requests/decision`, w.teacher, {
      decision: 'reject',
      studentIds: [a.id, b.id],
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ decided: 2 });
    const rows = await q(`SELECT status FROM enrollment WHERE section_id = $1 AND student_id = ANY($2) ORDER BY student_id`, [
      w.sectionId,
      [a.id, b.id],
    ]);
    expect(rows).toEqual([{ status: 'rejected' }, { status: 'rejected' }]);
    const notes = await q(`SELECT user_id, type, title, body FROM notification WHERE user_id = ANY($1) ORDER BY user_id`, [
      [a.id, b.id],
    ]);
    expect(notes).toEqual(
      [a.id, b.id].map((id) => ({
        user_id: id,
        type: 'membership_update',
        title: 'Solicitud rechazada',
        body: 'Tu solicitud para Sistemas de Información III · Sección 1 no fue aprobada.',
      })),
    );
    expect(await auditRows('enrollment_rejected', `${w.sectionId}-${a.id}`)).toHaveLength(1);
    expect(await auditRows('enrollment_rejected', `${w.sectionId}-${b.id}`)).toHaveLength(1);
  });

  it('refuses the whole batch when one person is no longer pending (409) and changes nothing', async () => {
    const w = await world();
    const a = await addStudent(w, 'pending');
    const active = await addStudent(w, 'active');
    const res = await post(`${base(w)}/sections/${w.sectionId}/requests/decision`, w.teacher, {
      decision: 'approve',
      studentIds: [a.id, active.id],
    });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({
      code: 'REQUEST_NOT_PENDING',
      message: 'Alguna de estas solicitudes ya no está por confirmar. Actualiza la lista.',
    });
    const [enr] = await q(`SELECT status FROM enrollment WHERE section_id = $1 AND student_id = $2`, [w.sectionId, a.id]);
    expect(enr).toEqual({ status: 'pending' });
    expect(await q(`SELECT 1 FROM notification WHERE user_id = $1`, [a.id])).toHaveLength(0);
  });

  it('answers 409 SECTION_FULL when approving would pass the capacity, changing nothing', async () => {
    const w = await world({ capacity: 1 });
    await addStudent(w);
    const a = await addStudent(w, 'pending');
    const res = await post(`${base(w)}/sections/${w.sectionId}/requests/decision`, w.teacher, {
      decision: 'approve',
      studentIds: [a.id],
    });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({ code: 'SECTION_FULL', message: 'Esta sección ya no tiene cupo.' });
    const [enr] = await q(`SELECT status FROM enrollment WHERE section_id = $1 AND student_id = $2`, [w.sectionId, a.id]);
    expect(enr).toEqual({ status: 'pending' });
  });

  it('validates the body (400)', async () => {
    const w = await world();
    const res = await post(`${base(w)}/sections/${w.sectionId}/requests/decision`, w.teacher, {
      decision: 'maybe',
      studentIds: [],
    });
    expect(res.status).toBe(400);
    expect(res.body.error.fields).toMatchObject({
      decision: 'Elige aprobar o rechazar.',
      studentIds: 'Elige al menos una solicitud.',
    });
  });
});

// ---------------------------------------------------------------------------------------------------
// Desempeño del estudiante (28)
// ---------------------------------------------------------------------------------------------------

describe('GET /sections/:sectionId/students/:studentId (screen 28, RF-38, CU-23)', () => {
  it('returns mastery per unit, recent activity, attempts, most failed cards, plan and streak; no birth date or sex', async () => {
    const w = await world();
    const { cards, deckId } = await addDeck(w, 2);
    const s = await addStudent(w, 'active', { firstNames: 'Carla', lastNames: 'Rojas' });
    await q(`UPDATE app_user SET time_factor = 1.5 WHERE user_id = $1`, [s.id]);
    const unit1 = cards.filter((c) => c.unit === w.units[0]);
    const unit2 = cards.filter((c) => c.unit === w.units[1]);
    await setState(s.id, unit1[0].cardId, 'mastered');
    await setState(s.id, unit1[1].cardId, 'review', 1);
    await setState(s.id, unit2[0].cardId, 'learning', 5);
    await addReview(s.id, unit2[0].cardId, 4, 1);
    await addReview(s.id, unit2[0].cardId, 4, 3);
    await addReview(s.id, unit1[0].cardId, 10);
    await q(`INSERT INTO streak (student_id, current_days, best_streak, last_activity_date) VALUES ($1, 6, 9, CURRENT_DATE - 4)`, [
      s.id,
    ]);
    const [{ assessment_id }] = await q<{ assessment_id: number }>(
      `INSERT INTO assessment (deck_id, section_id, type, status, title) VALUES ($1, $2, 'teacher', 'published', 'Unidad 2 · Modelo ER')
       RETURNING assessment_id`,
      [deckId, w.sectionId],
    );
    const [{ attempt_id }] = await q<{ attempt_id: string }>(
      `INSERT INTO attempt (assessment_id, student_id, finished_at, mastery_pct, grade) VALUES ($1, $2, LOCALTIMESTAMP, 50, 10)
       RETURNING attempt_id`,
      [assessment_id, s.id],
    );
    await q(`INSERT INTO reinforcement_plan (attempt_id, days) VALUES ($1, 3)`, [attempt_id]);
    await q(`INSERT INTO unit_unlock (student_id, unit_id, granted_by, reason) VALUES ($1, $2, $3, 'Reposo')`, [
      s.id,
      w.units[2],
      w.teacher.id,
    ]);

    const res = await get(`${base(w)}/sections/${w.sectionId}/students/${s.id}`, w.teacher);
    expect(res.status).toBe(200);
    const body = res.body;
    expect(body.student).toEqual({ studentId: s.id, name: 'Carla Rojas', nationalId: expect.any(String), extendedTime: true });
    expect(body.overall).toBe(25);
    expect(body.units).toEqual([
      { unitId: w.units[0], number: 1, name: 'Fundamentos', mastery: 50, unlocked: false, locked: false },
      { unitId: w.units[1], number: 2, name: 'Modelo ER', mastery: 0, unlocked: false, locked: true },
      { unitId: w.units[2], number: 3, name: 'Normalización', mastery: null, unlocked: true, locked: false },
    ]);
    expect(body.daysSinceReview).toBe(4);
    expect(body.streak).toEqual({ currentDays: 0, bestStreak: 9 });
    expect(body.plan).toEqual({ day: 1, days: 3, completed: false });
    expect(body.assessments).toEqual([
      { assessmentId: assessment_id, title: 'Unidad 2 · Modelo ER', attemptNumber: 1, masteryPct: 50, grade: 10 },
    ]);
    expect(body.hardestCards).toEqual([
      { cardId: unit2[0].cardId, front: `Pregunta ${w.units[1]}-0`, lapses: 5 },
      { cardId: unit1[1].cardId, front: `Pregunta ${w.units[0]}-1`, lapses: 1 },
    ]);
    // Reviews per day of the last 7 days (oldest first).
    expect(body.activity).toHaveLength(7);
    expect(body.activity.reduce((n: number, d: { reviews: number }) => n + d.reviews, 0)).toBe(2);
    expect(body.activity[2].reviews).toBe(2);
    expect(JSON.stringify(body)).not.toMatch(/birth|sex|2005-02-14|female/i);
  });

  it('answers empty data (null mastery, no plan, no streak) for a student who never reviewed', async () => {
    const w = await world();
    const s = await addStudent(w);
    const res = await get(`${base(w)}/sections/${w.sectionId}/students/${s.id}`, w.teacher);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      overall: null,
      lastReviewAt: null,
      daysSinceReview: null,
      streak: null,
      plan: null,
      assessments: [],
      hardestCards: [],
    });
    expect(res.body.units.every((u: { mastery: number | null }) => u.mastery === null)).toBe(true);
  });

  it('answers 404 STUDENT_NOT_FOUND for a person who is not an active student of this section', async () => {
    const w = await world();
    const pending = await addStudent(w, 'pending');
    const outsider = await signUpComplete(ctx);
    for (const id of [pending.id, outsider.id]) {
      const res = await get(`${base(w)}/sections/${w.sectionId}/students/${id}`, w.teacher);
      expect(res.status).toBe(404);
      expect(res.body.error).toMatchObject({ code: 'STUDENT_NOT_FOUND', message: 'Este estudiante no está en tu sección.' });
    }
  });
});

describe('DELETE /sections/:sectionId/students/:studentId (RF-45)', () => {
  const remove = (w: World, studentId: number | string, who: Person = w.teacher) =>
    auth(request(app).delete(`${base(w)}/sections/${w.sectionId}/students/${studentId}`), who);
  const enrollment = async (w: World, studentId: number) =>
    (await q(`SELECT status, ended_at IS NOT NULL AS ended FROM enrollment WHERE section_id = $1 AND student_id = $2`, [w.sectionId, studentId]))[0];

  it('retires an active student: enrollment removed, history kept, audited, notified and out of their phone', async () => {
    const w = await world({ joinMode: 'open' });
    const student = await addStudent(w, 'active', { firstNames: 'Carla', lastNames: 'Rojas' });
    const classmate = await addStudent(w);
    const { deckId, cards } = await addDeck(w);
    await setState(student.id, cards[0].cardId, 'review');
    await addReview(student.id, cards[0].cardId, 1);
    const pulled = async () => (await auth(request(ctx.app).get('/sync/pull'), student)).body.tables;
    expect((await pulled()).section).toHaveLength(1);

    const res = await remove(w, student.id);
    expect(res.status).toBe(204);
    expect(res.body).toEqual({});
    expect(await enrollment(w, student.id)).toEqual({ status: 'removed', ended: true });
    expect(await enrollment(w, classmate.id)).toEqual({ status: 'active', ended: false });
    expect(await q('SELECT 1 FROM review_log WHERE student_id = $1', [student.id])).toHaveLength(1);
    expect(await q(`SELECT status FROM membership WHERE user_id = $1`, [student.id])).toEqual([{ status: 'active' }]);
    const audits = await auditRows('student_removed', `${w.sectionId}-${student.id}`);
    expect(audits).toEqual([
      {
        user_id: w.teacher.id,
        institution_id: w.institutionId,
        table_name: 'enrollment',
        old_value: JSON.stringify({ status: 'active' }),
        new_value: JSON.stringify({ status: 'removed', name: 'Carla Rojas' }),
      },
    ]);
    expect(await q('SELECT type, title, body, link FROM notification WHERE user_id = $1', [student.id])).toEqual([
      {
        type: 'membership_update',
        title: 'Te retiraron de una sección',
        body: 'Ya no estás en Sistemas de Información III · Sección 1. Tu historial se conserva.',
        link: null,
      },
    ]);
    const after = await pulled();
    expect(after.section).toEqual([]);
    expect(after.deck_assignment).toEqual([]);
    expect(after.deck.map((d: { deck_id: number }) => d.deck_id)).not.toContain(deckId);
    expect((await get(`${base(w)}/sections/${w.sectionId}`, w.teacher)).body.students.map((s: { studentId: number }) => s.studentId)).toEqual([classmate.id]);

    const again = await remove(w, student.id);
    expect(again.status).toBe(404);
    expect(again.body.error.code).toBe('STUDENT_NOT_FOUND');
  });

  it('with the code of an open section they can only ask to join, also after withdrawing or losing that request', async () => {
    const w = await world({ joinMode: 'open' });
    const [{ join_code: code }] = await q<{ join_code: string }>('SELECT join_code FROM section WHERE section_id = $1', [w.sectionId]);
    const student = await addStudent(w);
    const join = async () => (await auth(request(ctx.app).post('/sections/join'), student).send({ code })).body.result;
    const leave = () => auth(request(ctx.app).post(`/sections/${w.sectionId}/leave`), student);
    const decide = (decision: string) =>
      post(`${base(w)}/sections/${w.sectionId}/requests/decision`, w.teacher, { decision, studentIds: [student.id] });
    await remove(w, student.id);
    expect(await join()).toBe('pending');
    await leave();
    expect(await enrollment(w, student.id)).toEqual({ status: 'left', ended: true });
    expect(await join()).toBe('pending');
    await decide('reject');
    expect((await auth(request(ctx.app).get(`/sections/by-code/${code}`), student)).body.section.outcome).toBe('pending');
    expect(await join()).toBe('pending');
    // Once the teacher lets them in, the removal is over.
    await decide('approve');
    await leave();
    expect(await join()).toBe('active');
  });

  it('is only for the teacher of the section and an active student (404), never in a suspended institution (403)', async () => {
    const w = await world();
    const student = await addStudent(w);
    const pending = await addStudent(w, 'pending');
    const colleague = await signUpComplete(ctx);
    await addMembership(colleague.id, w.institutionId, 'teacher');
    const stranger = await world();

    expect((await request(app).delete(`${base(w)}/sections/${w.sectionId}/students/${student.id}`)).status).toBe(401);
    for (const [who, status, code] of [
      [colleague, 404, 'SECTION_NOT_FOUND'],
      [student, 403, 'ROLE_REQUIRED'],
      [w.admin, 403, 'ROLE_REQUIRED'],
      [stranger.teacher, 403, 'NOT_A_MEMBER'],
    ] as const) {
      const res = await remove(w, student.id, who);
      expect([res.status, res.body.error.code]).toEqual([status, code]);
    }
    for (const id of [pending.id, colleague.id, 2_000_000_000]) {
      const res = await remove(w, id);
      expect([res.status, res.body.error.code]).toEqual([404, 'STUDENT_NOT_FOUND']);
    }
    expect((await remove(w, 'abc')).status).toBe(400);
    await q(`UPDATE institution SET status = 'suspended' WHERE institution_id = $1`, [w.institutionId]);
    const suspended = await remove(w, student.id);
    expect([suspended.status, suspended.body.error.code]).toEqual([403, 'INSTITUTION_SUSPENDED']);
    expect(await enrollment(w, student.id)).toEqual({ status: 'active', ended: false });
    expect(await enrollment(w, pending.id)).toEqual({ status: 'pending', ended: false });
  });
});

describe('POST /sections/:sectionId/students/:studentId/unlocks (RF-46, CU-23 5a)', () => {
  it('unlocks a unit of the section’s subject with a reason; audited', async () => {
    const w = await world();
    const s = await addStudent(w);
    const res = await post(`${base(w)}/sections/${w.sectionId}/students/${s.id}/unlocks`, w.teacher, {
      unitId: w.units[2],
      reason: 'Reposo médico justificado',
    });
    expect(res.status).toBe(200);
    expect(res.body.unlock).toMatchObject({ unitId: w.units[2] });
    const rows = await q(`SELECT granted_by, reason FROM unit_unlock WHERE student_id = $1 AND unit_id = $2`, [s.id, w.units[2]]);
    expect(rows).toEqual([{ granted_by: w.teacher.id, reason: 'Reposo médico justificado' }]);
    const audits = await auditRows('unit_unlocked', `${s.id}-${w.units[2]}`);
    expect(audits).toHaveLength(1);
    expect(JSON.parse(audits[0].new_value!)).toEqual({ reason: 'Reposo médico justificado' });
  });

  it('requires a reason and a unit of this subject (400 / 404)', async () => {
    const w = await world();
    const s = await addStudent(w);
    const noReason = await post(`${base(w)}/sections/${w.sectionId}/students/${s.id}/unlocks`, w.teacher, {
      unitId: w.units[0],
      reason: '  ',
    });
    expect(noReason.status).toBe(400);
    expect(noReason.body.error.fields.reason).toBe('Escribe la justificación.');
    const other = await world();
    const wrongUnit = await post(`${base(w)}/sections/${w.sectionId}/students/${s.id}/unlocks`, w.teacher, {
      unitId: other.units[0],
      reason: 'x',
    });
    expect(wrongUnit.status).toBe(404);
    expect(wrongUnit.body.error.code).toBe('UNIT_NOT_FOUND');
    expect(await q(`SELECT 1 FROM unit_unlock WHERE student_id = $1`, [s.id])).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------------------------------
// Roster CSV
// ---------------------------------------------------------------------------------------------------

describe('roster CSV (RF-48, docs/06_importacion_csv.md)', () => {
  it('previews the rows with the reason of each error and writes nothing', async () => {
    const w = await world();
    const taken = await signUpComplete(ctx, { nationalId: 'V-31999001', email: 'otra.persona@gmail.com' });
    await signUpComplete(ctx, { nationalId: 'V-31999004', email: 'tercera@gmail.com' });
    const csv = [
      'cedula;nombres;apellidos;correo',
      'V-30.555.700;Daniela;Suárez;daniela.nueva@gmail.com',
      ';Sin;Cedula;sin.cedula@gmail.com',
      'V-30555778;Pedro;;pedro@gmail.com',
      'V-30555779;Pedro;Paz;no-es-correo',
      'V-31999004;Otra;Persona;otro.correo@gmail.com',
      `V-30555700;Daniela;Suárez;daniela.nueva@gmail.com`,
      `${'V-31999001'};Otra;Persona;${taken.email}`,
    ].join('\n');
    const res = await post(`${base(w)}/sections/${w.sectionId}/roster/preview`, w.teacher, { csv });
    expect(res.status).toBe(200);
    expect(res.body.validCount).toBe(2);
    expect(res.body.errorCount).toBe(5);
    expect(res.body.rows).toEqual([
      {
        line: 2,
        nationalId: 'V-30555700',
        firstNames: 'Daniela',
        lastNames: 'Suárez',
        email: 'daniela.nueva@gmail.com',
        status: 'new',
      },
      expect.objectContaining({ line: 3, status: 'error', error: 'Falta la cédula.' }),
      expect.objectContaining({ line: 4, status: 'error', error: 'Faltan los apellidos.' }),
      expect.objectContaining({ line: 5, status: 'error', error: 'El correo no es válido.' }),
      expect.objectContaining({ line: 6, status: 'error', error: 'La cédula ya está registrada con otro correo.' }),
      expect.objectContaining({ line: 7, status: 'error', error: 'Fila repetida en el archivo.' }),
      expect.objectContaining({ line: 8, status: 'existing', nationalId: 'V-31999001' }),
    ]);
    expect(await q(`SELECT 1 FROM app_user WHERE email = 'daniela.nueva@gmail.com'`)).toHaveLength(0);
  });

  it('rejects files without the required columns and other sections; every row is a student, whatever its rol says', async () => {
    const w = await world();
    const missing = await post(`${base(w)}/sections/${w.sectionId}/roster/preview`, w.teacher, { csv: 'cedula,nombres\nV-1,A' });
    expect(missing.status).toBe(400);
    expect(missing.body.error.fields.csv).toBe('Faltan las columnas: apellidos, correo.');
    const csv = [
      'cedula,nombres,apellidos,correo,rol,seccion',
      'V-30555790,Ana,Paz,ana.paz@gmail.com,profesor,',
      'V-30555791,Eva,Paz,eva.paz@gmail.com,estudiante,ZZZZZZ',
    ].join('\r\n');
    const res = await post(`${base(w)}/sections/${w.sectionId}/roster/preview`, w.teacher, { csv });
    expect(res.body.rows.map((r: { error?: string }) => r.error)).toEqual([
      undefined,
      'El código de sección no corresponde a esta sección.',
    ]);
    const imported = await post(`${base(w)}/sections/${w.sectionId}/roster`, w.teacher, { csv });
    expect(imported.body).toMatchObject({ imported: 1, errorCount: 1 });
    expect(
      await q(`SELECT m.role FROM membership m JOIN app_user u USING (user_id) WHERE u.email = 'ana.paz@gmail.com'`),
    ).toEqual([{ role: 'student' }]);
  });

  it('imports the valid rows: preloaded accounts and invited enrollments, active for verified accounts; audited', async () => {
    const w = await world();
    const verified = await signUpComplete(ctx, { nationalId: 'V-31999002', email: 'verificada@gmail.com' });
    const csv = [
      'cédula,nombres,apellidos,correo',
      'V-30555801,Daniela,Suárez,"daniela.s@gmail.com"',
      `V-31999002,Ana,Sofía,${verified.email}`,
      'V-30555803,,Mal,mal@gmail.com',
    ].join('\n');
    const res = await post(`${base(w)}/sections/${w.sectionId}/roster`, w.teacher, { csv });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ imported: 2, created: 1, invited: 1, activated: 1, errorCount: 1 });

    const [pre] = await q<{ user_id: number; password_hash: null; email_verified_at: null; national_id: string }>(
      `SELECT user_id, password_hash, email_verified_at, national_id FROM app_user WHERE email = 'daniela.s@gmail.com'`,
    );
    expect(pre).toMatchObject({ password_hash: null, email_verified_at: null, national_id: 'V-30555801' });
    const enr = await q(
      `SELECT student_id, status FROM enrollment WHERE section_id = $1 AND student_id = ANY($2) ORDER BY status`,
      [w.sectionId, [pre.user_id, verified.id]],
    );
    expect(enr).toEqual([
      { student_id: verified.id, status: 'active' },
      { student_id: pre.user_id, status: 'invited' },
    ]);
    const mem = await q(`SELECT user_id, status FROM membership WHERE institution_id = $1 AND role = 'student' ORDER BY status`, [
      w.institutionId,
    ]);
    expect(mem).toEqual([
      { user_id: verified.id, status: 'active' },
      { user_id: pre.user_id, status: 'invited' },
    ]);
    const audits = await auditRows('roster_imported', w.sectionId);
    expect(audits).toHaveLength(1);
    expect(JSON.parse(audits[0].new_value!)).toEqual({ imported: 2, created: 1, invited: 1, activated: 1, errorCount: 1 });
  });

  it('keeps a verified account invited and marks the row when the section is full', async () => {
    const w = await world({ capacity: 1 });
    await addStudent(w);
    const verified = await signUpComplete(ctx, { nationalId: 'V-31999003', email: 'llena@gmail.com' });
    const csv = `cedula,nombres,apellidos,correo\nV-31999003,Ana,Sofía,${verified.email}`;
    const res = await post(`${base(w)}/sections/${w.sectionId}/roster`, w.teacher, { csv });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ imported: 0, errorCount: 1 });
    expect(res.body.rows[0]).toMatchObject({ status: 'error', error: 'La sección ya no tiene cupo.' });
    expect(await q(`SELECT 1 FROM enrollment WHERE section_id = $1 AND student_id = $2`, [w.sectionId, verified.id])).toHaveLength(0);
  });
});

describe('roster CSV never undoes an admin decision', () => {
  const rosterOf = (person: Person, nationalId: string) =>
    `cedula,nombres,apellidos,correo\n${nationalId},Ana,Sofía,${person.email}`;
  const removedMessage = 'Esta persona fue retirada de la institución; un administrador debe readmitirla.';
  const rejectedMessage = 'La institución rechazó a esta persona; un administrador debe readmitirla.';

  it.each([
    ['removed', 'student', 'V-31888001', removedMessage],
    ['removed', 'teacher', 'V-31888002', removedMessage],
    ['rejected', 'student', 'V-31888003', rejectedMessage],
  ])('reports a %s %s membership as a row error and writes nothing for it', async (status, role, nationalId, message) => {
    const w = await world();
    const person = await signUpComplete(ctx, { nationalId, email: `ret.${nationalId.slice(2)}@gmail.com` });
    await addMembership(person.id, w.institutionId, role, status);
    const csv = rosterOf(person, nationalId);

    const preview = await post(`${base(w)}/sections/${w.sectionId}/roster/preview`, w.teacher, { csv });
    expect(preview.status).toBe(200);
    expect(preview.body).toMatchObject({ validCount: 0, errorCount: 1 });
    expect(preview.body.rows[0]).toMatchObject({ line: 2, status: 'error', error: message });

    const res = await post(`${base(w)}/sections/${w.sectionId}/roster`, w.teacher, { csv });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ imported: 0, created: 0, invited: 0, activated: 0, errorCount: 1 });
    expect(res.body.rows[0]).toMatchObject({ line: 2, status: 'error', error: message });
    expect(await q(`SELECT role, status FROM membership WHERE user_id = $1 AND institution_id = $2`, [person.id, w.institutionId]))
      .toEqual([{ role, status }]);
    expect(await q(`SELECT 1 FROM enrollment WHERE student_id = $1`, [person.id])).toHaveLength(0);
    const audits = await auditRows('roster_imported', w.sectionId);
    expect(audits).toHaveLength(1);
    expect(JSON.parse(audits[0].new_value!)).toEqual({ imported: 0, created: 0, invited: 0, activated: 0, errorCount: 1 });
  });

  it('leaves a pending institution request pending and invites a verified account instead of activating it', async () => {
    const w = await world();
    const person = await signUpComplete(ctx, { nationalId: 'V-31888004', email: 'pendiente.inst@gmail.com' });
    await addMembership(person.id, w.institutionId, 'student', 'pending');
    const csv = rosterOf(person, 'V-31888004');

    const preview = await post(`${base(w)}/sections/${w.sectionId}/roster/preview`, w.teacher, { csv });
    expect(preview.body).toMatchObject({ validCount: 1, errorCount: 0 });
    expect(preview.body.rows[0]).toMatchObject({ status: 'existing' });

    const res = await post(`${base(w)}/sections/${w.sectionId}/roster`, w.teacher, { csv });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ imported: 1, created: 0, invited: 1, activated: 0, errorCount: 0 });
    expect(await q(`SELECT role, status FROM membership WHERE user_id = $1 AND institution_id = $2`, [person.id, w.institutionId]))
      .toEqual([{ role: 'student', status: 'pending' }]);
    expect(await q(`SELECT status FROM enrollment WHERE section_id = $1 AND student_id = $2`, [w.sectionId, person.id])).toEqual([
      { status: 'invited' },
    ]);
    const audits = await auditRows('roster_imported', w.sectionId);
    expect(JSON.parse(audits[0].new_value!)).toEqual({ imported: 1, created: 0, invited: 1, activated: 0, errorCount: 0 });
  });
});

describe('roster CSV file size (docs/06_importacion_csv.md: up to 2,000 rows)', () => {
  const rows = (count: number, prefix: string) =>
    [
      'cedula;nombres;apellidos;correo',
      ...Array.from(
        { length: count },
        (_, i) =>
          `V-${prefix}${String(i).padStart(4, '0')};María Alejandra;Hernández Rodríguez;maria.alejandra.${prefix}.${i}@universidad.edu.ve`,
      ),
    ].join('\r\n');
  const sendCsv = (w: World, kind: 'roster/preview' | 'roster', csv: string) =>
    auth(request(app).post(`${base(w)}/sections/${w.sectionId}/${kind}`), w.teacher)
      .set('Content-Type', 'text/csv')
      .send(csv);

  it('previews and imports a 2,000-row file sent as text/csv', async () => {
    const w = await world();
    const csv = rows(2000, '3077');
    expect(Buffer.byteLength(csv)).toBeGreaterThan(100 * 1024);
    const preview = await sendCsv(w, 'roster/preview', csv);
    expect(preview.status).toBe(200);
    expect(preview.body).toMatchObject({ validCount: 2000, errorCount: 0 });
    expect(await q(`SELECT 1 FROM app_user WHERE national_id LIKE 'V-3077%'`)).toHaveLength(0);

    const res = await sendCsv(w, 'roster', csv);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ imported: 2000, created: 2000, invited: 2000, activated: 0, errorCount: 0 });
    expect(await q(`SELECT 1 FROM enrollment WHERE section_id = $1 AND status = 'invited'`, [w.sectionId])).toHaveLength(2000);
  });

  it('rejects 2,001 rows with the row-limit message and writes nothing', async () => {
    const w = await world();
    const csv = rows(2001, '3078');
    for (const kind of ['roster/preview', 'roster'] as const) {
      const res = await sendCsv(w, kind, csv);
      expect(res.status).toBe(400);
      expect(res.body.error).toMatchObject({ code: 'VALIDATION', fields: { csv: 'El archivo tiene más de 2000 filas.' } });
    }
    expect(await q(`SELECT 1 FROM app_user WHERE national_id LIKE 'V-3078%'`)).toHaveLength(0);
    expect(await auditRows('roster_imported', w.sectionId)).toHaveLength(0);
  });

  it('still accepts JSON { csv, fileName }', async () => {
    const w = await world();
    const res = await post(`${base(w)}/sections/${w.sectionId}/roster/preview`, w.teacher, {
      csv: rows(2, '3079'),
      fileName: 'lista.csv',
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ validCount: 2, errorCount: 0 });
  });
});
