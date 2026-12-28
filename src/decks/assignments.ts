// A deck assigned to an active section is always shared, so its students receive it. While the section is archived its
// author may make it private; when the section comes back, so do its decks.
import type { PoolClient } from 'pg';
import { audit } from '../audit/audit.js';
import { visibilityChanged } from './endorsements.js';

/** Before locking the section: every write locks the deck first, so its author cannot make it private halfway. */
export const lockAssignedDecks = (client: PoolClient, sectionId: number) =>
  client.query(
    `SELECT 1 FROM deck WHERE deck_id IN (SELECT deck_id FROM deck_assignment WHERE section_id = $1)
      ORDER BY deck_id FOR UPDATE`,
    [sectionId],
  );

/** Call it in the transaction that restores the section, after lockAssignedDecks(). Deleted decks do not come back. */
export async function shareAssignedDecks(
  client: PoolClient,
  actor: { userId: number; institutionId: number },
  sectionId: number,
) {
  const { rows } = await client.query<{ deckId: number; name: string }>(
    `UPDATE deck SET visibility = 'section', updated_at = LOCALTIMESTAMP
      WHERE visibility = 'private' AND NOT is_deleted
        AND deck_id IN (SELECT deck_id FROM deck_assignment WHERE section_id = $1)
     RETURNING deck_id AS "deckId", name`,
    [sectionId],
  );
  for (const { deckId, name } of rows) {
    await visibilityChanged(client, deckId, 'private', 'section');
    await audit(client, {
      ...actor,
      action: 'deck_visibility_changed',
      tableName: 'deck',
      recordId: deckId,
      oldValue: { visibility: 'private' },
      newValue: { visibility: 'section', name, restoredSectionId: sectionId },
    });
  }
}
