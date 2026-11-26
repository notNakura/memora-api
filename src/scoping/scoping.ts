import type { Request, RequestHandler } from 'express';
import type { Pool } from 'pg';
import type { MembershipRole } from '../auth/user.repository.js';
import { ApiError } from '../http/errors.js';

export type InstitutionScope = {
  institutionId: number;
  name: string;
  type: 'university' | 'institute' | 'course';
  status: 'active' | 'suspended';
  /** Roles of the caller's active memberships in this institution. */
  roles: MembershipRole[];
  /**
   * Areas the caller administers: every area of the institution for an institution_admin, the own
   * areas of an area_admin, none otherwise. Ordered by name.
   */
  areas: { areaId: number; name: string }[];
  areaIds: number[];
};

declare module 'express-serve-static-core' {
  interface Request {
    /** Set by requireInstitution (RNF-13): active institution and the caller's role scope. */
    scope?: InstitutionScope;
  }
}

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

const institutionRequired = () => new ApiError(400, 'INSTITUTION_REQUIRED', 'Elige una institución para continuar.');
const notAMember = () => new ApiError(403, 'NOT_A_MEMBER', 'No perteneces a esta institución.');
const roleRequired = () =>
  new ApiError(403, 'ROLE_REQUIRED', 'No tienes permiso para hacer esto en esta institución.');

const parseId = (raw: unknown): number | null => {
  if (typeof raw !== 'string' || !/^[1-9]\d{0,9}$/.test(raw.trim())) return null;
  const id = Number(raw.trim());
  return id <= 2_147_483_647 ? id : null;
};

/** Loads the caller's scope; null when there is no active membership (or no such institution). */
export async function loadScope(pool: Pool, userId: number, institutionId: number): Promise<InstitutionScope | null> {
  // The role comes only from active memberships (CLAUDE.md rule 8); is_platform_admin grants no scope here.
  const { rows: memberships } = await pool.query<{
    name: string;
    type: InstitutionScope['type'];
    status: InstitutionScope['status'];
    role: MembershipRole;
    area_id: number | null;
  }>(
    `SELECT i.name, i.type, i.status, m.role, m.area_id
       FROM membership m JOIN institution i ON i.institution_id = m.institution_id
      WHERE m.user_id = $1 AND m.institution_id = $2 AND m.status = 'active'`,
    [userId, institutionId],
  );
  if (memberships.length === 0) return null;

  const roles = [...new Set(memberships.map((m) => m.role))];
  const isInstitutionAdmin = roles.includes('institution_admin');
  const ownAreas = memberships.flatMap((m) => (m.area_id === null ? [] : [m.area_id]));
  const { rows: areaRows } = await pool.query<{ area_id: number; name: string }>(
    `SELECT area_id, name FROM area
      WHERE institution_id = $1 AND ($2::boolean OR area_id = ANY($3::int[]))
      ORDER BY name, area_id`,
    [institutionId, isInstitutionAdmin, ownAreas],
  );
  const areas = areaRows.map((a) => ({ areaId: a.area_id, name: a.name }));
  const [first] = memberships;
  return {
    institutionId,
    name: first.name,
    type: first.type,
    status: first.status,
    roles,
    areas,
    areaIds: areas.map((a) => a.areaId),
  };
}

export type InstitutionSource = 'header' | { param: string };

/** Institution and role scoping (RNF-12, RNF-13). Use after requireAuth. */
export function createScoping(pool: Pool) {
  return {
    /**
     * Reads the active institution (header X-Institution-Id by default, or a route param), requires an
     * active membership of req.userId in it and sets req.scope. A suspended institution is read-only:
     * POST/PUT/PATCH/DELETE answer 403 INSTITUTION_SUSPENDED.
     */
    requireInstitution(source: InstitutionSource = 'header'): RequestHandler {
      return async (req, _res, next) => {
        const raw = source === 'header' ? req.get('x-institution-id') : req.params[source.param];
        const institutionId = parseId(raw);
        if (institutionId === null) throw institutionRequired();
        const scope = await loadScope(pool, req.userId!, institutionId);
        if (!scope) throw notAMember();
        if (scope.status === 'suspended' && WRITE_METHODS.has(req.method)) {
          throw new ApiError(403, 'INSTITUTION_SUSPENDED', 'Esta institución no está disponible por ahora.');
        }
        req.scope = scope;
        next();
      };
    },

    /** Requires one of the roles in the active institution. Use after requireInstitution. */
    requireRole(...roles: MembershipRole[]): RequestHandler {
      return (req, _res, next) => {
        if (!req.scope?.roles.some((r) => roles.includes(r))) throw roleRequired();
        next();
      };
    },

    /**
     * Requires the area to be in the caller's scope: an institution_admin passes any area of its
     * institution, an area_admin only its own areas. Use after requireInstitution.
     */
    requireAreaScope(areaId: number | ((req: Request) => unknown)): RequestHandler {
      return (req, _res, next) => {
        const id = typeof areaId === 'function' ? areaId(req) : areaId;
        if (typeof id !== 'number' || !req.scope?.areaIds.includes(id)) throw roleRequired();
        next();
      };
    },
  };
}

export type Scoping = ReturnType<typeof createScoping>;
