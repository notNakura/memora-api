// Teacher panel: Panel docente (24), Mi sección (25), Invitar a la sección (26),
// Solicitudes de ingreso (27), Desempeño del estudiante (28) and the section roster CSV (RF-48).
// RNF-12: the teacher only sees students of their own sections; birth date and sex are never read here.
// Mastery (a working assumption): a student's mastery of a unit is the share of that unit's cards in
// the section's decks (assigned or endorsed) whose card_state is 'mastered'; students who have not reviewed
// any of those cards yet count as "no data" (CU-23 2a) and are left out of the section averages.
import { randomInt } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { audit } from '../audit/audit.js';
import { withTransaction } from '../db.js';
import { VISIBLE_DECKS } from '../decks/visibility.js';
import { ApiError } from '../http/errors.js';
import { CODE_ALPHABET, sectionFull } from '../institutions/join-codes.js';
import { membershipStatus, upsertMembership } from '../institutions/memberships.js';
import { isCodeExpired, LOCAL_TODAY, localDateOf, today } from '../sync/local-day.js';
import { lockedUnitIds } from '../sync/locked-units.js';
import { STREAK_FIELDS } from '../sync/streak.js';
import { type Streak, streakOn } from '../sync/streak-rules.js';
import { parseRoster, type RosterRow } from './roster-csv.js';

type Db = Pool | PoolClient;
export type JoinMode = 'open' | 'approval' | 'roster';
export type AttentionReason = 'below_minimum' | 'inactive' | 'plan_incomplete' | 'assessment_missing';

/** Order in which the reasons are listed (CU-23 step 2). */
const ATTENTION_ORDER: AttentionReason[] = ['below_minimum', 'inactive', 'plan_incomplete', 'assessment_missing'];
/** "Varios días sin repasar" (CU-23 step 2), assumption: 3 days or more. */
export const INACTIVE_DAYS = 3;
const ACTIVITY_DAYS = 7;
const HARDEST_CARDS = 5;

export type SectionHeader = {
  sectionId: number;
  subjectCode: string;
  subjectName: string;
  sectionName: string;
  termName: string;
  joinCode: string;
  /** <public address of the server>/u/<CODE> (src/invitation). */
  inviteLink: string;
  joinMode: JoinMode;
  capacity: number | null;
  /** 'YYYY-MM-DD' (the code works until 23:59 of that day) or null when it does not expire. */
  codeExpiresOn: string | null;
  codeExpired: boolean;
  activeCount: number;
  pendingCount: number;
  invitedCount: number;
};

export type UnitMastery = { unitId: number; number: number; name: string; mastery: number | null };

const sectionNotFound = () => new ApiError(404, 'SECTION_NOT_FOUND', 'No encontramos esta sección.');
const studentNotFound = () => new ApiError(404, 'STUDENT_NOT_FOUND', 'Este estudiante no está en tu sección.');
const notPending = () =>
  new ApiError(409, 'REQUEST_NOT_PENDING', 'Alguna de estas solicitudes ya no está por confirmar. Actualiza la lista.');
const ADMIN_DECISION_ERRORS = {
  removed: 'Esta persona fue retirada de la institución; un administrador debe readmitirla.',
  rejected: 'La institución rechazó a esta persona; un administrador debe readmitirla.',
} as const;
const validation = (fields: Record<string, string>) => new ApiError(400, 'VALIDATION', 'Revisa los datos marcados.', fields);

const isCapacityTrigger = (err: unknown) => {
  const e = err as { code?: string; message?: string };
  return e.code === 'P0001' && /cupo/.test(e.message ?? '');
};
const isUniqueViolation = (err: unknown, constraint?: string) => {
  const e = err as { code?: string; constraint?: string };
  return e.code === '23505' && (constraint === undefined || e.constraint === constraint);
};

const percent = (part: number, total: number) => Math.round((100 * part) / total);
const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name, 'es');

const HEADER_SQL = `
  SELECT s.section_id, subj.code AS subject_code, subj.name AS subject_name, s.name AS section_name, t.name AS term_name,
         s.join_code, s.join_mode, s.capacity, to_char(s.code_expires_at, 'YYYY-MM-DD') AS code_expires_on,
         ${isCodeExpired('s.code_expires_at')} AS code_expired,
         (SELECT COUNT(*)::int FROM enrollment e WHERE e.section_id = s.section_id AND e.status = 'active') AS active_count,
         (SELECT COUNT(*)::int FROM enrollment e WHERE e.section_id = s.section_id AND e.status = 'pending') AS pending_count,
         (SELECT COUNT(*)::int FROM enrollment e WHERE e.section_id = s.section_id AND e.status = 'invited') AS invited_count,
         s.subject_id
    FROM section s
    JOIN subject subj ON subj.subject_id = s.subject_id
    JOIN academic_term t ON t.term_id = s.term_id`;

