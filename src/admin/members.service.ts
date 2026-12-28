// Usuarios (screen 36, CU-02, CU-37, RF-02, RF-50, RF-64, RF-66, RF-67): members, join requests and roster emails.
import type { Pool } from 'pg';
import { audit } from '../audit/audit.js';
import type { PasswordResetService } from '../auth/password-reset.js';
import type { MembershipRole } from '../auth/user.repository.js';
import { withTransaction } from '../db.js';
import { ApiError } from '../http/errors.js';
import type { InstitutionScope } from '../scoping/index.js';
import { guardLastAdmin, memberNotFound, notifyMember, PERSON_NAME, ROLE_LABELS } from './shared.js';

type RowStatus = 'invited' | 'pending' | 'active' | 'rejected' | 'removed';

export type MemberEntry = {
  membershipId: number;
  userId: number;
  name: string;
  email: string;
  nationalId: string | null;
  role: MembershipRole;
  status: RowStatus;
  areaId: number | null;
  areaName: string | null;
  /** Preloaded from a roster and not claimed yet: its email can still be corrected (8a). */
  emailEditable: boolean;
};

export type JoinRequest = {
  membershipId: number;
  userId: number;
  name: string;
  email: string;
  role: MembershipRole;
  areaId: number | null;
  requestedAt: string;
  /** RF-64: the person also figures in the institution roster ("En la lista" / "No está en la lista"). */
  inRoster: boolean;
};

export type MemberFilters = { q?: string; role?: MembershipRole; status?: RowStatus };

type Actor = { userId: number; scope: InstitutionScope };

const notRemoved = () => new ApiError(409, 'NOT_REMOVED', 'Esta persona no está retirada de la institución.');
const notActive = () => new ApiError(409, 'NOT_ACTIVE', 'Esta persona no está activa en la institución.');
const roleTaken = () => new ApiError(409, 'ROLE_TAKEN', 'Esta persona ya tiene ese rol en la institución.');
const adminRoleHere = () =>
  new ApiError(409, 'ADMIN_ROLE', 'Los roles de administrador se cambian en Áreas y administradores.');
const requestNotFound = () =>
  new ApiError(404, 'REQUEST_NOT_FOUND', 'Alguna de esas solicitudes ya no está por confirmar.');
const emailLocked = () =>
  new ApiError(
    409,
    'EMAIL_LOCKED',
    'Solo se puede corregir el correo de una persona de la lista de inscritos que aún no activa su cuenta.',
  );
const emailTaken = () =>
  new ApiError(409, 'EMAIL_TAKEN', 'Ese correo ya pertenece a otra cuenta.', {
    email: 'Ese correo ya pertenece a otra cuenta.',
  });

const MEMBER_COLUMNS = `m.membership_id, m.user_id, ${PERSON_NAME} AS name, u.email, u.national_id, m.role, m.status,
       m.area_id, a.name AS area_name, (u.email_verified_at IS NULL) AS email_editable`;

type MemberRow = {
  membership_id: number;
  user_id: number;
  name: string;
  email: string;
  national_id: string | null;
  role: MembershipRole;
  status: RowStatus;
  area_id: number | null;
  area_name: string | null;
  email_editable: boolean;
};

const toMember = (r: MemberRow): MemberEntry => ({
  membershipId: r.membership_id,
  userId: r.user_id,
  name: r.name,
  email: r.email,
  nationalId: r.national_id,
  role: r.role,
  status: r.status,
  areaId: r.area_id,
  areaName: r.area_name,
  emailEditable: r.email_editable,
});

const MAX_MEMBERS = 200;

/** What was typed, when it is a cédula or part of one, only with its letter and digits: «V-12.333.444» -> «V12333444». */
const typedNationalId = (q: string) => /^[VE]?\d+$/i.exec(q.replace(/[\s.-]/g, ''))?.[0] ?? null;

