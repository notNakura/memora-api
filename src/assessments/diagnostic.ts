// The diagnostic of a deck (RF-10, CU-09): what whoever never studied it is asked when they start, so what they already
// know does not begin from zero. The server makes it with the deck, without asking its author. A sample never changes: a
// phone may be answering it offline. When a card of it is corrected or deleted the deck gets a new one, and the old one is
// closed: only who started it still receives it (my_assessment in src/sync/pull.ts), and its attempts are still accepted
// until more people can see the deck (visibilityChanged in src/decks/endorsements.ts).
import type { Pool, PoolClient } from 'pg';
import { withTransaction } from '../db.js';
import { completeDeckOptions } from '../decks/options.js';
import { answerableCards, insertQuestions, spreadByUnit } from './assessments.service.js';

/** With fewer cards the deck is started without a diagnostic. */
export const MIN_QUESTIONS = 5;
export const MAX_QUESTIONS = 10;

const CURRENT = `type = 'diagnostic' AND status = 'published'`;
const unitCount = (cards: { unitId: number | null }[]) => new Set(cards.map((c) => c.unitId)).size;

/**
 * Leaves the deck with a sample of its cards as they are now, or without one if they are not enough. Call it after any
 * change of the cards, with the deck locked. The one it has stays while its cards are intact and it could not be larger
 * nor reach more units.
 */
export async function refreshDiagnostic(client: PoolClient, deckId: number) {
  const cards = await answerableCards(client, deckId);
  const size = cards.length < MIN_QUESTIONS ? 0 : Math.min(MAX_QUESTIONS, cards.length);
  const { rows } = await client.query<{ card_id: number }>(
    `SELECT card_id FROM question WHERE assessment_id IN (SELECT assessment_id FROM assessment WHERE deck_id = $1 AND ${CURRENT})`,
    [deckId],
  );
  // The question about a corrected card points to the copy of how it was, which is not one of `cards`.
  const intact = cards.filter((c) => rows.some((r) => r.card_id === c.cardId));
  if (rows.length === size && intact.length === size && unitCount(intact) >= Math.min(size, unitCount(cards))) return;

  await client.query(`UPDATE assessment SET status = 'closed' WHERE deck_id = $1 AND ${CURRENT}`, [deckId]);
  if (!size) return;
  const { rows: created } = await client.query<{ assessment_id: number }>(
    `INSERT INTO assessment (deck_id, type, status, title, updates_cards, show_grade, creates_plan, allows_retake)
     VALUES ($1, 'diagnostic', 'published', 'Evaluación diagnóstica', TRUE, FALSE, FALSE, FALSE) RETURNING assessment_id`,
    [deckId],
  );
  await insertQuestions(client, created[0].assessment_id, spreadByUnit(cards, size).map((c) => c.cardId));
}

/** For the decks saved before this rule: the server runs it when it starts and once a day. Returns how many it made. */
export async function createMissingDiagnostics(pool: Pool): Promise<number> {
  const missing = `NOT d.is_deleted AND NOT EXISTS (SELECT 1 FROM assessment WHERE deck_id = d.deck_id AND ${CURRENT})`;
  const { rows: decks } = await pool.query<{ deck_id: number }>(
    `SELECT d.deck_id FROM deck d WHERE ${missing} AND ${MIN_QUESTIONS} <= (
       SELECT count(*) FROM card c WHERE c.deck_id = d.deck_id AND c.is_active AND c.type IN ('basic', 'cloze'))
      ORDER BY d.deck_id`,
  );
  let count = 0;
  for (const { deck_id: deckId } of decks) {
    count += await withTransaction(pool, async (client) => {
      const { rowCount } = await client.query('SELECT 1 FROM deck WHERE deck_id = $1 AND NOT is_deleted FOR UPDATE', [deckId]);
      if (!rowCount) return 0;
      await completeDeckOptions(client, deckId);
      await refreshDiagnostic(client, deckId);
      const { rowCount: made } = await client.query(`SELECT 1 FROM assessment WHERE deck_id = $1 AND ${CURRENT}`, [deckId]);
      return made ?? 0;
    });
  }
  return count;
}
