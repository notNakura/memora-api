// Which images are in use, how many a person may have and when they are deleted. A card points to its image with a foreign
// key, so PostgreSQL itself refuses to delete one that a card uses, whoever uploaded it: copies of a deck, the versions
// that a question keeps and the original share it.
import type { Pool, PoolClient } from 'pg';
import { withTransaction } from '../db.js';
import { ApiError } from '../http/errors.js';

/** An upload waits this long for its card. */
const UNUSED_HOURS = 24;
/** Together, the images of the decks of a person, in all their institutions. */
export const PERSON_MEGABYTES = 100;
/** Different ones: whoever studies the deck downloads them all. */
export const MAX_DECK_IMAGES = 50;

const RECENT = `uploaded_at > LOCALTIMESTAMP - INTERVAL '${UNUSED_HOURS} hours'`;

/** One at a time, so two uploads together do not go over the limit. Lock the deck before, never after. */
export const lockQuota = (client: PoolClient, userId: number) =>
  client.query(`SELECT pg_advisory_xact_lock(hashtext('card_image'), $1)`, [userId]);

/**
 * Call it after lockQuota and the change it has to allow. The images of their decks count, whoever uploaded them: when
 * the author of a copied deck deletes it, the image stays because of the copy. Also what they uploaded in the last day.
 */
export async function assertQuota(client: PoolClient, userId: number) {
  const { rows } = await client.query<{ exceeded: boolean }>(
    `SELECT sum(octet_length(i.data)) > $2 AS exceeded FROM card_image i
      WHERE (i.owner_id = $1 AND i.${RECENT}) OR i.image_id IN (
        SELECT c.image_id FROM card c JOIN deck d ON d.deck_id = c.deck_id
         WHERE d.author_id = $1 AND NOT d.is_deleted AND c.is_active AND c.image_id IS NOT NULL)`,
    [userId, PERSON_MEGABYTES * 1024 * 1024],
  );
  if (!rows[0].exceeded) return;
  const message = `Tus mazos pueden tener hasta ${PERSON_MEGABYTES} MB de imágenes en total. Elimina tarjetas de imagen que ya no uses.`;
  throw new ApiError(409, 'IMAGE_QUOTA', message);
}

/**
 * Call it after a change that may have taken these images out of the decks of their author, with the deck locked: those that
 * are in none stop counting as recent uploads, so the space is free at once. The cleanup deletes them.
 */
export async function freeSpace(client: PoolClient, userId: number, imageIds: string[]) {
  if (!imageIds.length) return;
  await lockQuota(client, userId); // first, as an upload does: the same image may be arriving again
  await client.query(
    `UPDATE card_image i SET uploaded_at = LOCALTIMESTAMP - INTERVAL '${UNUSED_HOURS} hours'
      WHERE i.image_id = ANY($2) AND i.owner_id = $1 AND i.${RECENT} AND NOT EXISTS (
        SELECT 1 FROM card c JOIN deck d ON d.deck_id = c.deck_id
         WHERE c.image_id = i.image_id AND c.is_active AND d.author_id = $1 AND NOT d.is_deleted)`,
    [userId, imageIds],
  );
}

/** Call it after saving the cards of a deck, locked before: its own limit and the one of its author. */
export async function assertImageLimits(client: PoolClient, userId: number, deckId: number) {
  const { rows } = await client.query<{ images: number }>(
    'SELECT count(DISTINCT image_id)::int AS images FROM card WHERE deck_id = $1 AND is_active',
    [deckId],
  );
  if (!rows[0].images) return;
  if (rows[0].images > MAX_DECK_IMAGES) {
    throw new ApiError(409, 'DECK_IMAGES', `Un mazo puede tener hasta ${MAX_DECK_IMAGES} imágenes distintas.`);
  }
  await lockQuota(client, userId);
  await assertQuota(client, userId);
}

/**
 * Cards that will not be shown again: those their author deleted, alone or with the deck, and the copies whose question is
 * gone. Not the ones a question or a plan still asks, nor those the moderation hid, which may come back.
 */
const RELEASE = `UPDATE card c SET image_id = NULL FROM deck d
  WHERE d.deck_id = c.deck_id AND c.image_id IS NOT NULL
    AND (d.is_deleted OR (NOT c.is_active AND (
      SELECT l.action FROM audit_log l WHERE l.table_name = 'card' AND l.record_id = c.card_id::text
         AND l.action IN ('card_hidden', 'card_deleted') ORDER BY l.audit_id DESC LIMIT 1) IS DISTINCT FROM 'card_hidden'))
    AND NOT EXISTS (SELECT 1 FROM question q WHERE q.card_id = c.card_id)
    AND NOT EXISTS (SELECT 1 FROM plan_card p WHERE p.card_id = c.card_id)`;

const UNUSED = `NOT EXISTS (SELECT 1 FROM card c WHERE c.image_id = i.image_id) AND NOT i.${RECENT}`;

/** Deletes the images that no card uses, except recent uploads. Returns how many. */
export async function deleteUnusedImages(pool: Pool): Promise<number> {
  await pool.query(RELEASE);
  return withTransaction(pool, async (client) => {
    // Whoever is about to use one holds its row (FOR KEY SHARE) and it is skipped. Once locked nobody else can take it, and
    // the second query sees the cards saved while the first one was looking.
    const { rows } = await client.query<{ image_id: string }>(
      `SELECT i.image_id FROM card_image i WHERE ${UNUSED} FOR UPDATE SKIP LOCKED`,
    );
    const { rowCount } = await client.query(`DELETE FROM card_image i WHERE i.image_id = ANY($1) AND ${UNUSED}`, [
      rows.map((r) => r.image_id),
    ]);
    return rowCount ?? 0;
  });
}
