// Badges (RF-22, CU-15): each one is awarded once and never taken away. The rules, which the phone also follows, are in
// memora-app/docs/05_logica_fsrs.md, "Insignias". They look at what is stored now, so whoever already met one before it
// existed gets it on their next sync.
import type { Pool, PoolClient } from 'pg';
import { VISIBLE_DECKS } from '../decks/visibility.js';
import { MASTERED_STABILITY_DAYS } from '../sync/fsrs.js';

const STREAK_DAYS = 7;

/** db/schema.sql already brings the first two; a database created with it gets the rest when the server starts. */
const CATALOG = [
  { code: 'UNIT_MASTERED', name: 'Unidad dominada', description: 'Todas las tarjetas de una unidad en estado Dominada' },
  { code: 'STREAK_7', name: 'Siete días', description: 'Repasó siete días seguidos' },
  { code: 'FIRST_CHALLENGE', name: 'Primer reto superado', description: 'Confirmó todas las tarjetas de un Reto de dominio' },
];

export async function addMissingBadges(pool: Pool) {
  await pool.query(
    `INSERT INTO badge (code, name, description)
     SELECT code, name, description FROM jsonb_to_recordset($1) AS x (code text, name text, description text)
     ON CONFLICT (code) DO NOTHING`,
    [JSON.stringify(CATALOG)],
  );
}

/**
 * What the person $1 studies, the same decks as the daily queue of the phone: own, added or assigned to a section where
 * they are enrolled, while they can see them and the institution is not suspended. Personal decks are left out because
 * this only serves to count units, and they have none.
 */
const STUDIED_DECKS = `${VISIBLE_DECKS},
studied_deck AS (
  SELECT d.deck_id FROM deck d
    JOIN subject s ON s.subject_id = d.subject_id
    JOIN area a ON a.area_id = s.area_id
    JOIN institution i ON i.institution_id = a.institution_id AND i.status = 'active'
   WHERE d.deck_id IN (SELECT deck_id FROM visible_deck)
     AND (d.author_id = $1
       OR d.deck_id IN (SELECT deck_id FROM deck_subscription WHERE student_id = $1)
       OR d.deck_id IN (SELECT x.deck_id FROM deck_assignment x
                          JOIN enrollment e ON e.section_id = x.section_id AND e.student_id = $1 AND e.status = 'active'))
)`;

/**
 * What the person $1 has earned and does not have yet. A unit counts its active cards in all the decks they study; the
 * copies that the questions keep are inactive.
 */
const AWARD = `${STUDIED_DECKS}
INSERT INTO user_badge (student_id, badge_id)
SELECT $1, b.badge_id FROM badge b
 WHERE NOT EXISTS (SELECT 1 FROM user_badge u WHERE u.student_id = $1 AND u.badge_id = b.badge_id)
   AND CASE b.code
     WHEN 'STREAK_7' THEN EXISTS (SELECT 1 FROM streak WHERE student_id = $1 AND best_streak >= ${STREAK_DAYS})
     WHEN 'UNIT_MASTERED' THEN EXISTS (
       SELECT 1 FROM card c LEFT JOIN card_state s ON s.card_id = c.card_id AND s.student_id = $1
        WHERE c.is_active AND c.unit_id IS NOT NULL AND c.deck_id IN (SELECT deck_id FROM studied_deck)
        GROUP BY c.unit_id HAVING bool_and(s.status IS NOT DISTINCT FROM 'mastered'))
     WHEN 'FIRST_CHALLENGE' THEN EXISTS (
       SELECT 1 FROM challenge h JOIN challenge_card x ON x.challenge_id = h.challenge_id JOIN card c ON c.card_id = x.card_id
        WHERE h.student_id = $1 AND h.finished_at IS NOT NULL
        GROUP BY h.challenge_id HAVING bool_and(x.confirmed AND c.deck_id IN (SELECT deck_id FROM visible_deck)))
     ELSE FALSE END
 ORDER BY b.badge_id
ON CONFLICT DO NOTHING`;

/** Safe to call at any moment and from several requests at once: the key of user_badge admits each badge once. */
export async function awardBadges(db: Pool | PoolClient, userId: number) {
  await db.query(AWARD, [userId]);
}

type BatchChange = { table: string; payload: Record<string, unknown> };

/**
 * Which changes of a batch can undo a mastered unit whose badge is still to be earned: an assessment, a deck added or
 * removed, or the failure of a card. What came before them is settled first, so a badge does not depend on how the phone
 * groups its changes. `known`: cards of the batch that exist.
 */
export function unitGuard(client: PoolClient, userId: number, changes: BatchChange[], known: Set<number>) {
  const isFailure = ({ table, payload }: BatchChange) =>
    table === 'review_log' && payload.rating === 1 && payload.source !== 'practice' && known.has(payload.card_id as number);
  const cardsOf = (some: BatchChange[]) => [...new Set(some.map((c) => c.payload.card_id as number).filter((id) => known.has(id)))];
  const strong = changes.filter(({ payload }) => {
    const stability = payload.new_stability ?? payload.stability;
    return typeof stability !== 'object' && Number(stability) > MASTERED_STABILITY_DAYS;
  });

  /** Failing cards of the units that this batch could master: every other card is strong already or becomes so in it. */
  const loadDecisive = async () => {
    const { rows } = await client.query<{ card_id: number }>(
      `${STUDIED_DECKS}, unit_in_reach AS (
         SELECT c.unit_id FROM card c LEFT JOIN card_state s ON s.card_id = c.card_id AND s.student_id = $1
          WHERE c.is_active AND c.unit_id IS NOT NULL AND c.deck_id IN (SELECT deck_id FROM studied_deck)
          GROUP BY c.unit_id HAVING bool_and(COALESCE(s.stability, 0) > ${MASTERED_STABILITY_DAYS} OR c.card_id = ANY($2)))
       SELECT card_id FROM card WHERE card_id = ANY($3) AND unit_id IN (SELECT unit_id FROM unit_in_reach)
          AND NOT EXISTS (SELECT 1 FROM user_badge JOIN badge USING (badge_id) WHERE student_id = $1 AND code = 'UNIT_MASTERED')`,
      [userId, cardsOf(strong), cardsOf(changes.filter(isFailure))],
    );
    return new Set(rows.map((r) => r.card_id));
  };
  let decisive: Set<number> | null = null;

  return async (change: BatchChange) => {
    if (change.table === 'deck_subscription') decisive = null; // the units have other cards from here on
    if (change.table === 'deck_subscription' || change.table === 'attempt') return true;
    if (!isFailure(change)) return false;
    decisive ??= await loadDecisive();
    return decisive.has(change.payload.card_id as number);
  };
}
