// What the Memora team does from the server against abuse (CU-36, RF-62): suspend an institution or block an account. It
// reads general data only, never decks, grades or progress. There are no HTTP routes: only src/platform/cli.ts uses it.
import type { Pool, PoolClient } from 'pg';
import { notifyMember } from '../admin/shared.js';
import { audit } from '../audit/audit.js';
import { withTransaction } from '../db.js';
import { institutionAdminIds } from '../institutions/join-codes.js';
import { fit } from '../notices/notices.js';

/** A mistake of whoever runs the tool; the message is shown as it is. */
export class PlatformError extends Error {}

export type InstitutionSummary = {
  id: number;
  name: string;
  type: 'university' | 'institute' | 'course';
  status: 'active' | 'suspended';
  registeredOn: string;
  members: number;
  admins: number;
};
export type Account = { id: number; email: string; isActive: boolean; registeredOn: string };
/** Who gives the order (their email) and why. */
export type Order = { by: string; reason: string };

export const LIST_LIMIT = 50;
const MAX_ID = 2_147_483_647;
const plain = (sql: string) => `translate(lower(${sql}), 'áéíóúüñÁÉÍÓÚÜÑ', 'aeiouunaeiouun')`;

/** People with an active membership, each counted once whatever their roles. */
const SUMMARY = `
  SELECT i.institution_id AS id, i.name, i.type, i.status, to_char(i.created_at, 'YYYY-MM-DD') AS "registeredOn",
         (SELECT count(DISTINCT m.user_id)::int FROM membership m
           WHERE m.institution_id = i.institution_id AND m.status = 'active') AS members,
         (SELECT count(*)::int FROM membership m
           WHERE m.institution_id = i.institution_id AND m.status = 'active' AND m.role = 'institution_admin') AS admins
    FROM institution i`;

/** Locked until the change is saved, so whoever is losing the permission meanwhile does not use it. */
async function platformAdminId(client: PoolClient, email: string): Promise<number> {
  const { rows } = await client.query<{ id: number }>(
    'SELECT user_id AS id FROM app_user WHERE email = lower(trim($1)) AND is_platform_admin AND is_active FOR SHARE',
    [email],
  );
  if (!rows[0]) throw new PlatformError('La cuenta de --por no es del equipo de Memora o está bloqueada.');
  return rows[0].id;
}

export function createPlatformService(pool: Pool, supportEmail: string | null = null) {
  const findInstitution = async (id: number): Promise<InstitutionSummary> => {
    const { rows } = await pool.query<InstitutionSummary>(`${SUMMARY} WHERE i.institution_id = $1`, [id > MAX_ID ? 0 : id]);
    if (!rows[0]) throw new PlatformError('No hay ninguna institución con ese número.');
    return rows[0];
  };

  const findAccount = async (email: string): Promise<Account> => {
    const { rows } = await pool.query<Account>(
      `SELECT user_id AS id, email, is_active AS "isActive", to_char(created_at, 'YYYY-MM-DD') AS "registeredOn"
         FROM app_user WHERE email = lower(trim($1))`,
      [email],
    );
    if (!rows[0]) throw new PlatformError('No hay ninguna cuenta con ese correo.');
    return rows[0];
  };

  return {
    findInstitution,
    findAccount,

    /** Throws unless the email belongs to someone of the Memora team; the changes check it again. */
    assertPlatformAdmin: (email: string) => withTransaction(pool, (client) => platformAdminId(client, email)),

    /** By part of the name, ignoring case and accents; at most LIST_LIMIT. */
    async listInstitutions(search = ''): Promise<{ institutions: InstitutionSummary[]; hasMore: boolean }> {
      const { rows } = await pool.query<InstitutionSummary>(
        `${SUMMARY} WHERE position(${plain('$1::text')} IN ${plain('i.name')}) > 0 ORDER BY i.name, i.institution_id LIMIT $2`,
        [search.trim(), LIST_LIMIT + 1],
      );
      return { institutions: rows.slice(0, LIST_LIMIT), hasMore: rows.length > LIST_LIMIT };
    },

    /**
     * Suspends or reactivates, tells the administrators and records it. False when it already was that way: nothing is
     * written, and of two equal orders at once the second waits for the first and then changes nothing.
     */
    async setSuspended(id: number, suspended: boolean, { by, reason }: Order): Promise<boolean> {
      const [from, to] = suspended ? ['active', 'suspended'] : ['suspended', 'active'];
      return withTransaction(pool, async (client) => {
        const actorId = await platformAdminId(client, by);
        const { rows } = await client.query<{ name: string }>(
          'UPDATE institution SET status = $3 WHERE institution_id = $1 AND status = $2 RETURNING name',
          [id, from, to],
        );
        if (!rows[0]) return false;
        // The reason stays in the log: it may say who complained.
        const contact = supportEmail ? `Escribe a ${supportEmail}` : 'Comunícate con el equipo';
        const [title, text] = suspended
          ? ['Institución suspendida', ` quedó en solo lectura por decisión del equipo de Memora. ${contact} para revisar el caso.`]
          : ['Institución reactivada', ' vuelve a funcionar con normalidad.'];
        // notification.body holds 200 characters, and the address may be long.
        const body = `«${fit(rows[0].name, Math.min(70, 198 - text.length))}»${text}`;
        for (const adminId of await institutionAdminIds(client, id)) {
          await notifyMember(client, adminId, title, body, 'instituciones');
        }
        await audit(client, {
          userId: actorId,
          action: suspended ? 'institution_suspended' : 'institution_reactivated',
          tableName: 'institution',
          recordId: id,
          oldValue: { status: from },
          newValue: { status: to, reason },
        });
        return true;
      });
    },

    /** Blocks or unblocks an account. Every request checks is_active, so the open sessions stop working at once. */
    async setBlocked(id: number, blocked: boolean, { by, reason }: Order): Promise<boolean> {
      return withTransaction(pool, async (client) => {
        const actorId = await platformAdminId(client, by);
        if (blocked && actorId === id) throw new PlatformError('No puedes bloquear tu propia cuenta.');
        const { rowCount } = await client.query('UPDATE app_user SET is_active = $2 WHERE user_id = $1 AND is_active <> $2', [
          id,
          !blocked,
        ]);
        if (!rowCount) return false;
        await audit(client, {
          userId: actorId,
          action: blocked ? 'account_blocked' : 'account_unblocked',
          tableName: 'app_user',
          recordId: id,
          oldValue: { isActive: blocked },
          newValue: { isActive: !blocked, reason },
        });
        return true;
      });
    },
  };
}
