// The only definition of "a deck this person can see" (RF-07, RNF-12), shared by the catalog, the copy, /sync/pull
// and /sync/push. Moderation (is_hidden) and deletion are part of it.

/** The section `s` was taught by `user` at some point: the log keeps the teachers it had before. */
const EVER_TAUGHT = (user: string) => `(s.teacher_id = ${user} OR EXISTS (
      SELECT 1 FROM audit_log l WHERE l.table_name = 'section' AND l.record_id = s.section_id::text
         AND ${user}::text IN (l.old_value::jsonb ->> 'teacherId', l.new_value::jsonb ->> 'teacherId')))`;

/**
 * The membership or enrollment was active at some point. Any other status alone does not tell: a withdrawn request or
 * invitation also ends as left or removed, and asking to join again turns an ended row into pending. The log keeps the
 * status before each exit and every approval, so whoever was never accepted has no entry with active.
 */
const EVER_ACTIVE = (table: 'membership' | 'enrollment', status: string, recordId: string) =>
  `(${status} = 'active' OR EXISTS (
      SELECT 1 FROM audit_log l WHERE l.table_name = '${table}' AND l.record_id = ${recordId}
         AND 'active' IN (l.old_value::jsonb ->> 'status', l.new_value::jsonb ->> 'status')))`;

/**
 * CTEs with `user` = the caller. Every row hangs from the institutions where they have an active membership.
 * `visible_deck`: their own decks, and those of others that are not private when the whole institution sees them,
 * they are assigned to one of the caller's sections, or author and caller share a section of that subject.
 * With `ever` it also counts the memberships, enrollments and teachers that ended, and the decks hidden or deleted
 * since: what the caller may have seen at some point.
 * A personal deck has no subject, so it hangs from no institution: only its author sees it, member of one or not. Every
 * query of an institution reaches its decks through the subject, which leaves the personal ones out. Without `personal`
 * its author does not get them either.
 */
const deckScope = (ever: boolean, user = '$1', personal = true) => {
  const member = ever ? EVER_ACTIVE('membership', 'm.status', 'm.membership_id::text') : `m.status = 'active'`;
  const enrolled = ever
    ? EVER_ACTIVE('enrollment', 'e.status', `e.section_id || '-' || e.student_id`)
    : `e.status = 'active'`;
  const teaches = ever ? EVER_TAUGHT : (user: string) => `s.teacher_id = ${user}`;
  return `
WITH my_inst AS (
  SELECT DISTINCT m.institution_id FROM membership m WHERE m.user_id = ${user} AND ${member}
),
my_area AS (SELECT area_id FROM area WHERE institution_id IN (SELECT institution_id FROM my_inst)),
my_subject AS (SELECT subject_id FROM subject WHERE area_id IN (SELECT area_id FROM my_area)),
my_section AS (
  SELECT s.section_id FROM section s
  WHERE s.subject_id IN (SELECT subject_id FROM my_subject)
    AND (${teaches(user)} OR EXISTS (
      SELECT 1 FROM enrollment e WHERE e.section_id = s.section_id AND e.student_id = ${user} AND ${enrolled}))
),
visible_deck AS (
  SELECT d.deck_id FROM deck d
  WHERE ${personal ? `(d.subject_id IS NULL AND d.author_id = ${user}${ever ? '' : ' AND NOT d.is_deleted'}) OR ` : ''}
    d.subject_id IN (SELECT subject_id FROM my_subject)${ever ? '' : ' AND NOT d.is_deleted'}
    AND (d.author_id = ${user} OR (${ever ? '' : 'NOT d.is_hidden AND '}d.visibility <> 'private' AND (
      d.visibility = 'institution'
      OR d.deck_id IN (SELECT deck_id FROM deck_assignment WHERE section_id IN (SELECT section_id FROM my_section))
      OR EXISTS (
        SELECT 1 FROM section s
        WHERE s.subject_id = d.subject_id AND s.section_id IN (SELECT section_id FROM my_section)
          AND (${teaches('d.author_id')} OR EXISTS (
            SELECT 1 FROM enrollment e
            WHERE e.section_id = s.section_id AND e.student_id = d.author_id AND ${enrolled}))))))
)`;
};

export const VISIBLE_DECKS = deckScope(false);
export const VISIBLE_INSTITUTION_DECKS = deckScope(false, '$1', false);

/** SQL condition over the columns of an outer query: this person can see this deck. */
export const canSeeDeck = (user: string, deck: string) =>
  `EXISTS (${deckScope(false, user)} SELECT 1 FROM visible_deck v WHERE v.deck_id = ${deck})`;

/**
 * Which of the cards $2 the caller $1 may have studied offline. The schema keeps no history of the visibility, so on
 * top of the decks they may have seen it looks for what a deck leaves behind when it reaches a phone, even if it is
 * private now: a subscription, an assignment or endorsement in one of their sections (the log keeps the removed
 * ones), an assessment, or their own progress in it.
 */
export const STUDIABLE_CARDS = `${deckScope(true)},
my_assessment AS (
  SELECT a.assessment_id, a.deck_id FROM assessment a JOIN section s ON s.section_id = a.section_id
  WHERE a.section_id IN (SELECT section_id FROM my_section) AND (a.status <> 'draft' OR s.teacher_id = $1)
)
SELECT c.card_id FROM card c JOIN deck d ON d.deck_id = c.deck_id
 WHERE c.card_id = ANY($2) AND (
   d.author_id = $1
   OR d.deck_id IN (SELECT deck_id FROM visible_deck)
   OR EXISTS (SELECT 1 FROM deck_subscription x WHERE x.deck_id = d.deck_id AND x.student_id = $1)
   OR EXISTS (SELECT 1 FROM card_state x JOIN card o ON o.card_id = x.card_id
               WHERE o.deck_id = d.deck_id AND x.student_id = $1)
   OR EXISTS (SELECT 1 FROM deck_assignment x
               WHERE x.deck_id = d.deck_id AND x.section_id IN (SELECT section_id FROM my_section))
   OR EXISTS (SELECT 1 FROM audit_log l
               WHERE l.table_name IN ('deck_assignment', 'deck_endorsement') AND l.record_id = d.deck_id::text
                 AND (COALESCE(l.new_value, l.old_value)::jsonb ->> 'sectionId')::int IN (SELECT section_id FROM my_section))
   OR EXISTS (SELECT 1 FROM my_assessment a WHERE a.deck_id = d.deck_id
                 OR EXISTS (SELECT 1 FROM question q WHERE q.assessment_id = a.assessment_id AND q.card_id = c.card_id)))`;

/** Name of the person behind an app_user alias, or NULL when they chose not to show it (RF-55). */
export const publicName = (alias: string) =>
  `CASE WHEN ${alias}.show_name_publicly THEN NULLIF(concat_ws(' ', ${alias}.first_names, ${alias}.last_names), '') END`;
