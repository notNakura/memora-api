// Which units of a subject are locked for a student (docs/05_logica_fsrs.md, "Cola del día", rules 5 and 6). It is a copy of
// the phone's rule (memora-app: src/services/review/queueOrder.ts and dailyQueue.ts) and must stay the same.
import type { Pool, PoolClient } from 'pg';
import { INSTITUTION_SCOPE } from './pull.js';

/** Share of a unit's cards that must be mastered to open the next one. */
const UNIT_MASTERY = 0.8;

/**
 * Starts from the decks /sync/pull sends to the student ($1) and keeps the ones their queue takes cards from: their own, and
 * those added or assigned that are not hidden. Personal decks have no subject, so they never count.
 */
const STUDIED_UNITS = `${INSTITUTION_SCOPE}
SELECT u.unit_id, COUNT(*)::int AS total, COUNT(*) FILTER (WHERE cs.status = 'mastered')::int AS mastered,
       EXISTS (SELECT 1 FROM unit_unlock x WHERE x.student_id = $1 AND x.unit_id = u.unit_id) AS unlocked
  FROM deck d
  JOIN card c ON c.deck_id = d.deck_id AND c.is_active
  JOIN unit u ON u.unit_id = c.unit_id
  LEFT JOIN card_state cs ON cs.card_id = c.card_id AND cs.student_id = $1
 WHERE d.subject_id = $2 AND NOT d.is_deleted AND d.deck_id IN (SELECT deck_id FROM all_deck)
   AND (d.author_id = $1 OR (NOT d.is_hidden AND (
     EXISTS (SELECT 1 FROM deck_subscription s WHERE s.deck_id = d.deck_id AND s.student_id = $1)
     OR EXISTS (SELECT 1 FROM deck_assignment a JOIN enrollment e ON e.section_id = a.section_id
                 WHERE a.deck_id = d.deck_id AND e.student_id = $1 AND e.status = 'active'))))
 GROUP BY u.unit_id
 ORDER BY u.number`;

/**
 * Units whose previous one with cards is not mastered, without a unit_unlock. It says nothing about which decks count: the
 * teacher must not learn what the student keeps to themselves.
 */
export async function lockedUnitIds(db: Pool | PoolClient, studentId: number, subjectId: number): Promise<Set<number>> {
  const { rows } = await db.query<{ unit_id: number; total: number; mastered: number; unlocked: boolean }>(STUDIED_UNITS, [
    studentId,
    subjectId,
  ]);
  return new Set(
    rows
      .filter((unit, i) => i > 0 && !unit.unlocked && rows[i - 1].mastered / rows[i - 1].total < UNIT_MASTERY)
      .map((unit) => unit.unit_id),
  );
}