type HeaderRow = {
  section_id: number;
  subject_code: string;
  subject_name: string;
  section_name: string;
  term_name: string;
  join_code: string;
  join_mode: JoinMode;
  capacity: number | null;
  code_expires_on: string | null;
  code_expired: boolean;
  active_count: number;
  pending_count: number;
  invited_count: number;
  subject_id: number;
};

const headerOf = (r: HeaderRow, publicUrl: string): SectionHeader => ({
  sectionId: r.section_id,
  subjectCode: r.subject_code,
  subjectName: r.subject_name,
  sectionName: r.section_name,
  termName: r.term_name,
  joinCode: r.join_code,
  inviteLink: `${publicUrl}/u/${r.join_code}`,
  joinMode: r.join_mode,
  capacity: r.capacity,
  codeExpiresOn: r.code_expires_on,
  codeExpired: r.code_expired,
  activeCount: r.active_count,
  pendingCount: r.pending_count,
  invitedCount: r.invited_count,
});

/**
 * The section must be a non-archived section of the active institution taught by the caller. Anything
 * else is 404 SECTION_NOT_FOUND, so a teacher cannot probe other sections. `lock` serializes writes.
 */
export async function teacherSection(db: Db, institutionId: number, teacherId: number, sectionId: number, lock = false) {
  const { rows } = await db.query<HeaderRow>(
    `${HEADER_SQL}
      WHERE s.section_id = $1 AND s.teacher_id = $2 AND t.institution_id = $3 AND NOT s.is_archived
      ${lock ? 'FOR UPDATE OF s' : ''}`,
    [sectionId, teacherId, institutionId],
  );
  if (!rows[0]) throw sectionNotFound();
  return rows[0];
}

async function units(db: Db, subjectId: number) {
  const { rows } = await db.query<{ unit_id: number; number: number; name: string }>(
    'SELECT unit_id, number, name FROM unit WHERE subject_id = $1 ORDER BY number',
    [subjectId],
  );
  return rows;
}

type MasteryRow = { student_id: number; unit_id: number | null; total: number; mastered: number; reviewed: number };

/** Per student and unit: cards of the section's decks, mastered ones and reviewed ones (see Mastery above). */
async function masteryRows(db: Db, sectionId: number, studentIds: number[]): Promise<MasteryRow[]> {
  if (studentIds.length === 0) return [];
  const { rows } = await db.query<MasteryRow>(
    `WITH decks AS (
       SELECT deck_id FROM deck_assignment WHERE section_id = $1
       UNION SELECT deck_id FROM deck_endorsement WHERE section_id = $1 AND status = 'approved'),
     cards AS (
       SELECT c.card_id, c.unit_id FROM card c
         JOIN decks USING (deck_id) JOIN deck d ON d.deck_id = c.deck_id
        WHERE c.is_active AND NOT d.is_deleted)
     SELECT st.student_id, c.unit_id, COUNT(*)::int AS total,
            COUNT(*) FILTER (WHERE cs.status = 'mastered')::int AS mastered,
            COUNT(*) FILTER (WHERE cs.status IS NOT NULL AND cs.status <> 'new')::int AS reviewed
       FROM unnest($2::int[]) AS st(student_id)
       CROSS JOIN cards c
       LEFT JOIN card_state cs ON cs.student_id = st.student_id AND cs.card_id = c.card_id
      GROUP BY st.student_id, c.unit_id`,
    [sectionId, studentIds],
  );
  return rows;
}

/** Mastery of one student over some rows, or null when they reviewed none of those cards. */
function studentMastery(rows: MasteryRow[]): number | null {
  const total = rows.reduce((n, r) => n + r.total, 0);
  const reviewed = rows.reduce((n, r) => n + r.reviewed, 0);
  if (total === 0 || reviewed === 0) return null;
  return percent(
    rows.reduce((n, r) => n + r.mastered, 0),
    total,
  );
}

const average = (values: (number | null)[]) => {
  const known = values.filter((v): v is number => v !== null);
  return known.length === 0 ? null : Math.round(known.reduce((a, b) => a + b, 0) / known.length);
};

async function activeStudentIds(db: Db, sectionId: number) {
  const { rows } = await db.query<{ student_id: number }>(
    `SELECT student_id FROM enrollment WHERE section_id = $1 AND status = 'active'`,
    [sectionId],
  );
  return rows.map((r) => r.student_id);
}

