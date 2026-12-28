// What an assessment asked never changes (RF-19), but its author may go on correcting the card. When a card that somebody
// may have answered is edited, the question keeps an inactive copy of it as it was, with the same option ids, so answers
// given without connection still match. The card itself keeps its id, and with it the progress of the students.
import type { PoolClient } from 'pg';
import { audit } from '../audit/audit.js';

/** SQL condition over a card alias: it is one of these copies. */
export const isAskedCopy = (alias: string) => `EXISTS (SELECT 1 FROM audit_log l
  WHERE l.table_name = 'card' AND l.action = 'card_kept' AND l.record_id = ${alias}.card_id::text)`;

/** SQL over a question alias: the card the student goes on reviewing, which is not the copy the question may point to. */
export const reviewedCard = (alias: string) => `COALESCE((SELECT (l.new_value::jsonb ->> 'cardId')::int FROM audit_log l
  WHERE l.table_name = 'card' AND l.action = 'card_kept' AND l.record_id = ${alias}.card_id::text), ${alias}.card_id)`;

/** $1 = cards. The questions about them of the assessments that already opened or have attempts. */
const ASKED = `SELECT q.question_id, q.card_id FROM question q JOIN assessment a ON a.assessment_id = q.assessment_id
  WHERE q.card_id = ANY($1) AND a.status <> 'draft'
    AND (a.opens_at IS NULL OR a.opens_at <= now() AT TIME ZONE 'UTC'
      OR EXISTS (SELECT 1 FROM attempt t WHERE t.assessment_id = a.assessment_id))`;

/**
 * Call it before editing these cards of a locked deck. Returns the ones that were asked: their options stayed with the
 * copy, so they have none until the edit writes the new ones.
 */
export async function keepAskedCards(
  client: PoolClient,
  actor: { userId: number; institutionId: number },
  cardIds: number[],
): Promise<Set<number>> {
  const { rows } = await client.query<{ question_id: number; card_id: number }>(ASKED, [cardIds]);
  const asked = new Set(rows.map((r) => r.card_id));
  for (const cardId of asked) {
    const { rows: copy } = await client.query<{ card_id: number }>(
      `INSERT INTO card (deck_id, unit_id, type, front, back, image_id, image_zones, version, is_active, updated_at)
       SELECT deck_id, unit_id, type, front, back, image_id, image_zones, version, FALSE, updated_at FROM card WHERE card_id = $1
       RETURNING card_id`,
      [cardId],
    );
    const copyId = copy[0].card_id;
    await client.query('UPDATE card_option SET card_id = $2 WHERE card_id = $1', [cardId, copyId]);
    await client.query('UPDATE question SET card_id = $2 WHERE question_id = ANY($1)', [
      rows.filter((r) => r.card_id === cardId).map((r) => r.question_id),
      copyId,
    ]);
    await audit(client, { ...actor, action: 'card_kept', tableName: 'card', recordId: copyId, newValue: { cardId } });
  }
  return asked;
}
