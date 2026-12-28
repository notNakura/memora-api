import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { MODERATED_BY_CALLER } from '../admin/moderation.service.js';
import { withTransaction } from '../db.js';
import { ApiError } from '../http/errors.js';
import { SCOPE } from '../sync/pull.js';
import { type CleanImage, sanitizeImage } from './sanitize.js';
import { assertQuota, lockQuota } from './usage.js';

export type UploadedImage = Omit<CleanImage, 'data'> & { imageId: string; byteSize: number };

/**
 * SQL condition over the card_image alias `i`, after SCOPE ($1 = caller): some card shows it to them, in a deck they can
 * see or in an assessment of theirs. A deleted or hidden card does not, unless a question of theirs still asks it.
 */
const SHOWN_TO_CALLER = `EXISTS (SELECT 1 FROM card c WHERE c.image_id = i.image_id AND (
    (c.is_active AND (c.deck_id IN (SELECT deck_id FROM visible_deck) OR c.deck_id IN (SELECT deck_id FROM all_deck)))
    OR c.card_id IN (SELECT card_id FROM question WHERE assessment_id IN (SELECT assessment_id FROM my_assessment))))`;

/**
 * Which of these images the caller may put in a card: the ones they uploaded and the ones they can see. They cannot be
 * deleted until the transaction ends. The answer does not tell a missing one from another person's.
 */
export async function lockUsableImages(client: PoolClient, userId: number, imageIds: string[]): Promise<Set<string>> {
  if (!imageIds.length) return new Set();
  const { rows } = await client.query<{ image_id: string }>(
    `${SCOPE} SELECT i.image_id FROM card_image i
      WHERE i.image_id = ANY($2) AND (i.owner_id = $1 OR ${SHOWN_TO_CALLER}) FOR KEY SHARE OF i`,
    [userId, imageIds],
  );
  return new Set(rows.map((r) => r.image_id));
}

export function createImagesService(pool: Pool) {
  return {
    /** The same image again gives the one already saved, so a retry does not spend the person's space. */
    async upload(userId: number, file: unknown): Promise<{ created: boolean; image: UploadedImage }> {
      const { data, ...image } = await sanitizeImage(file);
      const { image_id, created } = await withTransaction(pool, async (client) => {
        await lockQuota(client, userId);
        const { rows } = await client.query<{ image_id: string; created: boolean }>(
          `INSERT INTO card_image (owner_id, mime_type, width, height, sha256, data) VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (owner_id, sha256) DO UPDATE SET uploaded_at = LOCALTIMESTAMP
           RETURNING image_id, xmax = 0 AS created`,
          [userId, image.mimeType, image.width, image.height, createHash('sha256').update(data).digest(), data],
        );
        await assertQuota(client, userId);
        return rows[0];
      });
      return { created, image: { imageId: image_id, ...image, byteSize: data.length } };
    },

    /** Who uploaded it sees it until a card uses it; from then on it follows the decks. Also who moderates the card. */
    async download(userId: number, imageId: string): Promise<{ mimeType: string; data: Buffer }> {
      const { rows } = await pool.query<{ mimeType: string; data: Buffer }>(
        `${SCOPE} SELECT i.mime_type AS "mimeType", i.data FROM card_image i WHERE i.image_id = $2 AND (${SHOWN_TO_CALLER} OR ${MODERATED_BY_CALLER}
           OR (i.owner_id = $1 AND NOT EXISTS (SELECT 1 FROM card c WHERE c.image_id = i.image_id)))`,
        [userId, imageId],
      );
      if (!rows[0]) throw imageNotFound();
      return rows[0];
    },
  };
}

/** Same answer for a missing image and one the caller cannot see. */
export const imageNotFound = () => new ApiError(404, 'IMAGE_NOT_FOUND', 'No encontramos esa imagen.');