/** RF-24: average mastery per unit of the section's active students who have data. */
async function sectionUnits(db: Db, sectionId: number, subjectId: number): Promise<UnitMastery[]> {
  const [unitRows, rows] = await Promise.all([
    units(db, subjectId),
    activeStudentIds(db, sectionId).then((ids) => masteryRows(db, sectionId, ids)),
  ]);
  return unitRows.map((u) => {
    const perStudent = new Map<number, MasteryRow[]>();
    for (const r of rows.filter((row) => row.unit_id === u.unit_id)) {
      perStudent.set(r.student_id, [...(perStudent.get(r.student_id) ?? []), r]);
    }
    return {
      unitId: u.unit_id,
      number: u.number,
      name: u.name,
      mastery: average([...perStudent.values()].map(studentMastery)),
    };
  });
}

const notify = (client: PoolClient, userId: number, title: string, body: string, link: string | null) =>
  client.query(`INSERT INTO notification (user_id, type, title, body, link) VALUES ($1, 'membership_update', $2, $3, $4)`, [
    userId,
    title,
    body.length <= 200 ? body : `${body.slice(0, 199)}…`,
    link,
  ]);

/** A new random 6-character section code (RNF-14 alphabet, crypto randomness). */
const generateSectionCode = () => Array.from({ length: 6 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('');

export type JoinSettingsPatch = { joinMode?: JoinMode; capacity?: number | null; codeExpiresOn?: string | null };

export type Actor = { userId: number; institutionId: number };

/** The person must have an active enrollment in the section (RNF-12). */
export async function assertActiveStudent(db: Db, sectionId: number, studentId: number) {
  const { rowCount } = await db.query(
    `SELECT 1 FROM enrollment WHERE section_id = $1 AND student_id = $2 AND status = 'active'`,
    [sectionId, studentId],
  );
  if (!rowCount) throw studentNotFound();
}

export function createTeacherService(pool: Pool, publicUrl: string) {
  const toHeader = (r: HeaderRow) => headerOf(r, publicUrl);

  /** Removed or rejected in any role of the institution: removed wins over rejected; null when neither. */
  async function adminDecision(db: Db, institutionId: number, userId: number) {
    const { rows } = await db.query<{ status: 'removed' | 'rejected' }>(
      `SELECT status FROM membership WHERE institution_id = $1 AND user_id = $2 AND status IN ('removed', 'rejected')
        ORDER BY status = 'removed' DESC LIMIT 1`,
      [institutionId, userId],
    );
    return rows[0]?.status ?? null;
  }

  /** Writes the roster rows that pass the database checks; with `dryRun` only classifies them. */
  async function runRoster(db: Db, section: HeaderRow, csv: string, actor: Actor, dryRun: boolean) {
    const rows = parseRoster(csv, section.join_code);
    let created = 0;
    let invited = 0;
    let activated = 0;
    const out: RosterRow[] = [];
    for (const row of rows) {
      if (row.status === 'error') {
        out.push(row);
        continue;
      }
      const { rows: found } = await db.query<{
        user_id: number;
        national_id: string | null;
        email: string;
        verified: boolean;
      }>(
        `SELECT user_id, national_id, email, email_verified_at IS NOT NULL AS verified FROM app_user
          WHERE national_id = $1 OR lower(email) = $2`,
        [row.nationalId, row.email],
      );
      const byId = found.find((u) => u.national_id === row.nationalId);
      const byEmail = found.find((u) => u.email.toLowerCase() === row.email);
      if (byId && byId !== byEmail) {
        out.push({ ...row, status: 'error', error: 'La cédula ya está registrada con otro correo.' });
        continue;
      }
      if (byEmail && byEmail !== byId) {
        out.push({ ...row, status: 'error', error: 'El correo ya está registrado con otra cédula.' });
        continue;
      }
      const account = byId ?? null;
      // The roster never undoes an admin decision about this person.
      const blocked = account ? await adminDecision(db, actor.institutionId, account.user_id) : null;
      if (blocked) {
        out.push({ ...row, status: 'error', error: ADMIN_DECISION_ERRORS[blocked] });
        continue;
      }
      let enrollment: string | null = null;
      if (account) {
        const { rows: e } = await db.query<{ status: string }>(
          'SELECT status FROM enrollment WHERE section_id = $1 AND student_id = $2',
          [section.section_id, account.user_id],
        );
        enrollment = e[0]?.status ?? null;
      }
      if (enrollment === 'active' || enrollment === 'invited') {
        out.push({ ...row, status: 'enrolled' });
        continue;
      }
      const classified: RosterRow = { ...row, status: account ? 'existing' : 'new' };
      if (dryRun) {
        out.push(classified);
        continue;
      }

      const client = db as PoolClient;
      await client.query('SAVEPOINT roster_row');
      try {
        let userId = account?.user_id;
        const isNew = !userId;
        if (!userId) {
          const { rows: inserted } = await client.query<{ user_id: number }>(
            `INSERT INTO app_user (email, national_id, first_names, last_names) VALUES ($1, $2, $3, $4) RETURNING user_id`,
            [row.email, row.nationalId, row.firstNames, row.lastNames],
          );
          userId = inserted[0].user_id;
        }
        // docs/06: invited for a preloaded account, active for one already verified. A pending institution
        // request stays pending (only an admin approves it), so that enrollment is invited too.
        const pendingRequest =
          account !== null && (await membershipStatus(client, userId, actor.institutionId, 'student')) === 'pending';
        const verified = (account?.verified ?? false) && !pendingRequest;
        if (verified) {
          await upsertMembership(client, userId, actor.institutionId, 'student', 'active');
        } else {
          await client.query(
            `INSERT INTO membership (user_id, institution_id, role, status) VALUES ($1, $2, 'student', 'invited')
             ON CONFLICT DO NOTHING`,
            [userId, actor.institutionId],
          );
        }
        const status = verified ? 'active' : 'invited';
        await client.query(
          `INSERT INTO enrollment (section_id, student_id, status) VALUES ($1, $2, $3)
           ON CONFLICT (section_id, student_id) DO UPDATE
             SET status = EXCLUDED.status, enrolled_at = LOCALTIMESTAMP, reviewed_by = $4, ended_at = NULL`,
          [section.section_id, userId, status, actor.userId],
        );
        await client.query('RELEASE SAVEPOINT roster_row');
        if (isNew) created += 1;
        if (verified) activated += 1;
        else invited += 1;
        out.push(classified);
      } catch (err) {
        await client.query('ROLLBACK TO SAVEPOINT roster_row');
        if (isCapacityTrigger(err)) {
          out.push({ ...row, status: 'error', error: 'La sección ya no tiene cupo.' });
          continue;
        }
        if (isUniqueViolation(err)) {
          out.push({ ...row, status: 'error', error: 'La cédula o el correo ya están registrados con otros datos.' });
          continue;
        }
        throw err;
      }
    }
    const errorCount = out.filter((r) => r.status === 'error').length;
    return {
      rows: out,
      validCount: out.length - errorCount,
      errorCount,
      created,
      invited,
      activated,
      imported: invited + activated,
    };
  }

  return {
    /** Screen 24 (RF-24, RF-08): the caller's sections with unit mastery and endorsements waiting. */
    async sections(actor: Actor) {
      const { rows } = await pool.query<HeaderRow & { pending_endorsements: number }>(
        `${HEADER_SQL}
          WHERE s.teacher_id = $1 AND t.institution_id = $2 AND NOT s.is_archived
          ORDER BY subj.name, s.name, s.section_id`,
        [actor.userId, actor.institutionId],
      );
      const { rows: endorsements } = await pool.query<{ section_id: number; n: number }>(
        `${VISIBLE_DECKS} SELECT section_id, COUNT(*)::int AS n FROM deck_endorsement
          WHERE status = 'pending' AND section_id = ANY($2::int[]) AND deck_id IN (SELECT deck_id FROM visible_deck)
          GROUP BY section_id`,
        [actor.userId, rows.map((r) => r.section_id)],
      );
      return Promise.all(
        rows.map(async (r) => {
          const { joinCode: _code, inviteLink: _link, ...rest } = toHeader(r);
          return {
            ...rest,
            pendingEndorsementCount: endorsements.find((e) => e.section_id === r.section_id)?.n ?? 0,
            units: await sectionUnits(pool, r.section_id, r.subject_id),
          };
        }),
      );
    },

    /** Screen 25 (CU-23 steps 1-2): header and roster, students who need attention first. */
    async section(actor: Actor, sectionId: number) {
      const s = await teacherSection(pool, actor.institutionId, actor.userId, sectionId);
      const { rows: people } = await pool.query<{
        student_id: number;
        name: string;
        last_review_at: string | null;
        days_since_review: number | null;
        below_minimum: boolean;
        plan_incomplete: boolean;
        assessment_missing: boolean;
      }>(
        `SELECT e.student_id, concat_ws(' ', u.first_names, u.last_names) AS name,
                to_char(lr.last, 'YYYY-MM-DD"T"HH24:MI:SS') AS last_review_at,
                (${LOCAL_TODAY} - ${localDateOf('lr.last')}) AS days_since_review,
                EXISTS (
                  SELECT 1 FROM attempt a JOIN assessment x ON x.assessment_id = a.assessment_id
                   WHERE x.section_id = e.section_id AND a.student_id = e.student_id AND a.mastery_pct IS NOT NULL
                     AND a.attempt_number = (SELECT MAX(a2.attempt_number) FROM attempt a2
                                              WHERE a2.assessment_id = a.assessment_id AND a2.student_id = a.student_id)
                     AND a.mastery_pct < x.min_mastery * 100) AS below_minimum,
                EXISTS (
                  SELECT 1 FROM reinforcement_plan p JOIN attempt a ON a.attempt_id = p.attempt_id
                    JOIN assessment x ON x.assessment_id = a.assessment_id
                   WHERE x.section_id = e.section_id AND a.student_id = e.student_id AND NOT p.is_completed) AS plan_incomplete,
                EXISTS (
                  SELECT 1 FROM assessment x
                   WHERE x.section_id = e.section_id AND x.type = 'teacher' AND x.status IN ('published', 'closed')
                     AND (x.opens_at IS NULL OR x.opens_at <= LOCALTIMESTAMP)
                     AND NOT EXISTS (SELECT 1 FROM attempt a WHERE a.assessment_id = x.assessment_id
                                                              AND a.student_id = e.student_id)) AS assessment_missing
           FROM enrollment e
           JOIN app_user u ON u.user_id = e.student_id
           LEFT JOIN LATERAL (SELECT MAX(occurred_at) AS last FROM review_log r WHERE r.student_id = e.student_id) lr ON TRUE
          WHERE e.section_id = $1 AND e.status = 'active'`,
        [sectionId],
      );
      const mastery = await masteryRows(
        pool,
        sectionId,
        people.map((p) => p.student_id),
      );
      const students = people.map((p) => {
        const flags: Record<AttentionReason, boolean> = {
          below_minimum: p.below_minimum,
          inactive: p.days_since_review === null || p.days_since_review >= INACTIVE_DAYS,
          plan_incomplete: p.plan_incomplete,
          assessment_missing: p.assessment_missing,
        };
        return {
          studentId: p.student_id,
          name: p.name,
          mastery: studentMastery(mastery.filter((m) => m.student_id === p.student_id)),
          lastReviewAt: p.last_review_at,
          daysSinceReview: p.days_since_review,
          attention: ATTENTION_ORDER.filter((r) => flags[r]),
        };
      });
      students.sort((a, b) => Number(b.attention.length > 0) - Number(a.attention.length > 0) || byName(a, b));
      return { section: toHeader(s), students };
    },

    /** Screen 26 (RF-63, RF-65): join mode, capacity and code expiry; audited. */
    async updateJoinSettings(actor: Actor, sectionId: number, patch: JoinSettingsPatch) {
      return withTransaction(pool, async (client) => {
        const s = await teacherSection(client, actor.institutionId, actor.userId, sectionId, true);
        const next = {
          joinMode: patch.joinMode ?? s.join_mode,
          capacity: patch.capacity === undefined ? s.capacity : patch.capacity,
          codeExpiresOn: patch.codeExpiresOn === undefined ? s.code_expires_on : patch.codeExpiresOn,
        };
        if (next.capacity !== null && next.capacity < s.active_count) {
          throw validation({ capacity: `El cupo no puede ser menor que los ${s.active_count} estudiantes inscritos.` });
        }
        await client.query(
          `UPDATE section SET join_mode = $2, capacity = $3,
                  code_expires_at = CASE WHEN $4::date IS NULL THEN NULL ELSE $4::date + TIME '23:59:59' END
            WHERE section_id = $1`,
          [sectionId, next.joinMode, next.capacity, next.codeExpiresOn],
        );
        await audit(client, {
          userId: actor.userId,
          institutionId: actor.institutionId,
          action: 'section_join_updated',
          tableName: 'section',
          recordId: sectionId,
          oldValue: { joinMode: s.join_mode, capacity: s.capacity, codeExpiresOn: s.code_expires_on },
          newValue: next,
        });
        return toHeader(await teacherSection(client, actor.institutionId, actor.userId, sectionId));
      });
    },

    /** RF-45: a new code; the old code, link and QR stop working. Audited. */
    async regenerateCode(actor: Actor, sectionId: number) {
      return withTransaction(pool, async (client) => {
        const s = await teacherSection(client, actor.institutionId, actor.userId, sectionId, true);
        for (let tries = 0; ; tries += 1) {
          const code = generateSectionCode();
          if (code === s.join_code) continue;
          await client.query('SAVEPOINT new_code');
          try {
            await client.query('UPDATE section SET join_code = $2 WHERE section_id = $1', [sectionId, code]);
            await client.query('RELEASE SAVEPOINT new_code');
            await audit(client, {
              userId: actor.userId,
              institutionId: actor.institutionId,
              action: 'section_code_regenerated',
              tableName: 'section',
              recordId: sectionId,
              oldValue: { joinCode: s.join_code },
              newValue: { joinCode: code },
            });
            return toHeader(await teacherSection(client, actor.institutionId, actor.userId, sectionId));
          } catch (err) {
            await client.query('ROLLBACK TO SAVEPOINT new_code');
            if (!isUniqueViolation(err) || tries >= 9) throw err;
          }
        }
      });
    },

    /**
     * Screen 27 (RF-64): pending requests. `onRoster` marks a requester whose cédula is on this
     * section's roster under another account (docs/04_pantallas.md row 27).
     */
    async requests(actor: Actor, sectionId: number) {
      const s = await teacherSection(pool, actor.institutionId, actor.userId, sectionId);
      const { rows } = await pool.query<{
        student_id: number;
        name: string;
        national_id: string | null;
        email: string;
        requested_at: string;
        on_roster: boolean;
      }>(
        `SELECT e.student_id, concat_ws(' ', u.first_names, u.last_names) AS name, u.national_id, u.email,
                to_char(e.enrolled_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS requested_at,
                EXISTS (SELECT 1 FROM enrollment ie JOIN app_user iu ON iu.user_id = ie.student_id
                         WHERE ie.section_id = e.section_id AND ie.status = 'invited' AND ie.student_id <> e.student_id
                           AND iu.national_id = u.national_id) AS on_roster
           FROM enrollment e JOIN app_user u ON u.user_id = e.student_id
          WHERE e.section_id = $1 AND e.status = 'pending'
          ORDER BY on_roster DESC, e.enrolled_at, e.student_id`,
        [sectionId],
      );
      const requests = rows.map((r) => ({
        studentId: r.student_id,
        name: r.name,
        nationalId: r.national_id,
        email: r.email,
        requestedAt: r.requested_at,
        onRoster: r.on_roster,
      }));
      const onRoster = requests.filter((r) => r.onRoster).length;
      return {
        section: toHeader(s),
        summary: { pending: requests.length, onRoster, notOnRoster: requests.length - onRoster, active: s.active_count },
        requests,
      };
    },

    /**
     * Screen 27 (RF-64, RF-66, CU-37 step 8): approves or rejects pending requests, one or in bulk, all or none.
     * Each person gets a membership_update notice and each decision an audit row. enrolled_at was the date of the
     * request; approving makes it the date the person got in, and the audit row keeps the other one.
     */
    async decide(actor: Actor, sectionId: number, decision: 'approve' | 'reject', studentIds: number[]) {
      const ids = [...new Set(studentIds)];
      try {
        return await withTransaction(pool, async (client) => {
          const s = await teacherSection(client, actor.institutionId, actor.userId, sectionId, true);
          const { rows } = await client.query<{ student_id: number; requested_at: string }>(
            `SELECT student_id, to_char(enrolled_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS requested_at
               FROM enrollment WHERE section_id = $1 AND student_id = ANY($2::int[]) AND status = 'pending'
             FOR UPDATE`,
            [sectionId, ids],
          );
          if (rows.length !== ids.length) throw notPending();
          const status = decision === 'approve' ? 'active' : 'rejected';
          const place = `${s.subject_name} · ${s.section_name}`;
          for (const studentId of ids) {
            await client.query(
              `UPDATE enrollment SET status = $3, reviewed_by = $4,
                      enrolled_at = CASE WHEN $5::boolean THEN LOCALTIMESTAMP ELSE enrolled_at END
                WHERE section_id = $1 AND student_id = $2`,
              [sectionId, studentId, status, actor.userId, decision === 'approve'],
            );
            if (decision === 'approve') {
              await upsertMembership(client, studentId, actor.institutionId, 'student', 'active');
              await notify(client, studentId, 'Solicitud aprobada', `Ya estás en ${place}.`, `inicio/institucion/${actor.institutionId}`);
            } else {
              await notify(client, studentId, 'Solicitud rechazada', `Tu solicitud para ${place} no fue aprobada.`, null);
            }
            await audit(client, {
              userId: actor.userId,
              institutionId: actor.institutionId,
              action: decision === 'approve' ? 'enrollment_approved' : 'enrollment_rejected',
              tableName: 'enrollment',
              recordId: `${sectionId}-${studentId}`,
              oldValue: { status: 'pending', requestedAt: rows.find((r) => r.student_id === studentId)!.requested_at },
              newValue: { status },
            });
          }
          return { decided: ids.length };
        });
      } catch (err) {
        if (isCapacityTrigger(err)) throw sectionFull();
        throw err;
      }
    },

    /**
     * Screen 28 (RF-38, CU-23 step 4). Only an active student of the section (RNF-12). `locked` is what their own phone locks,
     * which `mastery` cannot tell: that one only counts the decks of the section. It is left out with `isReadOnly`: nothing of
     * a suspended institution is studied.
     */
    async student(actor: Actor, sectionId: number, studentId: number, isReadOnly = false) {
      const s = await teacherSection(pool, actor.institutionId, actor.userId, sectionId);
      await assertActiveStudent(pool, sectionId, studentId);
      const [person] = (
        await pool.query<{ name: string; national_id: string | null; time_factor: string }>(
          `SELECT concat_ws(' ', first_names, last_names) AS name, national_id, time_factor FROM app_user WHERE user_id = $1`,
          [studentId],
        )
      ).rows;
      const [unitRows, mastery, unlocks, locked, last, activity, attempts, hardest, streak, plan] = await Promise.all([
        units(pool, s.subject_id),
        masteryRows(pool, sectionId, [studentId]),
        pool.query<{ unit_id: number }>(
          `SELECT uu.unit_id FROM unit_unlock uu JOIN unit u ON u.unit_id = uu.unit_id
            WHERE uu.student_id = $1 AND u.subject_id = $2`,
          [studentId, s.subject_id],
        ),
        isReadOnly ? null : lockedUnitIds(pool, studentId, s.subject_id),
        pool.query<{ last_review_at: string | null; days_since_review: number | null }>(
          `SELECT to_char(MAX(occurred_at), 'YYYY-MM-DD"T"HH24:MI:SS') AS last_review_at,
                  ${LOCAL_TODAY} - ${localDateOf('MAX(occurred_at)')} AS days_since_review
             FROM review_log WHERE student_id = $1`,
          [studentId],
        ),
        pool.query<{ day: string; reviews: number }>(
          `SELECT to_char(d.day, 'YYYY-MM-DD') AS day,
                  (SELECT COUNT(*)::int FROM review_log r WHERE r.student_id = $1 AND ${localDateOf('r.occurred_at')} = d.day) AS reviews
             FROM generate_series(${LOCAL_TODAY} - ($2::int - 1), ${LOCAL_TODAY}, INTERVAL '1 day') AS d(day)
            ORDER BY d.day`,
          [studentId, ACTIVITY_DAYS],
        ),
        pool.query<{ assessment_id: number; title: string; attempt_number: number; mastery_pct: string | null; grade: string | null }>(
          `SELECT x.assessment_id, x.title, a.attempt_number, a.mastery_pct, a.grade
             FROM attempt a JOIN assessment x ON x.assessment_id = a.assessment_id
            WHERE x.section_id = $1 AND a.student_id = $2 AND a.finished_at IS NOT NULL
            ORDER BY a.finished_at DESC, a.attempt_number DESC`,
          [sectionId, studentId],
        ),
        pool.query<{ card_id: number; front: string; lapses: number }>(
          `WITH decks AS (
             SELECT deck_id FROM deck_assignment WHERE section_id = $1
             UNION SELECT deck_id FROM deck_endorsement WHERE section_id = $1 AND status = 'approved')
           SELECT c.card_id, c.front, cs.lapses
             FROM card_state cs JOIN card c ON c.card_id = cs.card_id JOIN decks USING (deck_id)
            WHERE cs.student_id = $2 AND cs.lapses > 0 AND c.is_active
            ORDER BY cs.lapses DESC, c.card_id LIMIT $3`,
          [sectionId, studentId, HARDEST_CARDS],
        ),
        pool.query<Streak>(`SELECT ${STREAK_FIELDS} FROM streak WHERE student_id = $1`, [studentId]),
        pool.query<{ days: number; day: number; is_completed: boolean }>(
          `SELECT p.days, LEAST(p.days, GREATEST(1, ${LOCAL_TODAY} - ${localDateOf('p.created_at')} + 1))::int AS day, p.is_completed
             FROM reinforcement_plan p JOIN attempt a ON a.attempt_id = p.attempt_id
             JOIN assessment x ON x.assessment_id = a.assessment_id
            WHERE x.section_id = $1 AND a.student_id = $2
            ORDER BY p.created_at DESC LIMIT 1`,
          [sectionId, studentId],
        ),
      ]);
      const unlocked = new Set(unlocks.rows.map((r) => r.unit_id));
      const num = (v: string | null) => (v === null ? null : Number(v));
      return {
        student: {
          studentId,
          name: person.name,
          nationalId: person.national_id,
          extendedTime: Number(person.time_factor) > 1,
        },
        overall: studentMastery(mastery),
        units: unitRows.map((u) => ({
          unitId: u.unit_id,
          number: u.number,
          name: u.name,
          mastery: studentMastery(mastery.filter((m) => m.unit_id === u.unit_id)),
          unlocked: unlocked.has(u.unit_id),
          ...(locked && { locked: locked.has(u.unit_id) }),
        })),
        lastReviewAt: last.rows[0]?.last_review_at ?? null,
        daysSinceReview: last.rows[0]?.days_since_review ?? null,
        activity: activity.rows,
        assessments: attempts.rows.map((a) => ({
          assessmentId: a.assessment_id,
          title: a.title,
          attemptNumber: a.attempt_number,
          masteryPct: num(a.mastery_pct),
          grade: num(a.grade),
        })),
        hardestCards: hardest.rows.map((c) => ({ cardId: c.card_id, front: c.front, lapses: c.lapses })),
        // The stored days are the ones of the last review: they do not go down by themselves when the streak is lost.
        streak: streak.rows[0] ? { currentDays: streakOn(streak.rows[0], today()), bestStreak: streak.rows[0].best } : null,
        plan: plan.rows[0] ? { day: plan.rows[0].day, days: plan.rows[0].days, completed: plan.rows[0].is_completed } : null,
      };
    },

    /**
     * RF-45: an active student out of the section. What they studied stays, and the log keeps the status they had, so
     * /sync/push still accepts what they studied offline. With the code they can only ask to join again (sections.service.ts).
     */
    async removeStudent(actor: Actor, sectionId: number, studentId: number): Promise<void> {
      await withTransaction(pool, async (client) => {
        const s = await teacherSection(client, actor.institutionId, actor.userId, sectionId, true);
        const { rows } = await client.query<{ name: string }>(
          `UPDATE enrollment e SET status = 'removed', ended_at = LOCALTIMESTAMP
             FROM app_user u
            WHERE e.section_id = $1 AND e.student_id = $2 AND e.status = 'active' AND u.user_id = e.student_id
           RETURNING concat_ws(' ', u.first_names, u.last_names) AS name`,
          [sectionId, studentId],
        );
        if (!rows[0]) throw studentNotFound();
        const place = `${s.subject_name} · ${s.section_name}`;
        await notify(client, studentId, 'Te retiraron de una sección', `Ya no estás en ${place}. Tu historial se conserva.`, null);
        await audit(client, {
          userId: actor.userId,
          institutionId: actor.institutionId,
          action: 'student_removed',
          tableName: 'enrollment',
          recordId: `${sectionId}-${studentId}`,
          oldValue: { status: 'active' },
          newValue: { status: 'removed', name: rows[0].name },
        });
      });
    },

    /** RF-46 (CU-23 step 5, 5a): unlocks a unit of the section's subject with a reason; audited. */
    async unlockUnit(actor: Actor, sectionId: number, studentId: number, unitId: number, reason: string) {
      return withTransaction(pool, async (client) => {
        const s = await teacherSection(client, actor.institutionId, actor.userId, sectionId);
        await assertActiveStudent(client, sectionId, studentId);
        const { rowCount } = await client.query('SELECT 1 FROM unit WHERE unit_id = $1 AND subject_id = $2', [
          unitId,
          s.subject_id,
        ]);
        if (!rowCount) throw new ApiError(404, 'UNIT_NOT_FOUND', 'Esa unidad no es de esta materia.');
        const { rows } = await client.query<{ granted_at: string }>(
          `INSERT INTO unit_unlock (student_id, unit_id, granted_by, reason) VALUES ($1, $2, $3, $4)
           ON CONFLICT (student_id, unit_id) DO UPDATE
             SET granted_by = EXCLUDED.granted_by, reason = EXCLUDED.reason, granted_at = LOCALTIMESTAMP
           RETURNING to_char(granted_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS granted_at`,
          [studentId, unitId, actor.userId, reason],
        );
        await audit(client, {
          userId: actor.userId,
          institutionId: actor.institutionId,
          action: 'unit_unlocked',
          tableName: 'unit_unlock',
          recordId: `${studentId}-${unitId}`,
          newValue: { reason },
        });
        return { unitId, grantedAt: rows[0].granted_at };
      });
    },

    /** Roster CSV: preview of the file; writes nothing. */
    async previewRoster(actor: Actor, sectionId: number, csv: string) {
      const s = await teacherSection(pool, actor.institutionId, actor.userId, sectionId);
      const { rows, validCount, errorCount } = await runRoster(pool, s, csv, actor, true);
      return { rows, validCount, errorCount };
    },

    /** Roster CSV (RF-48): imports the valid rows (students only) and records the load in audit_log. */
    async importRoster(actor: Actor, sectionId: number, csv: string) {
      return withTransaction(pool, async (client) => {
        const s = await teacherSection(client, actor.institutionId, actor.userId, sectionId, true);
        const result = await runRoster(client, s, csv, actor, false);
        const counts = {
          imported: result.imported,
          created: result.created,
          invited: result.invited,
          activated: result.activated,
          errorCount: result.errorCount,
        };
        await audit(client, {
          userId: actor.userId,
          institutionId: actor.institutionId,
          action: 'roster_imported',
          tableName: 'enrollment',
          recordId: sectionId,
          newValue: counts,
        });
        return { ...counts, rows: result.rows };
      });
    },
  };
}

export type TeacherService = ReturnType<typeof createTeacherService>;
