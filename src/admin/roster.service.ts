// Lista de inscritos de la institución desde CSV (docs/06_importacion_csv.md section 2, RF-48, CU-02, CU-37).
// The preview runs exactly the import inside a transaction that is rolled back, so it shows the same
// row errors the import would give.
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { audit } from '../audit/audit.js';
import { normalizeNationalId } from '../auth/validation.js';
import { ApiError } from '../http/errors.js';
import { normalizeCode } from '../institutions/join-codes.js';
import type { InstitutionScope } from '../scoping/index.js';
import { readCsv } from './csv.js';

export const MAX_ROSTER_ROWS = 2000;
const REQUIRED_COLUMNS = ['cedula', 'nombres', 'apellidos', 'correo'] as const;

export type RosterRow = {
  line: number;
  nationalId: string;
  firstNames: string;
  lastNames: string;
  email: string;
  role: 'student' | 'teacher' | null;
  section: string | null;
  /** created: new account without password; linked: an existing account; null when the row has an error. */
  outcome: 'created' | 'linked' | null;
  error: string | null;
};

export type RosterResult = {
  fileName: string | null;
  totalRows: number;
  created: number;
  loaded: number;
  errorCount: number;
  rows: RosterRow[];
};

const emailSchema = z.string().trim().toLowerCase().max(120).pipe(z.email());

const ROLES: Record<string, 'student' | 'teacher'> = { estudiante: 'student', profesor: 'teacher' };

class RowError extends Error {}

const tooManyRows = () =>
  new ApiError(400, 'ROSTER_TOO_LARGE', `El archivo tiene más de ${MAX_ROSTER_ROWS} filas. Divídelo en partes.`);
const missingColumns = (cols: string[]) =>
  new ApiError(400, 'ROSTER_COLUMNS', `Al archivo le faltan columnas: ${cols.join(', ')}.`);
const emptyFile = () => new ApiError(400, 'ROSTER_EMPTY', 'El archivo no tiene filas de inscritos.');

/** Field checks of one row, in the order of the columns. */
function validateRow(values: Record<string, string>) {
  const nationalIdRaw = values.cedula ?? '';
  if (!nationalIdRaw) throw new RowError('falta la cédula');
  const nationalId = normalizeNationalId(nationalIdRaw);
  if (!nationalId) throw new RowError('cédula no válida');
  const firstNames = (values.nombres ?? '').replace(/\s+/g, ' ');
  if (!firstNames) throw new RowError('faltan los nombres');
  if (firstNames.length > 60) throw new RowError('los nombres son demasiado largos');
  const lastNames = (values.apellidos ?? '').replace(/\s+/g, ' ');
  if (!lastNames) throw new RowError('faltan los apellidos');
  if (lastNames.length > 60) throw new RowError('los apellidos son demasiado largos');
  if (!values.correo) throw new RowError('falta el correo');
  const email = emailSchema.safeParse(values.correo);
  if (!email.success) throw new RowError('correo no válido');
  const roleRaw = (values.rol ?? '').trim().toLowerCase();
  const role = roleRaw === '' ? 'student' : ROLES[roleRaw];
  if (!role) throw new RowError('rol no válido');
  const sectionRaw = (values.seccion ?? '').trim();
  const section = sectionRaw === '' ? null : normalizeCode(sectionRaw);
  if (section && role !== 'student') throw new RowError('solo los estudiantes se inscriben en una sección');
  return { nationalId, firstNames, lastNames, email: email.data, role, section };
}

type Valid = ReturnType<typeof validateRow>;

/** Step 1 of "Qué hace la carga por fila": finds or creates the account. */
async function accountFor(client: PoolClient, row: Valid) {
  const { rows } = await client.query<{ user_id: number; national_id: string | null; email: string; verified: boolean }>(
    `SELECT user_id, national_id, email, email_verified_at IS NOT NULL AS verified
       FROM app_user WHERE national_id = $1 OR email = $2`,
    [row.nationalId, row.email],
  );
  if (rows.length === 0) {
    const { rows: created } = await client.query<{ user_id: number }>(
      `INSERT INTO app_user (national_id, first_names, last_names, email) VALUES ($1, $2, $3, $4) RETURNING user_id`,
      [row.nationalId, row.firstNames, row.lastNames, row.email],
    );
    return { userId: created[0].user_id, verified: false, created: true };
  }
  const same = rows.find((r) => r.national_id === row.nationalId && r.email === row.email);
  if (same && rows.length === 1) return { userId: same.user_id, verified: same.verified, created: false };
  if (rows.some((r) => r.national_id === row.nationalId)) {
    throw new RowError('la cédula ya está registrada con otro correo');
  }
  if (rows.some((r) => r.email === row.email && r.national_id === null)) {
    throw new RowError('el correo pertenece a una cuenta que aún no completa sus datos');
  }
  throw new RowError('el correo ya está registrado con otra cédula');
}

/** Step 2: the membership, invited (or active when the account is already verified). Never demotes an active row. */
async function membershipFor(client: PoolClient, actorId: number, institutionId: number, userId: number, role: string, verified: boolean) {
  const target = verified ? 'active' : 'invited';
  await client.query(
    `INSERT INTO membership (user_id, institution_id, role, status, approved_by) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (user_id, institution_id, role, area_id) DO UPDATE
       SET status = EXCLUDED.status, approved_by = EXCLUDED.approved_by
       WHERE membership.status NOT IN ('active', 'invited')`,
    [userId, institutionId, role, target, actorId],
  );
}

