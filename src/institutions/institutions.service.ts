// Joining an institution with its 8-character code (screen 22, RF-59, RF-67) and registering one (screen 33, RF-57, CU-33).
import type { Pool, PoolClient } from 'pg';
import { audit } from '../audit/audit.js';
import type { InstitutionType } from '../auth/user.repository.js';
import { withTransaction } from '../db.js';
import { ApiError } from '../http/errors.js';
import {
  assertCodeUsable,
  displayName,
  generateInstitutionCode,
  institutionAdminIds,
  notifyJoinRequest,
} from './join-codes.js';
import { type JoinOutcome, membershipStatus, upsertMembership } from './memberships.js';
import { isCodeExpired } from '../sync/local-day.js';

export type JoinRole = 'student' | 'teacher';

type InstitutionRow = {
  institution_id: number;
  join_code: string;
  name: string;
  type: InstitutionType;
  join_mode: 'open' | 'approval' | 'roster';
  institution_status: 'active' | 'suspended';
  code_expired: boolean;
};

export type InstitutionPreview = { code: string; name: string; type: InstitutionType; outcome: JoinOutcome };
export type CreatedInstitution = { id: number; name: string; type: InstitutionType; joinCode: string };

const nameTaken = () =>
  new ApiError(
    409,
    'INSTITUTION_NAME_TAKEN',
    'Ya existe una institución con ese nombre. Confirma que se trata de otra.',
  );

async function findInstitution(db: Pool | PoolClient, code: string, lock = false) {
  const { rows } = await db.query<InstitutionRow>(
    `SELECT institution_id, join_code, name, type, join_mode, status AS institution_status,
            ${isCodeExpired('code_expires_at')} AS code_expired
     FROM institution WHERE join_code = $1${lock ? ' FOR UPDATE' : ''}`,
    [code],
  );
  return rows[0] ?? null;
}

/**
 * RF-63/RF-67: open + student -> active; an invited row with that role (roster) -> active; everything
 * else pending, so a teacher always waits for an admin unless the list already names them as teacher.
 * A pending or active row with that role is "already". Someone removed from the institution in any
 * role waits for an admin again, even in open mode (a removal is never undone by the person alone).
 */
function decide(inst: InstitutionRow, role: JoinRole, current: string | null, removed: boolean): JoinOutcome {
  if (current === 'pending' || current === 'active') return 'already';
  if (current === 'removed' || removed) return 'pending';
  if (current === 'invited') return 'active';
  return inst.join_mode === 'open' && role === 'student' ? 'active' : 'pending';
}

/** True when the person has a removed membership in any role of the institution. */
async function wasRemoved(db: Pool | PoolClient, institutionId: number, userId: number): Promise<boolean> {
  const { rowCount } = await db.query(
    `SELECT 1 FROM membership WHERE institution_id = $1 AND user_id = $2 AND status = 'removed'`,
    [institutionId, userId],
  );
  return (rowCount ?? 0) > 0;
}

const ROLE_NAMES: Record<JoinRole, string> = { student: 'estudiante', teacher: 'profesor' };
const MAX_CODE_TRIES = 5;

export function createInstitutionsService(pool: Pool) {
  return {
    async preview(userId: number, code: string, role: JoinRole): Promise<InstitutionPreview> {
      const inst = await findInstitution(pool, code);
      assertCodeUsable(inst);
      const current = await membershipStatus(pool, userId, inst.institution_id, role);
      const removed = await wasRemoved(pool, inst.institution_id, userId);
      return { code: inst.join_code, name: inst.name, type: inst.type, outcome: decide(inst, role, current, removed) };
    },

    async join(userId: number, code: string, role: JoinRole): Promise<JoinOutcome> {
      return withTransaction(pool, async (client) => {
        const inst = await findInstitution(client, code, true);
        assertCodeUsable(inst);
        const outcome = decide(
          inst,
          role,
          await membershipStatus(client, userId, inst.institution_id, role),
          await wasRemoved(client, inst.institution_id, userId),
        );
        if (outcome === 'already') return outcome;
        await upsertMembership(client, userId, inst.institution_id, role, outcome);
        if (outcome === 'pending') {
          const name = await displayName(client, userId);
          const admins = await institutionAdminIds(client, inst.institution_id);
          await notifyJoinRequest(
            client,
            userId,
            admins.map((id) => ({ userId: id, link: `usuarios/institucion/${inst.institution_id}` })),
            `${name} pidió unirse a ${inst.name} como ${ROLE_NAMES[role]}.`,
          );
        }
        return outcome;
      });
    },

    /**
     * CU-33: the institution with a new random code, and its first admin (the verified person registering it).
     * 4a: an active institution with the same name (ignoring case and spaces) needs confirmDuplicate.
     * A course does not have to be divided into areas: it starts with one (memora-app#140).
     */
    async create(
      userId: number,
      data: { name: string; type: InstitutionType; confirmDuplicate: boolean },
    ): Promise<CreatedInstitution> {
      return withTransaction(pool, async (client) => {
        if (!data.confirmDuplicate) {
          const { rowCount } = await client.query(
            `SELECT 1 FROM institution
             WHERE status = 'active'
               AND lower(regexp_replace(name, '\\s+', '', 'g')) = lower(regexp_replace($1, '\\s+', '', 'g'))`,
            [data.name],
          );
          if ((rowCount ?? 0) > 0) throw nameTaken();
        }
        const created = await insertWithFreshCode(client, userId, data.name, data.type);
        await client.query(
          `INSERT INTO membership (user_id, institution_id, role, status) VALUES ($1, $2, 'institution_admin', 'active')`,
          [userId, created.id],
        );
        if (data.type === 'course') await createCourseArea(client, userId, created.id);
        return created;
      });
    },
  };
}

const COURSE_AREA = 'General';

async function createCourseArea(client: PoolClient, userId: number, institutionId: number) {
  const { rows } = await client.query<{ area_id: number }>(
    `INSERT INTO area (institution_id, name) VALUES ($1, $2) RETURNING area_id`,
    [institutionId, COURSE_AREA],
  );
  await audit(client, {
    userId,
    institutionId,
    action: 'area_created',
    tableName: 'area',
    recordId: rows[0].area_id,
    newValue: { name: COURSE_AREA },
  });
}

/** Retries with another code when the random one is already taken (UNIQUE join_code). */
async function insertWithFreshCode(
  client: PoolClient,
  userId: number,
  name: string,
  type: InstitutionType,
): Promise<CreatedInstitution> {
  for (let attempt = 1; ; attempt += 1) {
    const code = generateInstitutionCode();
    await client.query('SAVEPOINT institution_code');
    try {
      const { rows } = await client.query<{ institution_id: number }>(
        `INSERT INTO institution (name, type, join_code, created_by) VALUES ($1, $2, $3, $4) RETURNING institution_id`,
        [name, type, code, userId],
      );
      await client.query('RELEASE SAVEPOINT institution_code');
      return { id: rows[0].institution_id, name, type, joinCode: code };
    } catch (err) {
      await client.query('ROLLBACK TO SAVEPOINT institution_code');
      const e = err as { code?: string; constraint?: string };
      const collision = e.code === '23505' && (e.constraint ?? '').includes('join_code');
      if (!collision || attempt >= MAX_CODE_TRIES) throw err;
    }
  }
}

export type InstitutionsService = ReturnType<typeof createInstitutionsService>;
