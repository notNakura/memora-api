// Gestión académica (35, CU-03, CU-28): terms, subjects, units, sections and teachers waiting for
// confirmation. Every write records audit_log in the same transaction. Scope checks happen in
// the router with the access guards; here every query is also limited to the institution.
import { randomInt } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { audit } from '../audit/audit.js';
import { withTransaction } from '../db.js';
import { lockAssignedDecks, shareAssignedDecks } from '../decks/assignments.js';
import { ApiError } from '../http/errors.js';
import { CODE_ALPHABET } from '../institutions/join-codes.js';
import type {
  CreateSection,
  CreateSubject,
  CreateTerm,
  CreateUnit,
  UpdateSection,
  UpdateSubject,
  UpdateTerm,
  UpdateUnit,
} from './validation.js';
import { END_AFTER_START } from './validation.js';

export type Term = { termId: number; name: string; startsOn: string; endsOn: string; status: 'open' | 'closed' };
export type Unit = { unitId: number; number: number; name: string };
export type Subject = { subjectId: number; code: string; name: string; units: Unit[] };
export type Section = {
  sectionId: number;
  subjectId: number;
  subjectCode: string;
  subjectName: string;
  termId: number;
  termName: string;
  name: string;
  joinCode: string;
  joinMode: 'open' | 'approval' | 'roster';
  capacity: number | null;
  codeExpiresAt: string | null;
  isArchived: boolean;
  teacherId: number | null;
  teacherName: string | null;
  studentCount: number;
};
export type PendingTeacher = { membershipId: number; userId: number; name: string; email: string; requestedAt: string };

/** Who acts and where: the caller's user id and active institution (req.scope). */
export type Actor = { userId: number; institutionId: number; institutionName: string };

export const notFound = () => new ApiError(404, 'NOT_FOUND', 'No encontramos lo que buscas.');

