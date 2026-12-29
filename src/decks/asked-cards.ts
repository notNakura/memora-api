// What an assessment asked never changes (RF-19), but its author may go on correcting the card. When a card that somebody
// may have answered is edited, the question keeps an inactive copy of it as it was, with the same option ids, so answers
// given without connection still match. The card itself keeps its id, and with it the progress of the students.
// Almost every card is in the diagnostic of its deck: when nothing else asked it, the options stay with the card, as in any
// other edit, and the copy gets new ones. The log keeps which is which, for the phones that were answering offline.
import type { PoolClient } from 'pg';
import { audit } from '../audit/audit.js';

/** SQL condition over a card alias: it is one of these copies. */
export const isAskedCopy = (alias: string) => `EXISTS (SELECT 1 FROM audit_log l
  WHERE l.table_name = 'card' AND l.action = 'card_kept' AND l.record_id = ${alias}.card_id::text)`;

/** SQL over a question alias: the card the student goes on reviewing, which is not the copy the question may point to. */
export const reviewedCard = (alias: string) => `COALESCE((SELECT (l.new_value::jsonb ->> 'cardId')::int FROM audit_log l
  WHERE l.table_name = 'card' AND l.action = 'card_kept' AND l.record_id = ${alias}.card_id::text), ${alias}.card_id)`;

/** SQL over a question alias: the id its card has now for the option `option`, which may be from before the copy. */
export const keptOption = (alias: string, option: string) => `COALESCE((SELECT (l.new_value::jsonb -> 'options' ->> ${option}::int::text)::int
  FROM audit_log l WHERE l.table_name = 'card' AND l.action = 'card_kept' AND l.record_id = ${alias}.card_id::text), ${option}::int)`;

/** $1 = cards. The questions about them of the assessments that already opened or have attempts, and of every diagnostic. */
const ASKED = `SELECT q.question_id, q.card_id, a.type FROM question q JOIN assessment a ON a.assessment_id = q.assessment_id
  WHERE q.card_id = ANY($1) AND (a.status <> 'draft' OR a.type = 'diagnostic')
    AND (a.opens_at IS NULL OR a.opens_at <= now() AT TIME ZONE 'UTC'
      OR EXISTS (SELECT 1 FROM attempt t WHERE t.assessment_id = a.assessment_id))`;

/** Copies the options of a card to another one. Returns the new id of each one. */
async function copyOptions(client: PoolClient, fromCardId: number, toCardId: number): Promise<Record<string, number>> {
  const { rows } = await client.query<{ ids: Record<string, number> | null }>(
    `WITH pair AS (
       SELECT o.*, nextval(pg_get_serial_sequence('card_option', 'option_id'))::int AS new_id
         FROM (SELECT * FROM card_option WHERE card_id = $1 ORDER BY option_id) o
     ), added AS (
       INSERT INTO card_option (option_id, card_id, text, is_correct) SELECT new_id, $2, text, is_correct FROM pair
     )
     SELECT jsonb_object_agg(option_id, new_id) AS ids FROM pair`,
    [fromCardId, toCardId],
  );
  return rows[0].ids ?? {};
}

/**
 * Call it before editing these cards of a locked deck. Returns the ones asked in an assessment of a teacher: their options
 * stayed with the copy, so they have none until the edit writes the new ones.
 */
export async function keepAskedCards(
  client: PoolClient,
  actor: { userId: number; institutionId: number | null },
  cardIds: number[],
): Promise<Set<number>> {
  const { rows } = await client.query<{ question_id: number; card_id: number; type: 'diagnostic' | 'teacher' }>(ASKED, [cardIds]);
  const asked = new Set(rows.filter((r) => r.type === 'teacher').map((r) => r.card_id));
  for (const cardId of new Set(rows.map((r) => r.card_id))) {
    const { rows: copy } = await client.query<{ card_id: number }>(
      `INSERT INTO card (deck_id, unit_id, type, front, back, image_id, image_zones, version, is_active, updated_at)
       SELECT deck_id, unit_id, type, front, back, image_id, image_zones, version, FALSE, updated_at FROM card WHERE card_id = $1
       RETURNING card_id`,
      [cardId],
    );
    const copyId = copy[0].card_id;
    const newValue: { cardId: number; options?: Record<string, number> } = { cardId };
    if (asked.has(cardId)) await client.query('UPDATE card_option SET card_id = $2 WHERE card_id = $1', [cardId, copyId]);
    else newValue.options = await copyOptions(client, cardId, copyId);
    const questionIds = rows.filter((r) => r.card_id === cardId).map((r) => r.question_id);
    // It waits for the answers being saved (addAnswer), and the next statement sees them.
    await client.query('UPDATE question SET card_id = $2 WHERE question_id = ANY($1)', [questionIds, copyId]);
    if (newValue.options) {
      // What was already answered goes with its question: the edit may delete options of the card.
      await client.query(
        `UPDATE answer a SET selected_option_id = o.value::int FROM jsonb_each_text($2) o
          WHERE a.question_id = ANY($1) AND a.selected_option_id = o.key::int`,
        [questionIds, JSON.stringify(newValue.options)],
      );
    }
    await audit(client, { ...actor, action: 'card_kept', tableName: 'card', recordId: copyId, newValue });
  }
  return asked;
}
