// The teacher and the decks of their sections: endorsement (CU-07, RF-08, RF-44) and assignment with an exam date
// (CU-08, RF-09, RF-14). What they can see comes from decks/visibility.ts; every write locks the deck first, so its
// author cannot change the visibility halfway.
import type { Pool, PoolClient } from 'pg';
import { audit } from '../audit/audit.js';
import { withTransaction } from '../db.js';
import { DECK_FROM, type DeckSummary, SUMMARY } from '../decks/catalog.service.js';
import { deckNotVisible } from '../decks/decks.service.js';
import { visibilityChanged } from '../decks/endorsements.js';
import type { Zone } from '../decks/validation.js';
import { VISIBLE_DECKS } from '../decks/visibility.js';
import { ApiError } from '../http/errors.js';
import { notifyEndorsement } from '../notices/notices.js';
import { type Actor, teacherSection } from './teacher.service.js';

export type Endorsement = {
  deckId: number;
  sectionId: number;
  status: 'approved' | 'rejected';
  comment: string | null;
  reviewedAt: string;
};
/** A card as the teacher reads it before endorsing or assigning its deck. */
export type DeckCard = {
  cardId: number;
  unit: { unitId: number; number: number; name: string } | null;
  type: string;
  front: string;
  back: string;
  /** Its image, at GET /images/:imageId. */
  imageId: string | null;
  zones: Zone[];
  options: { optionId: number; text: string; isCorrect: boolean }[];
};
export type Assignment = { deckId: number; sectionId: number; assignedAt: string; examDate: string | null };

const ASSIGNMENT = `deck_id AS "deckId", section_id AS "sectionId", to_jsonb(assigned_at) AS "assignedAt",
  to_char(exam_date, 'YYYY-MM-DD') AS "examDate"`;

const lockDeck = (client: PoolClient, deckId: number) =>
  client.query('SELECT 1 FROM deck WHERE deck_id = $1 FOR UPDATE', [deckId]);

/** A deck of the active institution that the caller can see. */
async function visibleDeck(client: PoolClient, { userId, institutionId }: Actor, deckId: number) {
  const { rows } = await client.query<{ name: string; visibility: DeckSummary['visibility']; isHidden: boolean }>(
    `${VISIBLE_DECKS} SELECT d.name, d.visibility, d.is_hidden AS "isHidden" ${DECK_FROM}
      WHERE d.deck_id = $3 AND d.deck_id IN (SELECT deck_id FROM visible_deck)`,
    [userId, institutionId, deckId],
  );
  if (!rows[0]) throw deckNotVisible();
  return rows[0];
}

