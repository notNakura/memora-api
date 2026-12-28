// Joining a section with its code (screen 5, RF-04, RF-60, RF-63, RF-65, CU-35).
import type { Pool, PoolClient } from 'pg';
import { audit } from '../audit/audit.js';
import { withTransaction } from '../db.js';
import { ApiError } from '../http/errors.js';
import {
  assertCodeUsable,
  displayName,
  institutionAdminIds,
  notifyJoinRequest,
  sectionFull,
} from '../institutions/join-codes.js';
import { type JoinOutcome, upsertMembership } from '../institutions/memberships.js';
import { isCodeExpired } from '../sync/local-day.js';

type SectionRow = {
  section_id: number;
  join_code: string;
  join_mode: 'open' | 'approval' | 'roster';
  capacity: number | null;
  code_expired: boolean;
  institution_id: number;
  institution_name: string;
  institution_status: 'active' | 'suspended';
  area_name: string;
  subject_name: string;
  section_name: string;
  term_name: string;
  teacher_id: number | null;
  teacher_name: string | null;
  deck_count: number;
  assessment_count: number;
  active_count: number;
};

export type SectionPreview = {
  code: string;
  institutionName: string;
  areaName: string;
  subjectName: string;
  sectionName: string;
  termName: string;
  /** Only the teacher's display name: no other personal data of other people. */
  teacherName: string | null;
  deckCount: number;
  assessmentCount: number;
  outcome: JoinOutcome;
};

/** Archived sections are not found (they answer 404 like an unknown code). */
const SELECT_SECTION = `
  SELECT s.section_id, s.join_code, s.join_mode, s.capacity,
         ${isCodeExpired('s.code_expires_at')} AS code_expired,
         i.institution_id, i.name AS institution_name, i.status AS institution_status,
         a.name AS area_name, subj.name AS subject_name, s.name AS section_name, t.name AS term_name,
         s.teacher_id, NULLIF(concat_ws(' ', tu.first_names, tu.last_names), '') AS teacher_name,
         (SELECT COUNT(*)::int FROM deck_assignment da WHERE da.section_id = s.section_id) AS deck_count,
         (SELECT COUNT(*)::int FROM assessment x WHERE x.section_id = s.section_id AND x.status = 'published') AS assessment_count,
         (SELECT COUNT(*)::int FROM enrollment e WHERE e.section_id = s.section_id AND e.status = 'active') AS active_count
  FROM section s
  JOIN subject subj ON subj.subject_id = s.subject_id
  JOIN area a ON a.area_id = subj.area_id
  JOIN academic_term t ON t.term_id = s.term_id
  JOIN institution i ON i.institution_id = t.institution_id
  LEFT JOIN app_user tu ON tu.user_id = s.teacher_id
  WHERE s.join_code = $1 AND NOT s.is_archived`;

type EnrollmentStatus = 'invited' | 'pending' | 'active' | 'rejected' | 'left' | 'removed';

async function findSection(db: Pool | PoolClient, code: string, lock = false) {
  const { rows } = await db.query<SectionRow>(`${SELECT_SECTION}${lock ? ' FOR UPDATE OF s' : ''}`, [code]);
  return rows[0] ?? null;
}

async function enrollmentStatus(db: Pool | PoolClient, sectionId: number, userId: number) {
  const { rows } = await db.query<{ status: EnrollmentStatus }>(
    'SELECT status FROM enrollment WHERE section_id = $1 AND student_id = $2',
    [sectionId, userId],
  );
  return rows[0]?.status ?? null;
}

/** True when any membership of the person in that institution was removed by an admin. */
async function wasRemoved(db: Pool | PoolClient, institutionId: number, userId: number): Promise<boolean> {
  const { rowCount } = await db.query(
    `SELECT 1 FROM membership WHERE institution_id = $1 AND user_id = $2 AND status = 'removed'`,
    [institutionId, userId],
  );
  return (rowCount ?? 0) > 0;
}

/**
 * The teacher removed them and nobody let them in since. The status alone forgets it: asking to join again and then
 * withdrawing the request, or having it rejected, leaves the row as left or rejected.
 */
async function wasRemovedFromSection(db: Pool | PoolClient, sectionId: number, userId: number): Promise<boolean> {
  const { rowCount } = await db.query(
    `SELECT 1 FROM audit_log l
      WHERE l.table_name = 'enrollment' AND l.record_id = $1 AND l.new_value::jsonb ->> 'status' = 'removed'
        AND NOT EXISTS (SELECT 1 FROM audit_log x
              WHERE x.table_name = 'enrollment' AND x.record_id = $1 AND x.audit_id > l.audit_id
                AND (x.old_value::jsonb ->> 'status' IN ('active', 'invited') OR x.new_value::jsonb ->> 'status' = 'active'))`,
    [`${sectionId}-${userId}`],
  );
  return (rowCount ?? 0) > 0;
}

/**
 * RF-63: open -> active; approval -> pending; roster -> active only for an invited enrollment of this
 * user, otherwise pending. A pending or active enrollment is "already" (CU-35 6b). RF-65: a full section
 * accepts no more joins. Someone removed from the section or from its institution waits for approval,
 * whatever the mode (a removal is never undone by the person alone).
 */
