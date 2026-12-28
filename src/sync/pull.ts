// GET /sync/pull: what the phone downloads (docs/07_sincronizacion.md, "Qué viaja en cada sentido").
//
// Scoping: every query below is filtered by the caller's own memberships in SQL (CTE `SCOPE`); a shared
// scoping middleware may replace this later, but these queries never depend on it.
//
// Cursor: the server's LOCALTIMESTAMP at the start of the pull. Per table:
//   * notification: incremental, rows with created_at > since (the only table that grows without bound).
//   * every other table is sent in full on each pull: they have no updated_at, are small per user, and
//     carry statuses (institution.status, membership.status, enrollment.status, assessment.status...) that
//     change in place, so a created-at filter would miss suspensions and removals.
// Never sent: email_code, audit_log, app_user.password_hash, other people's private rows.
import type { Pool, PoolClient } from 'pg';

/** Institutions where the caller has an active membership; the rest of the scope hangs from it. */
const SCOPE = `
WITH my_inst AS (
  SELECT DISTINCT institution_id FROM membership WHERE user_id = $1 AND status = 'active'
),
my_area AS (SELECT area_id FROM area WHERE institution_id IN (SELECT institution_id FROM my_inst)),
my_subject AS (SELECT subject_id FROM subject WHERE area_id IN (SELECT area_id FROM my_area)),
my_section AS (
  SELECT s.section_id FROM section s
  WHERE s.subject_id IN (SELECT subject_id FROM my_subject)
    AND (s.teacher_id = $1 OR EXISTS (
      SELECT 1 FROM enrollment e WHERE e.section_id = s.section_id AND e.student_id = $1 AND e.status = 'active'))
),
-- What the caller studies (subscribed or assigned), only while its visibility reaches them (RF-07): the whole
-- institution, or for a section deck the sections it is assigned to and those of its author in that subject.
my_deck AS (
  SELECT d.deck_id FROM deck d
  WHERE d.subject_id IN (SELECT subject_id FROM my_subject) AND NOT d.is_deleted
    AND (d.author_id = $1 OR (NOT d.is_hidden AND d.visibility <> 'private' AND (
      d.deck_id IN (SELECT deck_id FROM deck_assignment WHERE section_id IN (SELECT section_id FROM my_section))
      OR (d.deck_id IN (SELECT deck_id FROM deck_subscription WHERE student_id = $1)
          AND (d.visibility = 'institution' OR EXISTS (
            SELECT 1 FROM section s
            WHERE s.subject_id = d.subject_id AND s.section_id IN (SELECT section_id FROM my_section)
              AND (s.teacher_id = d.author_id OR EXISTS (
                SELECT 1 FROM enrollment e
                WHERE e.section_id = s.section_id AND e.student_id = d.author_id AND e.status = 'active'))))))))
),
my_assessment AS (
  SELECT a.assessment_id, a.deck_id FROM assessment a
  WHERE (a.section_id IN (SELECT section_id FROM my_section)
         AND (a.status <> 'draft' OR EXISTS (
           SELECT 1 FROM section s WHERE s.section_id = a.section_id AND s.teacher_id = $1)))
     OR (a.type = 'diagnostic' AND a.status <> 'draft' AND a.deck_id IN (SELECT deck_id FROM my_deck))
),
all_deck AS (SELECT deck_id FROM my_deck UNION SELECT deck_id FROM my_assessment),
-- The caller's own progress counts only inside institutions where they are still an active member (a
-- removed institution's data must not come back to the phone).
inst_deck AS (SELECT deck_id FROM deck WHERE subject_id IN (SELECT subject_id FROM my_subject)),
my_attempt AS (
  SELECT t.attempt_id FROM attempt t JOIN assessment a ON a.assessment_id = t.assessment_id
  WHERE t.student_id = $1 AND a.deck_id IN (SELECT deck_id FROM inst_deck)
)
`;

