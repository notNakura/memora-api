// Áreas y administradores (screen 34, CU-34, RF-58, RF-61, RF-63): areas, admins and the institution code.
import type { Pool, PoolClient } from 'pg';
import { audit } from '../audit/audit.js';
import { withTransaction } from '../db.js';
import { ApiError } from '../http/errors.js';
import { generateInstitutionCode } from '../institutions/join-codes.js';
import type { InstitutionScope } from '../scoping/index.js';
import { isCodeExpired } from '../sync/local-day.js';
import { areaNotFound, guardLastAdmin, memberNotFound, notifyMember, PERSON_NAME } from './shared.js';

export type JoinMode = 'open' | 'approval' | 'roster';

export type JoinSettings = {
  code: string;
  joinMode: JoinMode;
  /** Last day the code works (YYYY-MM-DD), or null when it never expires. */
  codeExpiresOn: string | null;
  codeExpired: boolean;
  pendingCount: number;
};

export type AdminEntry = {
  membershipId: number;
  userId: number;
  name: string;
  areaId: number | null;
  areaName: string | null;
};

export type AreaEntry = { areaId: number; name: string; subjectCount: number; admins: { membershipId: number; userId: number; name: string }[] };

/** What the institution already has, for its first steps (memora-app#140). Closed terms and archived sections count: they were done. */
export type SetupProgress = {
  type: InstitutionScope['type'];
  terms: number;
  subjects: number;
  sections: number;
  /** Active in the institution, with or without a section. */
  teachers: number;
  sectionsWithTeacher: number;
  /** Ever in a section, also on its list or waiting for approval. */
  enrollments: number;
};

type Actor = { userId: number; scope: InstitutionScope };

const areaNameTaken = () =>
  new ApiError(409, 'AREA_NAME_TAKEN', 'Ya existe un área con ese nombre en la institución.', {
    name: 'Ya existe un área con ese nombre.',
  });
const areaHasSubjects = () =>
  new ApiError(409, 'AREA_HAS_SUBJECTS', 'Esta área tiene materias. Muévelas o elimínalas antes de borrar el área.');
const alreadyAdmin = () => new ApiError(409, 'ALREADY_ADMIN', 'Esta persona ya tiene ese rol de administrador.');
const adminNotFound = () => new ApiError(404, 'ADMIN_NOT_FOUND', 'No encontramos ese rol de administrador.');

const isUniqueViolation = (err: unknown) => (err as { code?: string })?.code === '23505';

async function joinSettings(db: Pool | PoolClient, institutionId: number): Promise<JoinSettings> {
  const { rows } = await db.query<{
    join_code: string;
    join_mode: JoinMode;
    expires_on: string | null;
    code_expired: boolean;
    pending: number;
  }>(
    `SELECT i.join_code, i.join_mode,
            to_char(i.code_expires_at - interval '1 day', 'YYYY-MM-DD') AS expires_on,
            ${isCodeExpired('i.code_expires_at')} AS code_expired,
            (SELECT count(*)::int FROM membership m WHERE m.institution_id = i.institution_id AND m.status = 'pending') AS pending
       FROM institution i WHERE i.institution_id = $1`,
    [institutionId],
  );
  const r = rows[0];
  return {
    code: r.join_code,
    joinMode: r.join_mode,
    codeExpiresOn: r.expires_on,
    codeExpired: r.code_expired,
    pendingCount: r.pending,
  };
}

async function setupProgress(pool: Pool, institutionId: number): Promise<SetupProgress> {
  const { rows } = await pool.query<SetupProgress>(
    `WITH sections AS (
       SELECT s.section_id, s.teacher_id FROM section s
         JOIN subject su ON su.subject_id = s.subject_id JOIN area a ON a.area_id = su.area_id
        WHERE a.institution_id = $1)
     SELECT i.type,
            (SELECT count(*)::int FROM academic_term t WHERE t.institution_id = $1) AS terms,
            (SELECT count(*)::int FROM subject su JOIN area a ON a.area_id = su.area_id WHERE a.institution_id = $1) AS subjects,
            (SELECT count(*)::int FROM sections) AS sections,
            (SELECT count(*)::int FROM membership m
              WHERE m.institution_id = $1 AND m.role = 'teacher' AND m.status = 'active') AS teachers,
            (SELECT count(teacher_id)::int FROM sections) AS "sectionsWithTeacher",
            (SELECT count(*)::int FROM enrollment e JOIN sections s ON s.section_id = e.section_id) AS enrollments
       FROM institution i WHERE i.institution_id = $1`,
    [institutionId],
  );
  return rows[0];
}

