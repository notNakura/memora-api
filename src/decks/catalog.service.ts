// Read side of the decks (screens 17 and 18, RF-29, CU-21): catalog and detail of what the caller can see in the
// active institution. Names follow each person's privacy preference (RF-55), also when searching.
import type { Pool } from 'pg';
import type { InstitutionScope } from '../scoping/index.js';
import { deckNotVisible } from './decks.service.js';
import type { CatalogQuery, NewDeck, Zone } from './validation.js';
import { publicName, VISIBLE_DECKS } from './visibility.js';

type Actor = { userId: number; scope: InstitutionScope };

export type DeckSummary = {
  deckId: number;
  name: string;
  description: string | null;
  visibility: NewDeck['visibility'];
  subject: { subjectId: number; name: string };
  /** Null when the author chose not to show it. */
  authorName: string | null;
  isOwn: boolean;
  /** Active cards only. */
  cardCount: number;
  /** Some teacher endorsed it. Pending and rejected requests are not shown here. */
  isEndorsed: boolean;
};

export type DeckDetail = DeckSummary & {
  sourceDeckId: number | null;
  /** Teacher of the latest endorsement; null without one or when they chose not to show their name. */
  endorsedBy: string | null;
  /** In order; cards without a unit come last, in an entry with null unitId, number and name. */
  units: { unitId: number | null; number: number | null; name: string | null; cardCount: number }[];
  preview: { cardId: number; type: string; front: string; back: string; imageId: string | null; zones: Zone[] }[];
};

const PREVIEW_CARDS = 3;

/** Lower case without accents, the same on both sides of the search. */
const plain = (sql: string) => `translate(lower(${sql}), 'áéíóúüñÁÉÍÓÚÜÑ', 'aeiouunaeiouun')`;

/** Columns of DeckSummary over the aliases of DECK_FROM. */
export const SUMMARY = `d.deck_id AS "deckId", d.name, d.description, d.visibility,
  jsonb_build_object('subjectId', su.subject_id, 'name', su.name) AS subject,
  ${publicName('u')} AS "authorName", d.author_id = $1 AS "isOwn",
  (SELECT count(*)::int FROM card c WHERE c.deck_id = d.deck_id AND c.is_active) AS "cardCount",
  EXISTS (SELECT 1 FROM deck_endorsement e WHERE e.deck_id = d.deck_id AND e.status = 'approved') AS "isEndorsed"`;

/** $1 = caller, $2 = active institution. */
export const DECK_FROM = `FROM deck d
  JOIN subject su ON su.subject_id = d.subject_id
  JOIN area a ON a.area_id = su.area_id AND a.institution_id = $2
  JOIN app_user u ON u.user_id = d.author_id`;

export function createCatalogService(pool: Pool) {
  return {
    /** Newest first. The cursor is a deck id, so new or deleted decks never repeat or skip rows between pages. */
    async list({ userId, scope }: Actor, { q, before, limit }: CatalogQuery) {
      const { rows } = await pool.query<DeckSummary>(
        `${VISIBLE_DECKS},
         page AS (
           SELECT d.deck_id ${DECK_FROM}
            WHERE d.deck_id IN (SELECT deck_id FROM visible_deck)
              AND ($3::int IS NULL OR d.deck_id < $3)
              AND ($4::text IS NULL
                   OR strpos(${plain(`concat_ws(' ', d.name, d.description, su.name, ${publicName('u')})`)}, ${plain('$4')}) > 0)
            ORDER BY d.deck_id DESC LIMIT $5
         )
         SELECT ${SUMMARY} ${DECK_FROM} WHERE d.deck_id IN (SELECT deck_id FROM page) ORDER BY d.deck_id DESC`,
        [userId, scope.institutionId, before ?? null, q || null, limit + 1],
      );
      const decks = rows.slice(0, limit);
      return { decks, nextBefore: rows.length > limit ? decks[limit - 1].deckId : null };
    },

    async detail({ userId, scope }: Actor, deckId: number): Promise<DeckDetail> {
      // One statement, so the counts, the units and the preview come from the same moment.
      const { rows } = await pool.query<DeckDetail>(
        `${VISIBLE_DECKS}
         SELECT ${SUMMARY}, d.source_deck_id AS "sourceDeckId",
                (SELECT ${publicName('t')} FROM deck_endorsement e JOIN app_user t ON t.user_id = e.teacher_id
                  WHERE e.deck_id = d.deck_id AND e.status = 'approved'
                  ORDER BY e.reviewed_at DESC, e.section_id LIMIT 1) AS "endorsedBy",
                COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY x.number NULLS LAST) FROM (
                  SELECT un.unit_id AS "unitId", un.number, un.name, count(*)::int AS "cardCount"
                    FROM card c LEFT JOIN unit un ON un.unit_id = c.unit_id
                   WHERE c.deck_id = d.deck_id AND c.is_active GROUP BY un.unit_id) x), '[]') AS units,
                COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY x."cardId") FROM (
                  SELECT c.card_id AS "cardId", c.type, c.front, c.back, c.image_id AS "imageId",
                         COALESCE(c.image_zones, '[]') AS zones FROM card c
                   WHERE c.deck_id = d.deck_id AND c.is_active ORDER BY c.card_id LIMIT ${PREVIEW_CARDS}) x), '[]') AS preview
           ${DECK_FROM} WHERE d.deck_id = $3 AND d.deck_id IN (SELECT deck_id FROM visible_deck)`,
        [userId, scope.institutionId, deckId],
      );
      if (!rows[0]) throw deckNotVisible();
      return rows[0];
    },
  };
}
