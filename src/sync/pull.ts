// GET /sync/pull: what the phone downloads (docs/07_sincronizacion.md, "Qué viaja en cada sentido").
//
// Scoping: every query below is filtered by the caller's own memberships in SQL (CTE `SCOPE`); a shared
// scoping middleware may replace this later, but these queries never depend on it.
//
// Cursor: the server's LOCALTIMESTAMP at the start of the pull. Per table:
//   * notification: incremental (the only table that grows without bound). created_at is when its transaction began, so
//     one saved during a pull is older than that cursor: the last minutes before it are sent again. The phone replaces
//     them by id and keeps its own read_at.
//   * every other table is sent in full on each pull: they have no updated_at, are small per user, and
//     carry statuses (institution.status, membership.status, enrollment.status, assessment.status...) that
//     change in place, so a created-at filter would miss suspensions and removals.
// Personal decks (deck.subject_id NULL) and everything about them are sent only to a phone that asks for them: the
// application up to version 2 has deck.subject_id NOT NULL, and a single row would make its whole download fail.
// Never sent: email_code, audit_log, app_user.password_hash, other people's private rows. Of audit_log only the ids of the
// person's own voided attempts leave, as `voided_attempt`. Of answer only the failed ones leave, as `failed_question`, to an
// application that asks for them and when no attempt is left (src/sync/failed-questions.ts).
import type { Pool, PoolClient } from 'pg';
import { VOIDED_ATTEMPTS } from '../assessments/voided-attempts.js';
import { rollback } from '../db.js';
import { isAskedCopy, reviewedCard } from '../decks/asked-cards.js';
import { publicName, VISIBLE_DECKS, VISIBLE_INSTITUTION_DECKS } from '../decks/visibility.js';
import { FAILED_QUESTIONS } from './failed-questions.js';

/**
 * SQL condition over the diagnostic `a`: the one the caller started, whatever happened to it later, or the current one of
 * a deck they never studied. Closed ones are old samples (src/assessments/diagnostic.ts).
 */
const DIAGNOSTIC_FOR_CALLER = `(CASE WHEN EXISTS (
         SELECT 1 FROM attempt t JOIN assessment o ON o.assessment_id = t.assessment_id
          WHERE t.student_id = $1 AND o.type = 'diagnostic' AND o.deck_id = a.deck_id)
       THEN EXISTS (SELECT 1 FROM attempt t WHERE t.student_id = $1 AND t.assessment_id = a.assessment_id)
       ELSE a.status = 'published' AND NOT EXISTS (
         SELECT 1 FROM card_state x JOIN card c ON c.card_id = x.card_id
          WHERE x.student_id = $1 AND c.deck_id = a.deck_id AND x.status <> 'new') END)`;

/** What the phone keeps, on top of what the caller can see. */
const scopeOf = (personal: boolean) => `${personal ? VISIBLE_DECKS : VISIBLE_INSTITUTION_DECKS},
-- What the caller studies: their own decks and those subscribed or assigned, only while they can see them (RF-07).
my_deck AS (
  SELECT d.deck_id FROM deck d
  WHERE d.deck_id IN (SELECT deck_id FROM visible_deck)
    AND (d.author_id = $1
      OR d.deck_id IN (SELECT deck_id FROM deck_assignment WHERE section_id IN (SELECT section_id FROM my_section))
      OR d.deck_id IN (SELECT deck_id FROM deck_subscription WHERE student_id = $1))
),
my_assessment AS (
  SELECT a.assessment_id, a.deck_id FROM assessment a
  WHERE (a.section_id IN (SELECT section_id FROM my_section)
         AND (a.status <> 'draft' OR EXISTS (
           SELECT 1 FROM section s WHERE s.section_id = a.section_id AND s.teacher_id = $1)))
     OR (a.type = 'diagnostic' AND a.deck_id IN (SELECT deck_id FROM my_deck) AND ${DIAGNOSTIC_FOR_CALLER})
),
all_deck AS (SELECT deck_id FROM my_deck UNION SELECT deck_id FROM my_assessment),
-- The copy a question keeps of an edited card is only for who has that question: to anyone else, its author included,
-- it would tell that the card is in an assessment.
my_card AS (
  SELECT c.card_id FROM card c
  WHERE c.deck_id IN (SELECT deck_id FROM all_deck)
    AND (c.is_active OR NOT ${isAskedCopy('c')}
      OR c.card_id IN (SELECT card_id FROM question WHERE assessment_id IN (SELECT assessment_id FROM my_assessment)))
),
-- The caller's own progress counts only inside institutions where they are still an active member (a
-- removed institution's data must not come back to the phone), and in their personal decks.
inst_deck AS (
  SELECT deck_id FROM deck
   WHERE subject_id IN (SELECT subject_id FROM my_subject)${personal ? ' OR (subject_id IS NULL AND author_id = $1)' : ''}
),
my_attempt AS (
  SELECT t.attempt_id FROM attempt t JOIN assessment a ON a.assessment_id = t.assessment_id
  WHERE t.student_id = $1 AND a.deck_id IN (SELECT deck_id FROM inst_deck)
)
`;
export const SCOPE = scopeOf(true);
/** The same without the personal decks. */
export const INSTITUTION_SCOPE = scopeOf(false);