function decide(
  section: SectionRow,
  current: EnrollmentStatus | null,
  removedFromInstitution: boolean,
  removedFromSection: boolean,
): JoinOutcome {
  if (current === 'pending' || current === 'active') return 'already';
  if (section.capacity !== null && section.active_count >= section.capacity) throw sectionFull();
  if (current === 'removed' || removedFromInstitution) return 'pending';
  if (current === 'invited') return 'active';
  if (removedFromSection) return 'pending';
  return section.join_mode === 'open' ? 'active' : 'pending';
}

const isCapacityTrigger = (err: unknown) => {
  const e = err as { code?: string; message?: string };
  return e.code === 'P0001' && /cupo/.test(e.message ?? '');
};

export function createSectionsService(pool: Pool) {
  return {
    async preview(userId: number, code: string): Promise<SectionPreview> {
      const section = await findSection(pool, code);
      assertCodeUsable(section);
      const s = section;
      const outcome = decide(
        s,
        await enrollmentStatus(pool, s.section_id, userId),
        await wasRemoved(pool, s.institution_id, userId),
        await wasRemovedFromSection(pool, s.section_id, userId),
      );
      return {
        code: s.join_code,
        institutionName: s.institution_name,
        areaName: s.area_name,
        subjectName: s.subject_name,
        sectionName: s.section_name,
        termName: s.term_name,
        teacherName: s.teacher_name,
        deckCount: s.deck_count,
        assessmentCount: s.assessment_count,
        outcome,
      };
    },

    /** Enrollment plus a student membership in the section's institution (RF-60); notices for pending joins. */
    async join(userId: number, code: string): Promise<JoinOutcome> {
      try {
        return await withTransaction(pool, async (client) => {
          // Locking the section serializes joins, so the capacity check sees every committed join.
          const section = await findSection(client, code, true);
          assertCodeUsable(section);
          const s = section;
          const outcome = decide(
            s,
            await enrollmentStatus(client, s.section_id, userId),
            await wasRemoved(client, s.institution_id, userId),
            await wasRemovedFromSection(client, s.section_id, userId),
          );
          if (outcome === 'already') return outcome;

          await client.query(
            `INSERT INTO enrollment (section_id, student_id, status) VALUES ($1, $2, $3)
             ON CONFLICT (section_id, student_id) DO UPDATE
               SET status = EXCLUDED.status, enrolled_at = LOCALTIMESTAMP, reviewed_by = NULL, ended_at = NULL`,
            [s.section_id, userId, outcome],
          );
          await upsertMembership(client, userId, s.institution_id, 'student', outcome);

          if (outcome === 'pending') {
            const name = await displayName(client, userId);
            const admins = await institutionAdminIds(client, s.institution_id);
            const recipients = [
              ...(s.teacher_id === null ? [] : [{ userId: s.teacher_id, link: `solicitudes/seccion/${s.section_id}` }]),
              ...admins.map((id) => ({ userId: id, link: `usuarios/institucion/${s.institution_id}` })),
            ];
            await notifyJoinRequest(
              client,
              userId,
              recipients,
              `${name} pidió unirse a ${s.subject_name} · ${s.section_name}.`,
            );
          }
          return outcome;
        });
      } catch (err) {
        if (isCapacityTrigger(err)) throw sectionFull();
        throw err;
      }
    },

    /**
     * RF-35: an invited, pending or active enrollment of the caller becomes 'left' with ended_at.
     * Throws 404 ENROLLMENT_NOT_FOUND otherwise (unknown section, someone else's, or already ended).
     * The log keeps the status it had: joining again overwrites the row, and /sync/push still has to accept what an
     * active student had studied (src/decks/visibility.ts).
     */
    async leave(userId: number, sectionId: number): Promise<void> {
      await withTransaction(pool, async (client) => {
        const { rows } = await client.query<{ status: EnrollmentStatus; institution_id: number }>(
          `SELECT e.status, t.institution_id
             FROM enrollment e
             JOIN section s ON s.section_id = e.section_id
             JOIN academic_term t ON t.term_id = s.term_id
            WHERE e.section_id = $1 AND e.student_id = $2 AND e.status IN ('invited', 'pending', 'active')
            FOR UPDATE OF e`,
          [sectionId, userId],
        );
        if (!rows[0]) throw new ApiError(404, 'ENROLLMENT_NOT_FOUND', 'No estás en esta sección.');
        await client.query(
          `UPDATE enrollment SET status = 'left', ended_at = LOCALTIMESTAMP WHERE section_id = $1 AND student_id = $2`,
          [sectionId, userId],
        );
        await audit(client, {
          userId,
          institutionId: rows[0].institution_id,
          action: 'enrollment_left',
          tableName: 'enrollment',
          recordId: `${sectionId}-${userId}`,
          oldValue: { status: rows[0].status },
          newValue: { status: 'left' },
        });
      });
    },
  };
}

export type SectionsService = ReturnType<typeof createSectionsService>;
