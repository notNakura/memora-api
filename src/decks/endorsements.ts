// Endorsement requests (RF-08, CU-05 5a): a student's deck shared with their sections waits for the teacher of each one.
// They follow the visibility of the deck, so every change of `deck.visibility` goes through visibilityChanged().
import type { Pool, PoolClient } from 'pg';
import type { NewDeck } from './validation.js';

/**
 * Creates the missing requests: one per section of the deck's subject where its author studies. `reopen` also sends
 * a rejected deck back to the teacher. Without `deckId` it covers every deck: the server runs it when it starts and
 * once a day, for the decks shared before this rule and for the authors who join a section later. Returns how many.
 */
export async function requestEndorsements(
  db: Pool | PoolClient,
  { deckId = null, reopen = false }: { deckId?: number | null; reopen?: boolean } = {},
): Promise<number> {
  const { rowCount } = await db.query(
    `INSERT INTO deck_endorsement (deck_id, section_id)
     SELECT d.deck_id, s.section_id
       FROM deck d
       JOIN section s ON s.subject_id = d.subject_id AND NOT s.is_archived AND s.teacher_id IS DISTINCT FROM d.author_id
       JOIN enrollment e ON e.section_id = s.section_id AND e.student_id = d.author_id AND e.status = 'active'
      WHERE d.visibility = 'section' AND NOT d.is_deleted AND ($1::int IS NULL OR d.deck_id = $1)
     ON CONFLICT (deck_id, section_id) DO UPDATE
        SET status = 'pending', teacher_id = NULL, reviewed_at = NULL, comment = NULL, requested_at = LOCALTIMESTAMP
      WHERE $2 AND deck_endorsement.status = 'rejected'`,
    [deckId, reopen],
  );
  return rowCount ?? 0;
}

const REACH: NewDeck['visibility'][] = ['private', 'section', 'institution'];

/**
 * Call it in the transaction that saved the new visibility, after any change of the cards. `before` is null for a new
 * deck. A private deck loses its endorsement, since its author can change it out of sight: the teacher reads it again when
 * it is shared. A rejection stays, with the comment that tells the author what to fix. When more people see the deck, its
 * old diagnostics no longer admit new attempts: they keep cards that were corrected or deleted before those people came.
 */
export async function visibilityChanged(
  client: PoolClient,
  deckId: number,
  before: NewDeck['visibility'] | null,
  after: NewDeck['visibility'],
) {
  if (after === 'section') await requestEndorsements(client, { deckId, reopen: before !== 'section' });
  if (before && REACH.indexOf(after) > REACH.indexOf(before)) {
    await client.query(`UPDATE assessment SET status = 'draft' WHERE deck_id = $1 AND type = 'diagnostic' AND status = 'closed'`, [deckId]);
  }
  if (after === 'private') {
    await client.query(`DELETE FROM deck_endorsement WHERE deck_id = $1 AND status <> 'rejected'`, [deckId]);
  }
}