/** The caller is the author of the deck or the teacher of the section of the deck_endorsement row `t`. */
const ENDORSEMENT_PARTY = `(EXISTS (SELECT 1 FROM deck d WHERE d.deck_id = t.deck_id AND d.author_id = $1)
                 OR EXISTS (SELECT 1 FROM section s WHERE s.section_id = t.section_id AND s.teacher_id = $1))`;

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
  card: `t.card_id IN (SELECT card_id FROM my_card)`,
  card_option: `t.card_id IN (SELECT card_id FROM my_card)`,
  // The section only learns about endorsed decks; what is pending or rejected stays between the author and the teacher.
  deck_endorsement: `t.section_id IN (SELECT section_id FROM my_section) AND t.deck_id IN (SELECT deck_id FROM visible_deck)
                 AND (t.status = 'approved' OR ${ENDORSEMENT_PARTY})`,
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
const PRIVATE_COLUMNS: Record<string, string[]> = { app_user: ['password_hash'], deck: ['client_id'] };

/**
 * Fields added or replaced: the phone has no app_user row to read the author's name from; a comment is for its author;
 * a card names the image the phone needs for it, so not the one of a card that is no longer in its deck nor in a question;
 * review_card_id is the card an answer counts for, when the question keeps a copy of how it was;
 * the grade over 20 only leaves when the teacher chose to show it (the mastery always does: the phone computes it too).
 */
const COMPUTED: Record<string, string> = {
  deck: `jsonb_build_object('author_name', (SELECT ${publicName('u')} FROM app_user u WHERE u.user_id = t.author_id))`,
  card: `jsonb_build_object('image_id', CASE WHEN t.is_active OR t.card_id IN (SELECT card_id FROM question
                 WHERE assessment_id IN (SELECT assessment_id FROM my_assessment)) THEN t.image_id END)`,
  deck_endorsement: `jsonb_build_object('comment', CASE WHEN ${ENDORSEMENT_PARTY} THEN t.comment END)`,
  question: `jsonb_build_object('review_card_id', ${reviewedCard('t')})`,
  attempt: `jsonb_build_object('grade', (SELECT CASE WHEN a.show_grade THEN t.grade END
                                       FROM assessment a WHERE a.assessment_id = t.assessment_id))`,
};

/** Longer than any transaction that creates notifications. */
const OVERLAP_MINUTES = 5;

export type PullResult = { cursor: string; tables: Record<string, Record<string, unknown>[]> };

async function selectRows(client: PoolClient, scope: string, table: string, where: string, params: unknown[]) {
  const strip = (PRIVATE_COLUMNS[table] ?? []).map((c) => ` - '${c}'`).join('');
  const computed = COMPUTED[table] ? ` || ${COMPUTED[table]}` : '';
  // to_jsonb keeps TIMESTAMP values as naive ISO text (no time zone shift) and booleans as JSON booleans.
  const { rows } = await client.query<{ row: Record<string, unknown> }>(
    `${scope} SELECT to_jsonb(t)${strip}${computed} AS row FROM ${table} t WHERE ${where}`,
    params,
  );
  return rows.map((r) => r.row);
}

export async function pullChanges(
  pool: Pool,
  userId: number,
  since: string | null,
  { personalDecks = false, failedQuestions = false }: { personalDecks?: boolean; failedQuestions?: boolean } = {},
): Promise<PullResult> {
  const scope = scopeOf(personalDecks);
  const client = await pool.connect();
  try {
    // One snapshot for every table and the cursor.
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const { rows } = await client.query<{ cursor: string }>(
      `SELECT to_char(LOCALTIMESTAMP, 'YYYY-MM-DD"T"HH24:MI:SS.US') AS cursor`,
    );
    const tables: PullResult['tables'] = {};
    for (const [table, where] of Object.entries(FULL_TABLES)) {
      tables[table] = await selectRows(client, scope, table, where, [userId]);
    }
    tables.notification = await selectRows(
      client,
      scope,
      'notification',
      `t.user_id = $1 AND ($2::timestamp IS NULL OR t.created_at > $2::timestamp - INTERVAL '${OVERLAP_MINUTES} minutes')`,
      [userId, since],
    );
    // Not a table of the phone: the attempts it has to forget, answers and queued changes included.
    tables.voided_attempt = (await client.query(VOIDED_ATTEMPTS, [userId])).rows;
    if (failedQuestions) tables.failed_question = (await client.query(`${scope} ${FAILED_QUESTIONS}`, [userId])).rows;
    await client.query('COMMIT');
    return { cursor: rows[0].cursor, tables };
  } catch (err) {
    await rollback(client);
    throw err;
  } finally {
    client.release();
  }
}
