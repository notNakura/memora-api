// Pieces shared by the institution administration services (screens 34, 36, 37).
import type { PoolClient } from 'pg';
import { ApiError } from '../http/errors.js';

/** Human name of a person; a preloaded account without names shows its email. */
export const PERSON_NAME = `COALESCE(NULLIF(concat_ws(' ', u.first_names, u.last_names), ''), u.email)`;

export const memberNotFound = () =>
  new ApiError(404, 'MEMBER_NOT_FOUND', 'No encontramos a esa persona en la institución.');
export const areaNotFound = () => new ApiError(404, 'AREA_NOT_FOUND', 'No encontramos esa área.');

/** Verbatim from design 34 (tr_keep_one_institution_admin, RF-61, CU-34 7a). */
export const LAST_ADMIN_MESSAGE =
  'La institución siempre conserva al menos un administrador: el último no puede quitarse el rol.';
export const lastAdmin = () => new ApiError(409, 'LAST_ADMIN', LAST_ADMIN_MESSAGE);

/** The trigger tr_keep_one_institution_admin raised (RAISE EXCEPTION -> SQLSTATE P0001). */
export const isLastAdminError = (err: unknown) => {
  const e = err as { code?: string; message?: string };
  return e?.code === 'P0001' && (e.message ?? '').includes('administrador activo');
};

/** Runs a membership change; the last active institution admin becomes 409 LAST_ADMIN. */
export async function guardLastAdmin<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    if (isLastAdminError(err)) throw lastAdmin();
    throw err;
  }
}

const fit = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

/** One membership_update notice (RF-66). */
export async function notifyMember(client: PoolClient, userId: number, title: string, body: string, link: string | null) {
  await client.query(
    `INSERT INTO notification (user_id, type, title, body, link) VALUES ($1, 'membership_update', $2, $3, $4)`,
    [userId, fit(title, 80), fit(body, 200), link],
  );
}

export const ROLE_LABELS: Record<string, string> = {
  student: 'estudiante',
  teacher: 'profesor',
  area_admin: 'administrador de área',
  institution_admin: 'administrador de la institución',
};

export const parseRouteId = (raw: unknown): number => {
  if (typeof raw !== 'string' || !/^[1-9]\d{0,9}$/.test(raw)) return 0;
  const id = Number(raw);
  return id <= 2_147_483_647 ? id : 0;
};