/** Step 3: the enrollment in a section of this institution, respecting its capacity (trigger). */
async function enrollmentFor(client: PoolClient, institutionId: number, userId: number, code: string, verified: boolean) {
  const { rows } = await client.query<{ section_id: number }>(
    `SELECT s.section_id FROM section s
       JOIN subject su ON su.subject_id = s.subject_id
       JOIN area a ON a.area_id = su.area_id
      WHERE s.join_code = $1 AND a.institution_id = $2 AND NOT s.is_archived`,
    [code, institutionId],
  );
  if (!rows[0]) throw new RowError('no hay una sección abierta con ese código');
  try {
    await client.query(
      `INSERT INTO enrollment (section_id, student_id, status) VALUES ($1, $2, $3)
       ON CONFLICT (section_id, student_id) DO UPDATE
         SET status = EXCLUDED.status, enrolled_at = LOCALTIMESTAMP, ended_at = NULL
         WHERE enrollment.status NOT IN ('active', 'invited')`,
      [rows[0].section_id, userId, verified ? 'active' : 'invited'],
    );
  } catch (err) {
    if ((err as { code?: string }).code === 'P0001') throw new RowError('la sección alcanzó su cupo');
    throw err;
  }
}

export function createRosterService(pool: Pool) {
  async function run(
    actor: { userId: number; scope: InstitutionScope },
    csv: string,
    fileName: string | null,
    commit: boolean,
  ): Promise<RosterResult> {
    const table = readCsv(csv);
    const missing = REQUIRED_COLUMNS.filter((c) => !table.headers.includes(c));
    if (table.headers.length > 0 && missing.length > 0) throw missingColumns(missing);
    if (table.rows.length === 0) throw emptyFile();
    if (table.rows.length > MAX_ROSTER_ROWS) throw tooManyRows();

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const seenIds = new Set<string>();
      const seenEmails = new Set<string>();
      const rows: RosterRow[] = [];
      for (const { line, values } of table.rows) {
        const base: RosterRow = {
          line,
          nationalId: values.cedula ?? '',
          firstNames: values.nombres ?? '',
          lastNames: values.apellidos ?? '',
          email: values.correo ?? '',
          role: null,
          section: values.seccion || null,
          outcome: null,
          error: null,
        };
        await client.query('SAVEPOINT roster_row');
        try {
          const valid = validateRow(values);
          Object.assign(base, valid);
          if (seenIds.has(valid.nationalId)) throw new RowError('cédula repetida en el archivo');
          if (seenEmails.has(valid.email)) throw new RowError('correo repetido en el archivo');
          seenIds.add(valid.nationalId);
          seenEmails.add(valid.email);
          const account = await accountFor(client, valid);
          await membershipFor(client, actor.userId, actor.scope.institutionId, account.userId, valid.role, account.verified);
          if (valid.section) await enrollmentFor(client, actor.scope.institutionId, account.userId, valid.section, account.verified);
          await client.query('RELEASE SAVEPOINT roster_row');
          base.outcome = account.created ? 'created' : 'linked';
        } catch (err) {
          if (!(err instanceof RowError)) throw err;
          await client.query('ROLLBACK TO SAVEPOINT roster_row');
          base.error = err.message;
        }
        rows.push(base);
      }
      const result: RosterResult = {
        fileName,
        totalRows: rows.length,
        created: rows.filter((r) => r.outcome === 'created').length,
        loaded: rows.filter((r) => r.outcome !== null).length,
        errorCount: rows.filter((r) => r.error !== null).length,
        rows,
      };
      if (commit) {
        await audit(client, {
          userId: actor.userId,
          institutionId: actor.scope.institutionId,
          action: 'roster_imported',
          tableName: 'membership',
          recordId: actor.scope.institutionId,
          newValue: {
            fileName,
            totalRows: result.totalRows,
            created: result.created,
            loaded: result.loaded,
            errors: rows.filter((r) => r.error).map((r) => ({ line: r.line, nationalId: r.nationalId, message: r.error })),
          },
        });
        await client.query('COMMIT');
      } else {
        await client.query('ROLLBACK');
      }
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  return {
    preview: (actor: { userId: number; scope: InstitutionScope }, csv: string) => run(actor, csv, null, false),
    import: (actor: { userId: number; scope: InstitutionScope }, csv: string, fileName: string | null) =>
      run(actor, csv, fileName, true),

    /** "Última importación" of screen 36, read from the audit log. */
    async lastImport(institutionId: number) {
      const { rows } = await pool.query<{ occurred_at: string; new_value: string | null; actor: string }>(
        `SELECT to_char(l.occurred_at, 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS occurred_at, l.new_value,
                COALESCE(NULLIF(concat_ws(' ', u.first_names, u.last_names), ''), u.email) AS actor
           FROM audit_log l JOIN app_user u ON u.user_id = l.user_id
          WHERE l.institution_id = $1 AND l.action = 'roster_imported'
          ORDER BY l.audit_id DESC LIMIT 1`,
        [institutionId],
      );
      if (!rows[0]) return null;
      const data = JSON.parse(rows[0].new_value ?? '{}') as {
        fileName?: string | null;
        totalRows?: number;
        created?: number;
        loaded?: number;
        errors?: { line: number; nationalId: string; message: string }[];
      };
      return {
        occurredAt: rows[0].occurred_at,
        actorName: rows[0].actor,
        fileName: data.fileName ?? null,
        totalRows: data.totalRows ?? 0,
        created: data.created ?? 0,
        loaded: data.loaded ?? 0,
        errors: data.errors ?? [],
      };
    },
  };
}

export type RosterService = ReturnType<typeof createRosterService>;