export function createMembersService(pool: Pool, resets: PasswordResetService) {
  async function lockMembership(client: import('pg').PoolClient, institutionId: number, membershipId: number) {
    const { rows } = await client.query<MemberRow>(
      `SELECT ${MEMBER_COLUMNS}
         FROM membership m JOIN app_user u ON u.user_id = m.user_id LEFT JOIN area a ON a.area_id = m.area_id
        WHERE m.membership_id = $1 AND m.institution_id = $2
        FOR UPDATE OF m`,
      [membershipId, institutionId],
    );
    if (!rows[0]) throw memberNotFound();
    return rows[0];
  }

  return {
    /** Search by name, email or cédula, with role and status filters (at most 200 rows, by name). */
    async list(institutionId: number, filters: MemberFilters): Promise<MemberEntry[]> {
      const q = filters.q?.trim() ? `%${filters.q.trim().replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null;
      const { rows } = await pool.query<MemberRow>(
        `SELECT ${MEMBER_COLUMNS}
           FROM membership m JOIN app_user u ON u.user_id = m.user_id LEFT JOIN area a ON a.area_id = m.area_id
          WHERE m.institution_id = $1
            AND ($2::text IS NULL OR ${PERSON_NAME} ILIKE $2 OR u.email ILIKE $2 OR u.national_id ILIKE $2
                 OR replace(u.national_id, '-', '') ILIKE '%' || $5 || '%')
            AND ($3::text IS NULL OR m.role = $3)
            AND ($4::text IS NULL OR m.status = $4)
          ORDER BY name, m.membership_id
          LIMIT ${MAX_MEMBERS}`,
        [institutionId, q, filters.role ?? null, filters.status ?? null, typedNationalId(filters.q ?? '')],
      );
      return rows.map(toMember);
    },

    /**
     * RF-64: pending institution requests. An institution admin sees all of them; an area admin only
     * those that name one of its areas.
     */
    async requests(scope: InstitutionScope): Promise<JoinRequest[]> {
      const everything = scope.roles.includes('institution_admin');
      const { rows } = await pool.query<{
        membership_id: number;
        user_id: number;
        name: string;
        email: string;
        role: MembershipRole;
        area_id: number | null;
        requested_at: string;
        in_roster: boolean;
      }>(
        `SELECT m.membership_id, m.user_id, ${PERSON_NAME} AS name, u.email, m.role, m.area_id,
                to_char(m.created_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS requested_at,
                EXISTS (SELECT 1 FROM membership r
                         WHERE r.user_id = m.user_id AND r.institution_id = m.institution_id AND r.status = 'invited')
                  AS in_roster
           FROM membership m JOIN app_user u ON u.user_id = m.user_id
          WHERE m.institution_id = $1 AND m.status = 'pending'
            AND ($2::boolean OR m.area_id = ANY($3::int[]))
          ORDER BY m.created_at, m.membership_id`,
        [scope.institutionId, everything, scope.areaIds],
      );
      return rows.map((r) => ({
        membershipId: r.membership_id,
        userId: r.user_id,
        name: r.name,
        email: r.email,
        role: r.role,
        areaId: r.area_id,
        requestedAt: r.requested_at,
        inRoster: r.in_roster,
      }));
    },

    /**
     * RF-64, RF-66, CU-37 steps 7-8 and 7a: approves or rejects one or many pending requests in scope,
     * notifies each requester and writes one audit row per request. All or nothing.
     */
    async decide({ userId, scope }: Actor, membershipIds: number[], decision: 'approve' | 'reject') {
      const everything = scope.roles.includes('institution_admin');
      return withTransaction(pool, async (client) => {
        const { rows } = await client.query<{ membership_id: number; user_id: number; role: MembershipRole; name: string }>(
          `SELECT m.membership_id, m.user_id, m.role, ${PERSON_NAME} AS name
             FROM membership m JOIN app_user u ON u.user_id = m.user_id
            WHERE m.membership_id = ANY($1::int[]) AND m.institution_id = $2 AND m.status = 'pending'
              AND ($3::boolean OR m.area_id = ANY($4::int[]))
            ORDER BY m.membership_id
            FOR UPDATE OF m`,
          [membershipIds, scope.institutionId, everything, scope.areaIds],
        );
        if (rows.length !== new Set(membershipIds).size) throw requestNotFound();
        const status = decision === 'approve' ? 'active' : 'rejected';
        for (const row of rows) {
          await client.query(`UPDATE membership SET status = $2, approved_by = $3 WHERE membership_id = $1`, [
            row.membership_id,
            status,
            userId,
          ]);
          const verb = decision === 'approve' ? 'aprobada' : 'rechazada';
          await notifyMember(
            client,
            row.user_id,
            decision === 'approve' ? 'Solicitud aprobada' : 'Solicitud rechazada',
            `Tu solicitud para unirte a ${scope.name} como ${ROLE_LABELS[row.role]} fue ${verb}.`,
            null,
          );
          await audit(client, {
            userId,
            institutionId: scope.institutionId,
            action: decision === 'approve' ? 'membership_approved' : 'membership_rejected',
            tableName: 'membership',
            recordId: row.membership_id,
            oldValue: { status: 'pending' },
            newValue: { status, userId: row.user_id, name: row.name, role: row.role },
          });
        }
        return { updated: rows.length };
      });
    },

    /** RF-02: student <-> teacher. Admin roles are handled on screen 34. */
    async changeRole({ userId, scope }: Actor, membershipId: number, role: 'student' | 'teacher') {
      return withTransaction(pool, async (client) => {
        const current = await lockMembership(client, scope.institutionId, membershipId);
        if (current.role !== 'student' && current.role !== 'teacher') throw adminRoleHere();
        if (current.role === role) return toMember(current);
        const { rowCount } = await client.query(
          `SELECT 1 FROM membership WHERE user_id = $1 AND institution_id = $2 AND role = $3 AND area_id IS NULL`,
          [current.user_id, scope.institutionId, role],
        );
        if ((rowCount ?? 0) > 0) throw roleTaken();
        await client.query(`UPDATE membership SET role = $2 WHERE membership_id = $1`, [membershipId, role]);
        await audit(client, {
          userId,
          institutionId: scope.institutionId,
          action: 'role_changed',
          tableName: 'membership',
          recordId: membershipId,
          oldValue: { role: current.role },
          newValue: { role, name: current.name },
        });
        return toMember({ ...current, role });
      });
    },

    /** RF-02, RF-50: retires a membership (not the account). The last institution admin stays (409 LAST_ADMIN). */
    async remove({ userId, scope }: Actor, membershipId: number) {
      return withTransaction(pool, async (client) => {
        const current = await lockMembership(client, scope.institutionId, membershipId);
        if (current.status !== 'active' && current.status !== 'invited') throw notActive();
        await guardLastAdmin(() =>
          client.query(`UPDATE membership SET status = 'removed' WHERE membership_id = $1`, [membershipId]),
        );
        await audit(client, {
          userId,
          institutionId: scope.institutionId,
          action: 'membership_removed',
          tableName: 'membership',
          recordId: membershipId,
          oldValue: { status: current.status },
          newValue: { status: 'removed', name: current.name },
        });
        return toMember({ ...current, status: 'removed' });
      });
    },

    /** RF-02: "Reincorporar" a removed member. */
    async reinstate({ userId, scope }: Actor, membershipId: number) {
      return withTransaction(pool, async (client) => {
        const current = await lockMembership(client, scope.institutionId, membershipId);
        if (current.status !== 'removed') throw notRemoved();
        await client.query(`UPDATE membership SET status = 'active', approved_by = $2 WHERE membership_id = $1`, [
          membershipId,
          userId,
        ]);
        await audit(client, {
          userId,
          institutionId: scope.institutionId,
          action: 'membership_reinstated',
          tableName: 'membership',
          recordId: membershipId,
          oldValue: { status: 'removed' },
          newValue: { status: 'active', name: current.name },
        });
        return toMember({ ...current, status: 'active' });
      });
    },

    /**
     * RF-50: sends a reset code to an active member's email. The code never leaves the mailer: neither
     * the answer nor the audit row includes it.
     */
    async startPasswordReset({ userId, scope }: Actor, membershipId: number): Promise<void> {
      const issued = await withTransaction(pool, async (client) => {
        const current = await lockMembership(client, scope.institutionId, membershipId);
        if (current.status !== 'active') throw notActive();
        const reset = await resets.issueForMember(client, current.user_id, userId);
        await audit(client, {
          userId,
          institutionId: scope.institutionId,
          action: 'password_reset_requested',
          tableName: 'app_user',
          recordId: current.user_id,
          newValue: { membershipId, name: current.name },
        });
        return reset;
      });
      void resets.send(issued.userId, issued.email, issued.code);
    },

    /**
     * "Admin corrige el correo" of a roster person who has not
     * claimed the account yet; the person then signs up with that email.
     */
    async correctEmail({ userId, scope }: Actor, targetUserId: number, email: string) {
      return withTransaction(pool, async (client) => {
        const { rows } = await client.query<{ email: string; unverified: boolean }>(
          `SELECT u.email, (u.email_verified_at IS NULL) AS unverified
             FROM app_user u
            WHERE u.user_id = $1
              AND EXISTS (SELECT 1 FROM membership m WHERE m.user_id = u.user_id AND m.institution_id = $2)
            FOR UPDATE OF u`,
          [targetUserId, scope.institutionId],
        );
        if (!rows[0]) throw memberNotFound();
        if (!rows[0].unverified) throw emailLocked();
        if (rows[0].email === email) return { userId: targetUserId, email };
        const { rowCount } = await client.query(`SELECT 1 FROM app_user WHERE email = $1 AND user_id <> $2`, [
          email,
          targetUserId,
        ]);
        if ((rowCount ?? 0) > 0) throw emailTaken();
        await client.query(`UPDATE app_user SET email = $2 WHERE user_id = $1`, [targetUserId, email]);
        await audit(client, {
          userId,
          institutionId: scope.institutionId,
          action: 'email_corrected',
          tableName: 'app_user',
          recordId: targetUserId,
          oldValue: { email: rows[0].email },
          newValue: { email },
        });
        return { userId: targetUserId, email };
      });
    },
  };
}

export type MembersService = ReturnType<typeof createMembersService>;