/** Table name -> WHERE clause over alias `t`, evaluated inside SCOPE with $1 = caller. */
const FULL_TABLES: Record<string, string> = {
  app_user: `t.user_id = $1`,
  // Every institution the caller is in or waiting for; removed ones only arrive as their membership row.
  institution: `t.institution_id IN (SELECT institution_id FROM membership
                 WHERE user_id = $1 AND status IN ('active','pending','invited'))`,
  membership: `t.user_id = $1`,
  area: `t.institution_id IN (SELECT institution_id FROM my_inst)`,
  academic_term: `t.institution_id IN (SELECT institution_id FROM my_inst)`,
  subject: `t.subject_id IN (SELECT subject_id FROM my_subject)`,
  unit: `t.subject_id IN (SELECT subject_id FROM my_subject)`,
  section: `t.section_id IN (SELECT section_id FROM my_section)`,
  enrollment: `t.student_id = $1 AND t.section_id IN (SELECT s.section_id FROM section s
                 WHERE s.subject_id IN (SELECT subject_id FROM my_subject))`,
  unit_unlock: `t.student_id = $1 AND t.unit_id IN (SELECT unit_id FROM unit
                 WHERE subject_id IN (SELECT subject_id FROM my_subject))`,
  deck: `t.deck_id IN (SELECT deck_id FROM all_deck)`,
  card: `t.deck_id IN (SELECT deck_id FROM all_deck)`,
  card_option: `t.card_id IN (SELECT card_id FROM card WHERE deck_id IN (SELECT deck_id FROM all_deck))`,
  deck_endorsement: `t.section_id IN (SELECT section_id FROM my_section)`,
  deck_assignment: `t.section_id IN (SELECT section_id FROM my_section)`,
  deck_subscription: `t.student_id = $1 AND t.deck_id IN (SELECT deck_id FROM inst_deck)`,
  assessment: `t.assessment_id IN (SELECT assessment_id FROM my_assessment)`,
  question: `t.assessment_id IN (SELECT assessment_id FROM my_assessment)`,
  assessment_exception: `t.student_id = $1 AND t.assessment_id IN (SELECT assessment_id FROM my_assessment)`,
  attempt: `t.attempt_id IN (SELECT attempt_id FROM my_attempt)`,
  reinforcement_plan: `t.attempt_id IN (SELECT attempt_id FROM my_attempt)`,
  plan_card: `t.plan_id IN (SELECT plan_id FROM reinforcement_plan WHERE attempt_id IN (SELECT attempt_id FROM my_attempt))`,
  card_state: `t.student_id = $1 AND t.card_id IN (SELECT card_id FROM card WHERE deck_id IN (SELECT deck_id FROM inst_deck))`,
  streak: `t.student_id = $1`,
  badge: `TRUE`,
  user_badge: `t.student_id = $1`,
};

/** Never leave the server, whatever the query returns. */
const PRIVATE_COLUMNS: Record<string, string[]> = { app_user: ['password_hash'] };

export type PullResult = { cursor: string; tables: Record<string, Record<string, unknown>[]> };

async function selectRows(client: PoolClient, table: string, where: string, params: unknown[]) {
  const strip = (PRIVATE_COLUMNS[table] ?? []).map((c) => ` - '${c}'`).join('');
  // to_jsonb keeps TIMESTAMP values as naive ISO text (no time zone shift) and booleans as JSON booleans.
  const { rows } = await client.query<{ row: Record<string, unknown> }>(
    `${SCOPE} SELECT to_jsonb(t)${strip} AS row FROM ${table} t WHERE ${where}`,
    params,
  );
  return rows.map((r) => r.row);
}

export async function pullChanges(pool: Pool, userId: number, since: string | null): Promise<PullResult> {
  const client = await pool.connect();
  try {
    // One snapshot for every table and the cursor.
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const { rows } = await client.query<{ cursor: string }>(
      `SELECT to_char(LOCALTIMESTAMP, 'YYYY-MM-DD"T"HH24:MI:SS.US') AS cursor`,
    );
    const tables: PullResult['tables'] = {};
    for (const [table, where] of Object.entries(FULL_TABLES)) {
      tables[table] = await selectRows(client, table, where, [userId]);
    }
    tables.notification = await selectRows(
      client,
      'notification',
      `t.user_id = $1 AND ($2::timestamp IS NULL OR t.created_at > $2::timestamp)`,
      [userId, since],
    );
    await client.query('COMMIT');
    return { cursor: rows[0].cursor, tables };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}