/** A new random six-character section code (RNF-14 alphabet, crypto randomness). */
export const generateSectionCode = () =>
  Array.from({ length: 6 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('');

/** Turns a UNIQUE violation of `constraint` into a 409 with the given code and message. */
async function unique<T>(work: () => Promise<T>, conflicts: Record<string, [string, string]>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    const pgErr = err as { code?: string; constraint?: string };
    const hit = pgErr.code === '23505' && pgErr.constraint ? conflicts[pgErr.constraint] : undefined;
    if (hit) throw new ApiError(409, hit[0], hit[1]);
    throw err;
  }
}

const TERM_COLUMNS = `term_id, name, to_char(starts_on, 'YYYY-MM-DD') AS starts_on,
  to_char(ends_on, 'YYYY-MM-DD') AS ends_on, status`;
type TermRow = { term_id: number; name: string; starts_on: string; ends_on: string; status: Term['status'] };
const toTerm = (r: TermRow): Term => ({
  termId: r.term_id,
  name: r.name,
  startsOn: r.starts_on,
  endsOn: r.ends_on,
  status: r.status,
});

const SECTION_SELECT = `
  SELECT s.section_id, s.subject_id, subj.code AS subject_code, subj.name AS subject_name, s.term_id,
         t.name AS term_name, s.name, s.join_code, s.join_mode, s.capacity,
         to_char(s.code_expires_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS code_expires_at, s.is_archived, s.teacher_id,
         NULLIF(concat_ws(' ', u.first_names, u.last_names), '') AS teacher_name,
         (SELECT count(*)::int FROM enrollment e WHERE e.section_id = s.section_id AND e.status = 'active')
           AS student_count
    FROM section s
    JOIN subject subj ON subj.subject_id = s.subject_id
    JOIN area a ON a.area_id = subj.area_id
    JOIN academic_term t ON t.term_id = s.term_id
    LEFT JOIN app_user u ON u.user_id = s.teacher_id`;
type SectionRow = {
  section_id: number;
  subject_id: number;
  subject_code: string;
  subject_name: string;
  term_id: number;
  term_name: string;
  name: string;
  join_code: string;
  join_mode: Section['joinMode'];
  capacity: number | null;
  code_expires_at: string | null;
  is_archived: boolean;
  teacher_id: number | null;
  teacher_name: string | null;
  student_count: number;
};
const toSection = (r: SectionRow): Section => ({
  sectionId: r.section_id,
  subjectId: r.subject_id,
  subjectCode: r.subject_code,
  subjectName: r.subject_name,
  termId: r.term_id,
  termName: r.term_name,
  name: r.name,
  joinCode: r.join_code,
  joinMode: r.join_mode,
  capacity: r.capacity,
  codeExpiresAt: r.code_expires_at,
  isArchived: r.is_archived,
  teacherId: r.teacher_id,
  teacherName: r.teacher_name,
  studentCount: r.student_count,
});

const TERM_CONFLICTS: Record<string, [string, string]> = {
  academic_term_institution_id_name_key: ['TERM_NAME_TAKEN', 'Ya existe un lapso con ese nombre.'],
};
const SUBJECT_CONFLICTS: Record<string, [string, string]> = {
  subject_area_id_code_key: ['SUBJECT_CODE_TAKEN', 'Ya existe una materia con ese código en el área.'],
};
const UNIT_CONFLICTS: Record<string, [string, string]> = {
  unit_subject_id_number_key: ['UNIT_NUMBER_TAKEN', 'Ya existe una unidad con ese número en la materia.'],
};
const SECTION_CONFLICTS: Record<string, [string, string]> = {
  section_subject_id_term_id_name_key: [
    'SECTION_NAME_TAKEN',
    'Ya existe una sección con ese nombre en la materia y el lapso.',
  ],
};

const sectionNameTaken = () => new ApiError(409, ...SECTION_CONFLICTS.section_subject_id_term_id_name_key);

/** «Sección A» and «sección a» are the same section for whoever chooses it. Two at once wait for each other. */
async function checkSectionName(client: PoolClient, subjectId: number, termId: number, name: string, exceptId: number | null = null) {
  await client.query(`SELECT 1 FROM subject WHERE subject_id = $1 FOR NO KEY UPDATE`, [subjectId]);
  const { rowCount } = await client.query(
    `SELECT 1 FROM section WHERE subject_id = $1 AND term_id = $2 AND lower(name) = lower($3)
        AND section_id IS DISTINCT FROM $4 LIMIT 1`,
    [subjectId, termId, name, exceptId],
  );
  if (rowCount) throw sectionNameTaken();
}

/**
 * RF-47: in the transaction that closes the term, already locked. Like updateSection, archiving locks no deck: only
 * bringing a section back changes its decks. Reopening the term does not bring them back.
 */
async function archiveSections(client: PoolClient, actor: Actor, termId: number) {
  const { rows } = await client.query<SectionRow>(
    `${SECTION_SELECT} WHERE s.term_id = $1 AND NOT s.is_archived ORDER BY s.section_id FOR UPDATE OF s`,
    [termId],
  );
  await client.query(`UPDATE section SET is_archived = TRUE WHERE section_id = ANY($1::int[])`, [rows.map((r) => r.section_id)]);
  for (const section of rows.map(toSection)) {
    await audit(client, {
      userId: actor.userId,
      institutionId: actor.institutionId,
      action: 'section_archived',
      tableName: 'section',
      recordId: section.sectionId,
      oldValue: section,
      newValue: { ...section, isArchived: true },
    });
  }
}

const fit = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

export function createAcademicService(pool: Pool) {
  /** Area of a subject, unit, section or area of this institution, or null. */
  async function areaOf(kind: 'area' | 'subject' | 'unit' | 'section', id: number, institutionId: number) {
    const sql = {
      area: `SELECT a.area_id FROM area a WHERE a.area_id = $1 AND a.institution_id = $2`,
      subject: `SELECT a.area_id FROM subject s JOIN area a ON a.area_id = s.area_id
                 WHERE s.subject_id = $1 AND a.institution_id = $2`,
      unit: `SELECT a.area_id FROM unit un JOIN subject s ON s.subject_id = un.subject_id
               JOIN area a ON a.area_id = s.area_id WHERE un.unit_id = $1 AND a.institution_id = $2`,
      section: `SELECT a.area_id FROM section se JOIN subject s ON s.subject_id = se.subject_id
                  JOIN area a ON a.area_id = s.area_id WHERE se.section_id = $1 AND a.institution_id = $2`,
    }[kind];
    const { rows } = await pool.query<{ area_id: number }>(sql, [id, institutionId]);
    return rows[0]?.area_id ?? null;
  }

  async function listTerms(institutionId: number): Promise<Term[]> {
    const { rows } = await pool.query<TermRow>(
      `SELECT ${TERM_COLUMNS} FROM academic_term WHERE institution_id = $1 ORDER BY starts_on DESC, term_id DESC`,
      [institutionId],
    );
    return rows.map(toTerm);
  }

  async function termFor(client: PoolClient, termId: number, institutionId: number, lock: '' | 'FOR SHARE' | 'FOR UPDATE') {
    const { rows } = await client.query<TermRow>(
      `SELECT ${TERM_COLUMNS} FROM academic_term WHERE term_id = $1 AND institution_id = $2 ${lock}`,
      [termId, institutionId],
    );
    if (!rows[0]) throw notFound();
    return toTerm(rows[0]);
  }

  async function pendingTeacherCount(institutionId: number) {
    const { rows } = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM membership WHERE institution_id = $1 AND role = 'teacher' AND status = 'pending'`,
      [institutionId],
    );
    return rows[0].n;
  }

  async function sectionById(client: Pool | PoolClient, sectionId: number): Promise<Section> {
    const { rows } = await client.query<SectionRow>(`${SECTION_SELECT} WHERE s.section_id = $1`, [sectionId]);
    if (!rows[0]) throw notFound();
    return toSection(rows[0]);
  }

  async function subjectById(client: Pool | PoolClient, subjectId: number): Promise<Subject> {
    const { rows } = await client.query<{ subject_id: number; code: string; name: string }>(
      `SELECT subject_id, code, name FROM subject WHERE subject_id = $1`,
      [subjectId],
    );
    if (!rows[0]) throw notFound();
    const units = await client.query<{ unit_id: number; number: number; name: string }>(
      `SELECT unit_id, number, name FROM unit WHERE subject_id = $1 ORDER BY number`,
      [subjectId],
    );
    return {
      subjectId: rows[0].subject_id,
      code: rows[0].code,
      name: rows[0].name,
      units: units.rows.map((u) => ({ unitId: u.unit_id, number: u.number, name: u.name })),
    };
  }

  /** teacherId must be an active teacher membership of the institution. */
  async function assertTeacher(client: PoolClient, teacherId: number | null | undefined, institutionId: number) {
    if (teacherId === null || teacherId === undefined) return;
    const { rowCount } = await client.query(
      `SELECT 1 FROM membership WHERE user_id = $1 AND institution_id = $2 AND role = 'teacher' AND status = 'active'`,
      [teacherId, institutionId],
    );
    if (!rowCount) {
      throw new ApiError(400, 'VALIDATION', 'Revisa los datos marcados.', {
        teacherId: 'Elige un profesor activo de la institución.',
      });
    }
  }

  async function newSectionCode(client: PoolClient) {
    for (;;) {
      const code = generateSectionCode();
      const { rowCount } = await client.query(`SELECT 1 FROM section WHERE join_code = $1`, [code]);
      if (!rowCount) return code;
    }
  }

  return {
    areaOf,

    async overview(scope: { institutionId: number; name: string; roles: string[]; areas: { areaId: number; name: string }[] }) {
      return {
        institutionName: scope.name,
        canManageTerms: scope.roles.includes('institution_admin'),
        areas: scope.areas,
        terms: await listTerms(scope.institutionId),
        pendingTeacherCount: await pendingTeacherCount(scope.institutionId),
      };
    },

    listTerms,

    createTerm: (actor: Actor, input: CreateTerm) =>
      unique(
        () =>
          withTransaction(pool, async (client) => {
            const { rows } = await client.query<TermRow>(
              `INSERT INTO academic_term (institution_id, name, starts_on, ends_on) VALUES ($1, $2, $3, $4)
               RETURNING ${TERM_COLUMNS}`,
              [actor.institutionId, input.name, input.startsOn, input.endsOn],
            );
            const term = toTerm(rows[0]);
            await audit(client, {
              userId: actor.userId,
              institutionId: actor.institutionId,
              action: 'term_created',
              tableName: 'academic_term',
              recordId: term.termId,
              newValue: term,
            });
            return term;
          }),
        TERM_CONFLICTS,
      ),

    updateTerm: (actor: Actor, termId: number, input: UpdateTerm) =>
      unique(
        () =>
          withTransaction(pool, async (client) => {
            const old = await termFor(client, termId, actor.institutionId, 'FOR UPDATE');
            const next = { ...old, ...Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)) };
            if (next.endsOn <= next.startsOn) {
              throw new ApiError(400, 'VALIDATION', 'Revisa los datos marcados.', { endsOn: END_AFTER_START });
            }
            const { rows } = await client.query<TermRow>(
              `UPDATE academic_term SET name = $2, starts_on = $3, ends_on = $4, status = $5 WHERE term_id = $1
               RETURNING ${TERM_COLUMNS}`,
              [termId, next.name, next.startsOn, next.endsOn, next.status],
            );
            const term = toTerm(rows[0]);
            const action =
              old.status !== term.status ? (term.status === 'closed' ? 'term_closed' : 'term_reopened') : 'term_updated';
            await audit(client, {
              userId: actor.userId,
              institutionId: actor.institutionId,
              action,
              tableName: 'academic_term',
              recordId: termId,
              oldValue: old,
              newValue: term,
            });
            if (action === 'term_closed') await archiveSections(client, actor, termId);
            return term;
          }),
        TERM_CONFLICTS,
      ),

    deleteTerm: (actor: Actor, termId: number) =>
      withTransaction(pool, async (client) => {
        const old = await termFor(client, termId, actor.institutionId, 'FOR UPDATE');
        const used = await client.query(`SELECT 1 FROM section WHERE term_id = $1 LIMIT 1`, [termId]);
        if (used.rowCount) {
          throw new ApiError(409, 'TERM_IN_USE', 'Este lapso tiene secciones. Ciérralo en lugar de eliminarlo.');
        }
        await client.query(`DELETE FROM academic_term WHERE term_id = $1`, [termId]);
        await audit(client, {
          userId: actor.userId,
          institutionId: actor.institutionId,
          action: 'term_deleted',
          tableName: 'academic_term',
          recordId: termId,
          oldValue: old,
        });
      }),

    async listSubjects(areaId: number): Promise<Subject[]> {
      const { rows } = await pool.query<{ subject_id: number }>(
        `SELECT subject_id FROM subject WHERE area_id = $1 ORDER BY code, subject_id`,
        [areaId],
      );
      return Promise.all(rows.map((r) => subjectById(pool, r.subject_id)));
    },

    createSubject: (actor: Actor, areaId: number, input: CreateSubject) =>
      unique(
        () =>
          withTransaction(pool, async (client) => {
            const { rows } = await client.query<{ subject_id: number }>(
              `INSERT INTO subject (area_id, code, name) VALUES ($1, $2, $3) RETURNING subject_id`,
              [areaId, input.code, input.name],
            );
            const subject = await subjectById(client, rows[0].subject_id);
            await audit(client, {
              userId: actor.userId,
              institutionId: actor.institutionId,
              action: 'subject_created',
              tableName: 'subject',
              recordId: subject.subjectId,
              newValue: { areaId, code: subject.code, name: subject.name },
            });
            return subject;
          }),
        SUBJECT_CONFLICTS,
      ),

    updateSubject: (actor: Actor, subjectId: number, input: UpdateSubject) =>
      unique(
        () =>
          withTransaction(pool, async (client) => {
            const old = await subjectById(client, subjectId);
            await client.query(
              `UPDATE subject SET code = COALESCE($2, code), name = COALESCE($3, name) WHERE subject_id = $1`,
              [subjectId, input.code ?? null, input.name ?? null],
            );
            const subject = await subjectById(client, subjectId);
            await audit(client, {
              userId: actor.userId,
              institutionId: actor.institutionId,
              action: 'subject_updated',
              tableName: 'subject',
              recordId: subjectId,
              oldValue: { code: old.code, name: old.name },
              newValue: { code: subject.code, name: subject.name },
            });
            return subject;
          }),
        SUBJECT_CONFLICTS,
      ),

    deleteSubject: (actor: Actor, subjectId: number) =>
      withTransaction(pool, async (client) => {
        const old = await subjectById(client, subjectId);
        const used = await client.query(
          `SELECT 1 FROM section WHERE subject_id = $1 UNION ALL SELECT 1 FROM deck WHERE subject_id = $1 LIMIT 1`,
          [subjectId],
        );
        if (used.rowCount) {
          throw new ApiError(409, 'SUBJECT_IN_USE', 'Esta materia tiene secciones o mazos y no se puede eliminar.');
        }
        await client.query(`DELETE FROM subject WHERE subject_id = $1`, [subjectId]);
        await audit(client, {
          userId: actor.userId,
          institutionId: actor.institutionId,
          action: 'subject_deleted',
          tableName: 'subject',
          recordId: subjectId,
          oldValue: { code: old.code, name: old.name, units: old.units.length },
        });
      }),

    createUnit: (actor: Actor, subjectId: number, input: CreateUnit) =>
      unique(
        () =>
          withTransaction(pool, async (client) => {
            const { rows } = await client.query<{ unit_id: number; number: number; name: string }>(
              `INSERT INTO unit (subject_id, number, name) VALUES ($1, $2, $3) RETURNING unit_id, number, name`,
              [subjectId, input.number, input.name],
            );
            const unit: Unit = { unitId: rows[0].unit_id, number: rows[0].number, name: rows[0].name };
            await audit(client, {
              userId: actor.userId,
              institutionId: actor.institutionId,
              action: 'unit_created',
              tableName: 'unit',
              recordId: unit.unitId,
              newValue: { subjectId, number: unit.number, name: unit.name },
            });
            return unit;
          }),
        UNIT_CONFLICTS,
      ),

    updateUnit: (actor: Actor, unitId: number, input: UpdateUnit) =>
      unique(
        () =>
          withTransaction(pool, async (client) => {
            const old = await client.query<{ number: number; name: string }>(
              `SELECT number, name FROM unit WHERE unit_id = $1 FOR UPDATE`,
              [unitId],
            );
            if (!old.rows[0]) throw notFound();
            const { rows } = await client.query<{ unit_id: number; number: number; name: string }>(
              `UPDATE unit SET number = COALESCE($2, number), name = COALESCE($3, name) WHERE unit_id = $1
               RETURNING unit_id, number, name`,
              [unitId, input.number ?? null, input.name ?? null],
            );
            const unit: Unit = { unitId: rows[0].unit_id, number: rows[0].number, name: rows[0].name };
            await audit(client, {
              userId: actor.userId,
              institutionId: actor.institutionId,
              action: 'unit_updated',
              tableName: 'unit',
              recordId: unitId,
              oldValue: old.rows[0],
              newValue: { number: unit.number, name: unit.name },
            });
            return unit;
          }),
        UNIT_CONFLICTS,
      ),

    deleteUnit: (actor: Actor, unitId: number) =>
      withTransaction(pool, async (client) => {
        const old = await client.query<{ number: number; name: string }>(
          `SELECT number, name FROM unit WHERE unit_id = $1 FOR UPDATE`,
          [unitId],
        );
        if (!old.rows[0]) throw notFound();
        const used = await client.query(`SELECT 1 FROM card WHERE unit_id = $1 LIMIT 1`, [unitId]);
        if (used.rowCount) {
          throw new ApiError(409, 'UNIT_IN_USE', 'Esta unidad tiene tarjetas y no se puede eliminar.');
        }
        await client.query(`DELETE FROM unit WHERE unit_id = $1`, [unitId]);
        await audit(client, {
          userId: actor.userId,
          institutionId: actor.institutionId,
          action: 'unit_deleted',
          tableName: 'unit',
          recordId: unitId,
          oldValue: old.rows[0],
        });
      }),

    async listSections(areaId: number, termId: number | null): Promise<Section[]> {
      const { rows } = await pool.query<SectionRow>(
        `${SECTION_SELECT} WHERE a.area_id = $1 AND ($2::int IS NULL OR s.term_id = $2)
         ORDER BY s.is_archived, subj.code, s.name, s.section_id`,
        [areaId, termId],
      );
      return rows.map(toSection);
    },

    createSection: (actor: Actor, subjectId: number, input: CreateSection) =>
      unique(
        () =>
          withTransaction(pool, async (client) => {
            // Whoever is closing the term ends first, so no section is left open in it.
            const term = await termFor(client, input.termId, actor.institutionId, 'FOR SHARE').catch((err) => {
              if (!(err instanceof ApiError)) throw err;
              throw new ApiError(400, 'VALIDATION', 'Revisa los datos marcados.', { termId: 'Elige el lapso.' });
            });
            if (term.status === 'closed') throw new ApiError(409, 'TERM_CLOSED', 'Ese lapso está cerrado.');
            await assertTeacher(client, input.teacherId, actor.institutionId);
            await checkSectionName(client, subjectId, input.termId, input.name);
            const { rows } = await client.query<{ section_id: number }>(
              `INSERT INTO section (subject_id, term_id, teacher_id, name, join_code, code_expires_at, join_mode, capacity)
               VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7, 'roster'), $8) RETURNING section_id`,
              [
                subjectId,
                input.termId,
                input.teacherId ?? null,
                input.name,
                await newSectionCode(client),
                input.codeExpiresAt ?? null,
                input.joinMode ?? null,
                input.capacity ?? null,
              ],
            );
            const section = await sectionById(client, rows[0].section_id);
            await audit(client, {
              userId: actor.userId,
              institutionId: actor.institutionId,
              action: 'section_created',
              tableName: 'section',
              recordId: section.sectionId,
              newValue: section,
            });
            return section;
          }),
        SECTION_CONFLICTS,
      ),

    updateSection: (actor: Actor, sectionId: number, input: UpdateSection) =>
      unique(
        () =>
          withTransaction(pool, async (client) => {
            if (input.isArchived === false) await lockAssignedDecks(client, sectionId);
            await client.query(`SELECT 1 FROM section WHERE section_id = $1 FOR UPDATE`, [sectionId]);
            const old = await sectionById(client, sectionId);
            await assertTeacher(client, input.teacherId, actor.institutionId);
            if (input.name !== undefined && input.name !== old.name) {
              await checkSectionName(client, old.subjectId, old.termId, input.name, sectionId);
            }
            const has = (key: keyof UpdateSection) => input[key] !== undefined;
            await client.query(
              `UPDATE section SET
                 name = CASE WHEN $2 THEN $3 ELSE name END,
                 join_mode = CASE WHEN $4 THEN $5 ELSE join_mode END,
                 capacity = CASE WHEN $6 THEN $7::smallint ELSE capacity END,
                 code_expires_at = CASE WHEN $8 THEN $9::timestamp ELSE code_expires_at END,
                 teacher_id = CASE WHEN $10 THEN $11::int ELSE teacher_id END,
                 is_archived = CASE WHEN $12 THEN $13 ELSE is_archived END
               WHERE section_id = $1`,
              [
                sectionId,
                has('name'),
                input.name ?? null,
                has('joinMode'),
                input.joinMode ?? null,
                has('capacity'),
                input.capacity ?? null,
                has('codeExpiresAt'),
                input.codeExpiresAt ?? null,
                has('teacherId'),
                input.teacherId ?? null,
                has('isArchived'),
                input.isArchived ?? null,
              ],
            );
            const section = await sectionById(client, sectionId);
            const action =
              old.isArchived !== section.isArchived
                ? section.isArchived
                  ? 'section_archived'
                  : 'section_restored'
                : 'section_updated';
            await audit(client, {
              userId: actor.userId,
              institutionId: actor.institutionId,
              action,
              tableName: 'section',
              recordId: sectionId,
              oldValue: old,
              newValue: section,
            });
            if (action === 'section_restored') await shareAssignedDecks(client, actor, sectionId);
            return section;
          }),
        SECTION_CONFLICTS,
      ),

    /** CU-37 5a: a new code; the old code, link and QR stop working. */
    renewSectionCode: (actor: Actor, sectionId: number) =>
      withTransaction(pool, async (client) => {
        await client.query(`SELECT 1 FROM section WHERE section_id = $1 FOR UPDATE`, [sectionId]);
        const old = await sectionById(client, sectionId);
        let code = await newSectionCode(client);
        while (code === old.joinCode) code = await newSectionCode(client);
        await client.query(`UPDATE section SET join_code = $2 WHERE section_id = $1`, [sectionId, code]);
        await audit(client, {
          userId: actor.userId,
          institutionId: actor.institutionId,
          action: 'section_code_renewed',
          tableName: 'section',
          recordId: sectionId,
          oldValue: { joinCode: old.joinCode },
          newValue: { joinCode: code },
        });
        return sectionById(client, sectionId);
      }),

    async listTeachers(institutionId: number) {
      const { rows } = await pool.query<{ user_id: number; name: string }>(
        `SELECT u.user_id, concat_ws(' ', u.first_names, u.last_names) AS name
           FROM membership m JOIN app_user u ON u.user_id = m.user_id
          WHERE m.institution_id = $1 AND m.role = 'teacher' AND m.status = 'active'
          ORDER BY u.last_names, u.first_names, u.user_id`,
        [institutionId],
      );
      return rows.map((r) => ({ userId: r.user_id, name: r.name }));
    },

    async listPendingTeachers(institutionId: number): Promise<PendingTeacher[]> {
      const { rows } = await pool.query<{
        membership_id: number;
        user_id: number;
        name: string;
        email: string;
        requested_at: string;
      }>(
        `SELECT m.membership_id, u.user_id, concat_ws(' ', u.first_names, u.last_names) AS name, u.email,
                to_char(m.created_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS requested_at
           FROM membership m JOIN app_user u ON u.user_id = m.user_id
          WHERE m.institution_id = $1 AND m.role = 'teacher' AND m.status = 'pending'
          ORDER BY m.created_at, m.membership_id`,
        [institutionId],
      );
      return rows.map((r) => ({
        membershipId: r.membership_id,
        userId: r.user_id,
        name: r.name,
        email: r.email,
        requestedAt: r.requested_at,
      }));
    },

    /** RF-67: a teacher waits for an administrator (of the institution or of an area). */
    reviewTeacher: (actor: Actor, membershipId: number, decision: 'active' | 'rejected') =>
      withTransaction(pool, async (client) => {
        const { rows } = await client.query<{ user_id: number; status: string }>(
          `SELECT user_id, status FROM membership
            WHERE membership_id = $1 AND institution_id = $2 AND role = 'teacher' FOR UPDATE`,
          [membershipId, actor.institutionId],
        );
        const found = rows[0];
        if (!found) throw notFound();
        if (found.status !== 'pending') {
          throw new ApiError(409, 'REQUEST_ALREADY_HANDLED', 'Esta solicitud ya fue atendida.');
        }
        await client.query(`UPDATE membership SET status = $2, approved_by = $3 WHERE membership_id = $1`, [
          membershipId,
          decision,
          actor.userId,
        ]);
        await audit(client, {
          userId: actor.userId,
          institutionId: actor.institutionId,
          action: decision === 'active' ? 'teacher_approved' : 'teacher_rejected',
          tableName: 'membership',
          recordId: membershipId,
          oldValue: { status: 'pending' },
          newValue: { status: decision },
        });
        const [title, body] =
          decision === 'active'
            ? ['Ya eres profesor', `Tu ingreso como profesor en ${actor.institutionName} fue confirmado.`]
            : ['Solicitud no aprobada', `Tu solicitud para ser profesor en ${actor.institutionName} no fue aprobada.`];
        await client.query(
          `INSERT INTO notification (user_id, type, title, body, link) VALUES ($1, 'membership_update', $2, $3, 'instituciones')`,
          [found.user_id, title, fit(body, 200)],
        );
        return { membershipId, status: decision };
      }),
  };
}

export type AcademicService = ReturnType<typeof createAcademicService>;