async function findArea(db: Pool | PoolClient, institutionId: number, areaId: number, lock = false) {
  const { rows } = await db.query<{ area_id: number; name: string }>(
    `SELECT area_id, name FROM area WHERE area_id = $1 AND institution_id = $2${lock ? ' FOR UPDATE' : ''}`,
    [areaId, institutionId],
  );
  if (!rows[0]) throw areaNotFound();
  return rows[0];
}

/** «Ingeniería» and «INGENIERÍA» are the same area for whoever chooses it. Two at once wait for each other. */
async function checkAreaName(client: PoolClient, institutionId: number, name: string, exceptId: number | null = null) {
  await client.query(`SELECT 1 FROM institution WHERE institution_id = $1 FOR NO KEY UPDATE`, [institutionId]);
  const { rowCount } = await client.query(
    `SELECT 1 FROM area WHERE institution_id = $1 AND lower(name) = lower($2) AND area_id IS DISTINCT FROM $3 LIMIT 1`,
    [institutionId, name, exceptId],
  );
  if (rowCount) throw areaNameTaken();
}

export function createAreasService(pool: Pool) {
  return {
    /** Screen 34: the code with its join mode, the areas with their admins, the admins of the institution and how far its setup is. */
    async overview(institutionId: number) {
      const [join, setup] = await Promise.all([joinSettings(pool, institutionId), setupProgress(pool, institutionId)]);
      const { rows: areaRows } = await pool.query<{ area_id: number; name: string; subjects: number }>(
        `SELECT a.area_id, a.name, (SELECT count(*)::int FROM subject s WHERE s.area_id = a.area_id) AS subjects
           FROM area a WHERE a.institution_id = $1 ORDER BY a.name, a.area_id`,
        [institutionId],
      );
      const { rows: adminRows } = await pool.query<{
        membership_id: number;
        user_id: number;
        name: string;
        area_id: number | null;
        area_name: string | null;
      }>(
        `SELECT m.membership_id, m.user_id, ${PERSON_NAME} AS name, m.area_id, a.name AS area_name
           FROM membership m
           JOIN app_user u ON u.user_id = m.user_id
           LEFT JOIN area a ON a.area_id = m.area_id
          WHERE m.institution_id = $1 AND m.status = 'active' AND m.role IN ('institution_admin', 'area_admin')
          ORDER BY (m.role = 'area_admin'), name, m.membership_id`,
        [institutionId],
      );
      const admins: AdminEntry[] = adminRows.map((r) => ({
        membershipId: r.membership_id,
        userId: r.user_id,
        name: r.name,
        areaId: r.area_id,
        areaName: r.area_name,
      }));
      const areas: AreaEntry[] = areaRows.map((a) => ({
        areaId: a.area_id,
        name: a.name,
        subjectCount: a.subjects,
        admins: admins
          .filter((ad) => ad.areaId === a.area_id)
          .map(({ membershipId, userId, name }) => ({ membershipId, userId, name })),
      }));
      return { join, areas, admins, setup };
    },

    /** Step 5 of CU-34: the active members who can be named admins. */
    async candidates(institutionId: number) {
      const { rows } = await pool.query<{ user_id: number; name: string; email: string }>(
        `SELECT DISTINCT u.user_id, ${PERSON_NAME} AS name, u.email
           FROM membership m JOIN app_user u ON u.user_id = m.user_id
          WHERE m.institution_id = $1 AND m.status = 'active'
          ORDER BY name, u.user_id`,
        [institutionId],
      );
      return rows.map((r) => ({ userId: r.user_id, name: r.name, email: r.email }));
    },

    async createArea({ userId, scope }: Actor, name: string) {
      return withTransaction(pool, async (client) => {
        await checkAreaName(client, scope.institutionId, name);
        try {
          const { rows } = await client.query<{ area_id: number }>(
            `INSERT INTO area (institution_id, name) VALUES ($1, $2) RETURNING area_id`,
            [scope.institutionId, name],
          );
          const area = { areaId: rows[0].area_id, name };
          await audit(client, {
            userId,
            institutionId: scope.institutionId,
            action: 'area_created',
            tableName: 'area',
            recordId: area.areaId,
            newValue: { name },
          });
          return area;
        } catch (err) {
          if (isUniqueViolation(err)) throw areaNameTaken();
          throw err;
        }
      });
    },

    async renameArea({ userId, scope }: Actor, areaId: number, name: string) {
      return withTransaction(pool, async (client) => {
        const current = await findArea(client, scope.institutionId, areaId, true);
        await checkAreaName(client, scope.institutionId, name, areaId);
        try {
          await client.query(`UPDATE area SET name = $2 WHERE area_id = $1`, [areaId, name]);
        } catch (err) {
          if (isUniqueViolation(err)) throw areaNameTaken();
          throw err;
        }
        await audit(client, {
          userId,
          institutionId: scope.institutionId,
          action: 'area_renamed',
          tableName: 'area',
          recordId: areaId,
          oldValue: { name: current.name },
          newValue: { name },
        });
        return { areaId, name };
      });
    },

    /** An area with subjects is kept (subject.area_id has no cascade); its area admins go with it. */
    async deleteArea({ userId, scope }: Actor, areaId: number) {
      await withTransaction(pool, async (client) => {
        const current = await findArea(client, scope.institutionId, areaId, true);
        const { rowCount } = await client.query(`SELECT 1 FROM subject WHERE area_id = $1 LIMIT 1`, [areaId]);
        if ((rowCount ?? 0) > 0) throw areaHasSubjects();
        await client.query(`DELETE FROM area WHERE area_id = $1`, [areaId]);
        await audit(client, {
          userId,
          institutionId: scope.institutionId,
          action: 'area_deleted',
          tableName: 'area',
          recordId: areaId,
          oldValue: { name: current.name },
        });
      });
    },

    /**
     * CU-34 steps 6-7 and 6a: makes an active member admin of one area or of the whole institution,
     * notifies the person and writes the audit row.
     */
    async assignAdmin({ userId, scope }: Actor, input: { userId: number; areaId: number | null }) {
      return withTransaction(pool, async (client) => {
        const { rows: member } = await client.query<{ name: string }>(
          `SELECT ${PERSON_NAME} AS name FROM membership m JOIN app_user u ON u.user_id = m.user_id
            WHERE m.user_id = $1 AND m.institution_id = $2 AND m.status = 'active' LIMIT 1`,
          [input.userId, scope.institutionId],
        );
        if (!member[0]) throw memberNotFound();
        const area = input.areaId === null ? null : await findArea(client, scope.institutionId, input.areaId);
        const role = area ? 'area_admin' : 'institution_admin';
        const { rows: existing } = await client.query<{ membership_id: number; status: string }>(
          `SELECT membership_id, status FROM membership
            WHERE user_id = $1 AND institution_id = $2 AND role = $3 AND area_id IS NOT DISTINCT FROM $4
            FOR UPDATE`,
          [input.userId, scope.institutionId, role, area?.area_id ?? null],
        );
        let membershipId: number;
        if (existing[0]?.status === 'active') throw alreadyAdmin();
        if (existing[0]) {
          membershipId = existing[0].membership_id;
          await client.query(`UPDATE membership SET status = 'active', approved_by = $2 WHERE membership_id = $1`, [
            membershipId,
            userId,
          ]);
        } else {
          const { rows } = await client.query<{ membership_id: number }>(
            `INSERT INTO membership (user_id, institution_id, area_id, role, status, approved_by)
             VALUES ($1, $2, $3, $4, 'active', $5) RETURNING membership_id`,
            [input.userId, scope.institutionId, area?.area_id ?? null, role, userId],
          );
          membershipId = rows[0].membership_id;
        }
        await notifyMember(
          client,
          input.userId,
          'Nuevo rol de administrador',
          area
            ? `Ahora administras el área ${area.name} en ${scope.name}.`
            : `Ahora administras toda la institución ${scope.name}.`,
          null,
        );
        await audit(client, {
          userId,
          institutionId: scope.institutionId,
          action: 'admin_assigned',
          tableName: 'membership',
          recordId: membershipId,
          newValue: { userId: input.userId, name: member[0].name, role, areaId: area?.area_id ?? null, areaName: area?.name ?? null },
        });
        const entry: AdminEntry = {
          membershipId,
          userId: input.userId,
          name: member[0].name,
          areaId: area?.area_id ?? null,
          areaName: area?.name ?? null,
        };
        return entry;
      });
    },

    /** RF-61: removes an admin role; the last active institution admin keeps it (409 LAST_ADMIN). */
    async removeAdmin({ userId, scope }: Actor, membershipId: number) {
      await withTransaction(pool, async (client) => {
        const { rows } = await client.query<{ user_id: number; role: string; area_id: number | null; name: string }>(
          `SELECT m.user_id, m.role, m.area_id, ${PERSON_NAME} AS name
             FROM membership m JOIN app_user u ON u.user_id = m.user_id
            WHERE m.membership_id = $1 AND m.institution_id = $2 AND m.status = 'active'
              AND m.role IN ('institution_admin', 'area_admin')
            FOR UPDATE OF m`,
          [membershipId, scope.institutionId],
        );
        if (!rows[0]) throw adminNotFound();
        await guardLastAdmin(() =>
          client.query(`UPDATE membership SET status = 'removed' WHERE membership_id = $1`, [membershipId]),
        );
        await audit(client, {
          userId,
          institutionId: scope.institutionId,
          action: 'admin_removed',
          tableName: 'membership',
          recordId: membershipId,
          oldValue: { userId: rows[0].user_id, role: rows[0].role, areaId: rows[0].area_id, status: 'active' },
          newValue: { status: 'removed', name: rows[0].name },
        });
      });
    },

    async joinSettings(institutionId: number) {
      return joinSettings(pool, institutionId);
    },

    /** RF-63: join mode and the last day the code works (null: never expires). */
    async updateJoin(
      { userId, scope }: Actor,
      patch: { joinMode?: JoinMode; codeExpiresOn?: string | null },
    ): Promise<JoinSettings> {
      return withTransaction(pool, async (client) => {
        const before = await joinSettings(client, scope.institutionId);
        if (patch.joinMode !== undefined) {
          await client.query(`UPDATE institution SET join_mode = $2 WHERE institution_id = $1`, [
            scope.institutionId,
            patch.joinMode,
          ]);
        }
        if (patch.codeExpiresOn !== undefined) {
          // The code works through that whole day.
          await client.query(
            `UPDATE institution SET code_expires_at = ($2::date + interval '1 day') WHERE institution_id = $1`,
            [scope.institutionId, patch.codeExpiresOn],
          );
        }
        const after = await joinSettings(client, scope.institutionId);
        await audit(client, {
          userId,
          institutionId: scope.institutionId,
          action: 'join_settings_changed',
          tableName: 'institution',
          recordId: scope.institutionId,
          oldValue: { joinMode: before.joinMode, codeExpiresOn: before.codeExpiresOn },
          newValue: { joinMode: after.joinMode, codeExpiresOn: after.codeExpiresOn },
        });
        return after;
      });
    },

    /** CU-37 5a: a new code; the old code, link and QR stop working. */
    async regenerateCode({ userId, scope }: Actor): Promise<JoinSettings> {
      return withTransaction(pool, async (client) => {
        const before = await joinSettings(client, scope.institutionId);
        for (let attempt = 1; ; attempt += 1) {
          await client.query('SAVEPOINT new_code');
          try {
            await client.query(`UPDATE institution SET join_code = $2 WHERE institution_id = $1`, [
              scope.institutionId,
              generateInstitutionCode(),
            ]);
            await client.query('RELEASE SAVEPOINT new_code');
            break;
          } catch (err) {
            await client.query('ROLLBACK TO SAVEPOINT new_code');
            if (!isUniqueViolation(err) || attempt >= 5) throw err;
          }
        }
        const after = await joinSettings(client, scope.institutionId);
        await audit(client, {
          userId,
          institutionId: scope.institutionId,
          action: 'join_code_regenerated',
          tableName: 'institution',
          recordId: scope.institutionId,
          oldValue: { code: before.code },
          newValue: { code: after.code },
        });
        return after;
      });
    },
  };
}

export type AreasService = ReturnType<typeof createAreasService>;
