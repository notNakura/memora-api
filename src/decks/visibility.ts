// The only definition of "a deck this person can see" (RF-07, RNF-12), shared by the catalog, the copy, /sync/pull
// and /sync/push. Moderation (is_hidden) and deletion are part of it.

/**
 * CTEs with $1 = the caller. Every row hangs from the institutions where they have an active membership.
 * `visible_deck`: their own decks, and those of others that are not private when the whole institution sees them,
 * they are assigned to one of the caller's sections, or author and caller share a section of that subject.
 */
export const VISIBLE_DECKS = `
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
visible_deck AS (
  SELECT d.deck_id FROM deck d
  WHERE d.subject_id IN (SELECT subject_id FROM my_subject) AND NOT d.is_deleted
    AND (d.author_id = $1 OR (NOT d.is_hidden AND d.visibility <> 'private' AND (
      d.visibility = 'institution'
      OR d.deck_id IN (SELECT deck_id FROM deck_assignment WHERE section_id IN (SELECT section_id FROM my_section))
      OR EXISTS (
        SELECT 1 FROM section s
        WHERE s.subject_id = d.subject_id AND s.section_id IN (SELECT section_id FROM my_section)
          AND (s.teacher_id = d.author_id OR EXISTS (
            SELECT 1 FROM enrollment e
            WHERE e.section_id = s.section_id AND e.student_id = d.author_id AND e.status = 'active'))))))
)`;

/** Name of the person behind an app_user alias, or NULL when they chose not to show it (RF-55). */
export const publicName = (alias: string) =>
  `CASE WHEN ${alias}.show_name_publicly THEN NULLIF(concat_ws(' ', ${alias}.first_names, ${alias}.last_names), '') END`;
