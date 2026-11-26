import type { PoolClient } from 'pg';

export type AuditEntry = {
  userId: number;
  /** NULL for platform actions (the Memora team). */
  institutionId?: number | null;
  /** e.g. grade_changed, assessment_reopened, deck_hidden (VARCHAR(30)). */
  action: string;
  tableName: string;
  recordId: string | number;
  /** Stored as JSON; omitted or undefined stores NULL. */
  oldValue?: unknown;
  newValue?: unknown;
};

const toJson = (value: unknown) => (value === undefined ? null : JSON.stringify(value));

/**
 * Writes one audit_log row with the caller's transaction client, so the row commits or rolls
 * back together with the change it records. audit_log never reaches the phone (docs/07_sincronizacion.md).
 * Returns the new audit_id.
 */
export async function audit(client: PoolClient, entry: AuditEntry): Promise<string> {
  const { rows } = await client.query<{ audit_id: string }>(
    `INSERT INTO audit_log (user_id, institution_id, action, table_name, record_id, old_value, new_value)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING audit_id`,
    [
      entry.userId,
      entry.institutionId ?? null,
      entry.action,
      entry.tableName,
      String(entry.recordId),
      toJson(entry.oldValue),
      toJson(entry.newValue),
    ],
  );
  return rows[0].audit_id;
}