export function createTeacherDecksService(pool: Pool) {
  return {
    /** Decks waiting for this teacher, oldest request first. */
    async pendingEndorsements(actor: Actor, sectionId: number) {
      await teacherSection(pool, actor.institutionId, actor.userId, sectionId);
      const { rows } = await pool.query<DeckSummary & { requestedAt: string }>(
        `${VISIBLE_DECKS} SELECT ${SUMMARY}, to_jsonb(r.requested_at) AS "requestedAt"
           ${DECK_FROM} JOIN deck_endorsement r ON r.deck_id = d.deck_id AND r.section_id = $3 AND r.status = 'pending'
          WHERE d.deck_id IN (SELECT deck_id FROM visible_deck) ORDER BY r.requested_at, d.deck_id`,
        [actor.userId, actor.institutionId, sectionId],
      );
      return rows.map(({ requestedAt, ...deck }) => ({ requestedAt, deck }));
    },

    /**
     * Every active card of a deck the caller can see, which are the ones they can endorse or assign, in the order of
     * the deck. The cursor is a card id, so an edit between two pages never repeats or skips cards.
     */
    async cards({ userId, institutionId }: Actor, deckId: number, { after, limit }: { after?: number; limit: number }) {
      const { rows } = await pool.query<{ cards: DeckCard[] }>(
        `${VISIBLE_DECKS}
         SELECT COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY x."cardId") FROM (
                  SELECT c.card_id AS "cardId", c.type, c.front, c.back, c.image_id AS "imageId",
                         COALESCE(c.image_zones, '[]') AS zones,
                         CASE WHEN un.unit_id IS NOT NULL THEN
                           jsonb_build_object('unitId', un.unit_id, 'number', un.number, 'name', un.name) END AS unit,
                         COALESCE((SELECT jsonb_agg(jsonb_build_object('optionId', o.option_id, 'text', o.text,
                                                                       'isCorrect', o.is_correct) ORDER BY o.option_id)
                                     FROM card_option o WHERE o.card_id = c.card_id), '[]') AS options
                    FROM card c LEFT JOIN unit un ON un.unit_id = c.unit_id
                   WHERE c.deck_id = d.deck_id AND c.is_active AND c.card_id > $4
                   ORDER BY c.card_id LIMIT $5) x), '[]') AS cards
           ${DECK_FROM} WHERE d.deck_id = $3 AND d.deck_id IN (SELECT deck_id FROM visible_deck)`,
        [userId, institutionId, deckId, after ?? 0, limit + 1],
      );
      if (!rows[0]) throw deckNotVisible();
      const cards = rows[0].cards.slice(0, limit);
      return { cards, nextAfter: rows[0].cards.length > limit ? cards[limit - 1].cardId : null };
    },

    /** Final for this request: a rejected deck comes back when its author shares it with the section again. */
    decideEndorsement: (
      actor: Actor,
      sectionId: number,
      deckId: number,
      status: Endorsement['status'],
      comment: string | null,
    ): Promise<Endorsement> =>
      withTransaction(pool, async (client) => {
        await lockDeck(client, deckId);
        await teacherSection(client, actor.institutionId, actor.userId, sectionId);
        const deck = await visibleDeck(client, actor, deckId);
        const { rows } = await client.query<Endorsement>(
          `UPDATE deck_endorsement SET status = $3, teacher_id = $4, reviewed_at = LOCALTIMESTAMP, comment = $5
            WHERE deck_id = $1 AND section_id = $2 AND status = 'pending'
           RETURNING deck_id AS "deckId", section_id AS "sectionId", status, comment, to_jsonb(reviewed_at) AS "reviewedAt"`,
          [deckId, sectionId, status, actor.userId, comment],
        );
        if (!rows[0]) {
          throw new ApiError(409, 'ENDORSEMENT_NOT_PENDING', 'Este mazo ya no espera tu aval. Actualiza la lista.');
        }
        await audit(client, {
          userId: actor.userId,
          institutionId: actor.institutionId,
          action: status === 'approved' ? 'deck_endorsed' : 'deck_endorsement_rejected',
          tableName: 'deck_endorsement',
          recordId: deckId,
          oldValue: { status: 'pending' },
          newValue: { sectionId, name: deck.name, status, comment },
        });
        await notifyEndorsement(client, deckId, sectionId);
        return rows[0];
      }),

    /**
     * Assigns the deck or changes its exam date (undefined keeps the current one). The caller's own private deck
     * becomes visible to the section, or it would never reach the students.
     */
    assign: (actor: Actor, sectionId: number, deckId: number, examDate: string | null | undefined) =>
      withTransaction(pool, async (client) => {
        await lockDeck(client, deckId);
        await teacherSection(client, actor.institutionId, actor.userId, sectionId);
        const deck = await visibleDeck(client, actor, deckId);
        // Only its author still sees it: the students would not receive it.
        if (deck.isHidden) {
          throw new ApiError(409, 'DECK_HIDDEN', 'Un administrador ocultó este mazo: no se puede asignar.');
        }
        const entry = { userId: actor.userId, institutionId: actor.institutionId, recordId: deckId };

        const visibilityChangedNow = deck.visibility === 'private';
        const visibility = visibilityChangedNow ? 'section' : deck.visibility;
        if (visibilityChangedNow) {
          await client.query('UPDATE deck SET visibility = $2, updated_at = LOCALTIMESTAMP WHERE deck_id = $1', [
            deckId,
            visibility,
          ]);
          await visibilityChanged(client, deckId, deck.visibility, visibility);
          await audit(client, {
            ...entry,
            action: 'deck_visibility_changed',
            tableName: 'deck',
            oldValue: { visibility: deck.visibility },
            newValue: { visibility, name: deck.name },
          });
        }

        const { rows: current } = await client.query<Assignment>(
          `SELECT ${ASSIGNMENT} FROM deck_assignment WHERE deck_id = $1 AND section_id = $2`,
          [deckId, sectionId],
        );
        const before = current[0];
        const nextDate = examDate === undefined ? (before?.examDate ?? null) : examDate;
        const { rows } = await client.query<Assignment>(
          `INSERT INTO deck_assignment (deck_id, section_id, exam_date) VALUES ($1, $2, $3)
           ON CONFLICT (deck_id, section_id) DO UPDATE SET exam_date = EXCLUDED.exam_date
           RETURNING ${ASSIGNMENT}`,
          [deckId, sectionId, nextDate],
        );
        if (!before || before.examDate !== nextDate) {
          await audit(client, {
            ...entry,
            action: before ? 'deck_assignment_updated' : 'deck_assigned',
            tableName: 'deck_assignment',
            oldValue: before && { sectionId, examDate: before.examDate },
            newValue: { sectionId, name: deck.name, examDate: nextDate },
          });
        }
        return { created: !before, assignment: rows[0], visibility, visibilityChanged: visibilityChangedNow };
      }),

    /** Works even if the teacher no longer sees the deck. The visibility stays as it is. */
    unassign: (actor: Actor, sectionId: number, deckId: number): Promise<void> =>
      withTransaction(pool, async (client) => {
        await lockDeck(client, deckId);
        await teacherSection(client, actor.institutionId, actor.userId, sectionId);
        const { rows } = await client.query<Assignment>(
          `DELETE FROM deck_assignment WHERE deck_id = $1 AND section_id = $2 RETURNING ${ASSIGNMENT}`,
          [deckId, sectionId],
        );
        if (!rows[0]) {
          throw new ApiError(404, 'ASSIGNMENT_NOT_FOUND', 'Este mazo ya no está asignado a la sección.');
        }
        await audit(client, {
          userId: actor.userId,
          institutionId: actor.institutionId,
          action: 'deck_unassigned',
          tableName: 'deck_assignment',
          recordId: deckId,
          oldValue: { sectionId, examDate: rows[0].examDate },
        });
      }),
  };
}
