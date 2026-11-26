// Conflict rule 1 (RNF-11): review_log only grows and card_state follows the reviews in chronological order.
// Until FSRS replay exists , the uploaded card_state is stored only when it belongs to the newest
// review known for that card. FSRS replay will replace this one function with a replay of review_log through FSRS.
import type { PoolClient } from 'pg';

export const CARD_STATE_COLUMNS = [
  'status',
  'stability',
  'difficulty',
  'format',
  'last_review_at',
  'due_at',
  'lapses',
  'avg_response_ms',
  'is_leech',
] as const;

export type CardStateOutcome = 'applied' | 'conflict';

/**
 * Stores `candidate` as the card_state of (studentId, cardId) when its last_review_at is not older than the
 * current state nor than the newest scheduling review in review_log; otherwise keeps the server state and
 * reports a conflict (the phone gets the winning state on its next pull).
 */
export async function recomputeCardState(
  client: PoolClient,
  studentId: number,
  cardId: number,
  candidate: Record<string, unknown>,
): Promise<CardStateOutcome> {
  const lastReviewAt = (candidate.last_review_at ?? null) as string | null;
  const { rows } = await client.query<{ wins: boolean }>(
    `SELECT CASE
              WHEN latest IS NULL THEN TRUE
              WHEN $3::timestamp IS NULL THEN FALSE
              ELSE $3::timestamp >= latest
            END AS wins
       FROM (SELECT GREATEST(
               (SELECT last_review_at FROM card_state WHERE student_id = $1 AND card_id = $2),
               (SELECT max(occurred_at) FROM review_log
                 WHERE student_id = $1 AND card_id = $2 AND source <> 'practice')) AS latest) l`,
    [studentId, cardId, lastReviewAt],
  );
  if (!rows[0].wins) return 'conflict';

  const columns = CARD_STATE_COLUMNS.filter((c) => c in candidate);
  const values = columns.map((c) => candidate[c] ?? null);
  const placeholders = columns.map((_, i) => `$${i + 3}`);
  const updates = columns.map((c) => `${c} = EXCLUDED.${c}`);
  await client.query(
    `INSERT INTO card_state (student_id, card_id${columns.map((c) => `, ${c}`).join('')})
     VALUES ($1, $2${placeholders.map((p) => `, ${p}`).join('')})
     ON CONFLICT (student_id, card_id) DO ${updates.length ? `UPDATE SET ${updates.join(', ')}` : 'NOTHING'}`,
    [studentId, cardId, ...values],
  );
  return 'applied';
}
