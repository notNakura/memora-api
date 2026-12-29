// Moderación y bitácora (screen 37, CU-29, CU-32, RF-49, RF-54): reported public decks and cards, and the
// audit log of the institution. The audit log is only read here, never synced to the phone.
import type { Pool, PoolClient } from 'pg';
import { refreshDiagnostic } from '../assessments/diagnostic.js';
import { audit } from '../audit/audit.js';
import { withTransaction } from '../db.js';
import { isAskedCopy } from '../decks/asked-cards.js';
import type { Zone } from '../decks/validation.js';
import { ApiError } from '../http/errors.js';
import { closeCardReports } from '../reports/notices.js';
import type { InstitutionScope } from '../scoping/index.js';
import { LOCAL_TODAY, localDateOf } from '../sync/local-day.js';
import { type AuditTarget, auditTargets } from './audit-targets.js';
import { PERSON_NAME } from './shared.js';

export type ReportedDeck = {
  deckId: number;
  name: string;
  visibility: 'section' | 'institution';
  authorName: string;
  cardCount: number;
  /** Who added it or has it assigned in a section, each person once. */
  studentCount: number;
  /** Open "contenido inapropiado" reports on its cards. */
  reportCount: number;
  isHidden: boolean;
};

/** A report as who moderates reads it: never who sent it. Only the day, because the time would tell who was reviewing. */
export type InappropriateReport = { description: string | null; reportedAt: string; daysAgo: number };

export type ReportedCard = {
  cardId: number;
  deckId: number;
  deckName: string;
  type: string;
  front: string;
  back: string;
  /** Image cards only, at GET /images/:imageId. */
  imageId: string | null;
  zones: Zone[];
  reportCount: number;
  /** Newest first: the open ones, and those that got it hidden while it is. */
  reports: InappropriateReport[];
  isHidden: boolean;
};

/** A card of a deck in moderation, as it is read before deciding. */
export type ModeratedCard = {
  cardId: number;
  unit: { unitId: number; number: number; name: string } | null;
  type: string;
  front: string;
  back: string;
  imageId: string | null;
  zones: Zone[];
  options: { optionId: number; text: string; isCorrect: boolean }[];
  reports: InappropriateReport[];
  isHidden: boolean;
};

export type AuditEntry = {
  auditId: string;
  occurredAt: string;
  userId: number;
  actorName: string;
  action: string;
  tableName: string;
  recordId: string;
  oldValue: unknown;
  newValue: unknown;
  /** Who or what it was about, by name. */
  target: AuditTarget;
};

export type AuditFilters = { action?: string; userId?: number; from?: string; to?: string; before?: string; limit: number };

type Actor = { userId: number; scope: InstitutionScope };

const deckNotFound = () => new ApiError(404, 'DECK_NOT_FOUND', 'No encontramos ese mazo en la institución.');
const cardNotFound = () => new ApiError(404, 'CARD_NOT_FOUND', 'No encontramos esa tarjeta en la institución.');

/** Decks of the institution: deck -> subject -> area -> institution. */
const DECK_IN_INSTITUTION = `JOIN subject su ON su.subject_id = d.subject_id JOIN area ar ON ar.area_id = su.area_id`;

/** Not an image card whose author deleted it and whose image is gone (images/usage.ts): there is nothing to judge nor restore. */
const hasContent = (card: string) => `(${card}.type <> 'image_occlusion' OR ${card}.image_id IS NOT NULL)`;

/** SQL condition over deck `d`: the administrator may moderate it. */
const MODERATABLE = `NOT d.is_deleted AND d.visibility <> 'private'`;

/** SQL condition over a card alias of a deck `d`: the card is in the moderation list, reported or hidden after a report. */
const inModeration = (card: string) => `${MODERATABLE} AND NOT ${isAskedCopy(card)} AND ${hasContent(card)}
  AND EXISTS (SELECT 1 FROM error_report r WHERE r.card_id = ${card}.card_id AND r.reason = 'inappropriate'
                AND (r.status = 'open' OR NOT ${card}.is_active))`;

/** SQL condition over deck `d`: it or some card of it is in the moderation list, so its cards can be read there. */
const OPEN_TO_MODERATION = `${MODERATABLE} AND (d.is_hidden
  OR EXISTS (SELECT 1 FROM card x WHERE x.deck_id = d.deck_id AND ${inModeration('x')}))`;
/** SQL condition over card `c` of such a deck: the students see it, or it can be restored. */
const CARD_TO_READ = `${hasContent('c')} AND (c.is_active OR (${inModeration('c')}))`;

/** SQL condition over the card_image alias `i`: it is in a deck that waits for the decision of the caller ($1), who sees what they judge. */
export const MODERATED_BY_CALLER = `EXISTS (SELECT 1 FROM card c JOIN deck d ON d.deck_id = c.deck_id ${DECK_IN_INSTITUTION}
    JOIN membership m ON m.institution_id = ar.institution_id
  WHERE c.image_id = i.image_id AND m.user_id = $1 AND m.role = 'institution_admin' AND m.status = 'active'
    AND ${OPEN_TO_MODERATION} AND ${CARD_TO_READ})`;

/** The phone writes this date with its own clock, which may be ahead. */
const REPORTED_AT = 'LEAST(r.reported_at, LOCALTIMESTAMP)';

/** SQL over card `c` and deck `d`: its InappropriateReport[]. */
const REPORTS = `COALESCE((SELECT jsonb_agg(jsonb_build_object('description', r.description, 'reportedAt', ${localDateOf(REPORTED_AT)},
    'daysAgo', ${LOCAL_TODAY} - ${localDateOf(REPORTED_AT)}) ORDER BY r.report_id DESC)
  FROM error_report r WHERE r.card_id = c.card_id AND r.reason = 'inappropriate'
   AND (r.status = 'open' OR (r.status = 'fixed' AND (d.is_hidden OR NOT c.is_active)))), '[]')`;

const parseJson = (text: string | null) => {
  if (text === null) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
};

/** Done for one student: their reason may say something about their health, so it is saved but not read in the log. */
const PERSONAL_REASON = ['exception_granted', 'unit_unlocked'];

const auditValue = (action: string, text: string | null) => {
  const value = parseJson(text);
  if (!PERSONAL_REASON.includes(action)) return value;
  // A value that is not an object could be the reason itself.
  if (typeof value !== 'object' || value === null) return null;
  const { reason: _reason, ...rest } = value as Record<string, unknown>;
  return rest;
};

async function closeReports(
  client: PoolClient,
  where: { deckId?: number; cardId?: number },
  status: 'fixed' | 'dismissed',
  reviewerId: number,
  resolution: string,
) {
  const { rows } = await client.query<{ card_id: number }>(
    'SELECT card_id FROM card WHERE ($1::int IS NULL OR deck_id = $1) AND ($2::int IS NULL OR card_id = $2)',
    [where.deckId ?? null, where.cardId ?? null],
  );
  await closeCardReports(client, rows.map((r) => r.card_id), { status, reviewerId, resolution, by: 'admin' });
}

export function createModerationService(pool: Pool) {
  async function lockDeck(client: PoolClient, institutionId: number, deckId: number) {
    const { rows } = await client.query<{ deck_id: number; name: string; is_hidden: boolean }>(
      `SELECT d.deck_id, d.name, d.is_hidden FROM deck d ${DECK_IN_INSTITUTION}
        WHERE d.deck_id = $1 AND ar.institution_id = $2 AND NOT d.is_deleted AND d.visibility <> 'private'
        FOR UPDATE OF d`,
      [deckId, institutionId],
    );
    if (!rows[0]) throw deckNotFound();
    return rows[0];
  }

  /**
   * Not the copy a question keeps of a corrected card: restoring it would put the old version back in the deck.
   */
  async function lockCard(client: PoolClient, institutionId: number, cardId: number) {
    // The deck first, like every edit of its cards.
    await client.query('SELECT 1 FROM deck WHERE deck_id = (SELECT deck_id FROM card WHERE card_id = $1) FOR UPDATE', [cardId]);
    const { rows } = await client.query<{ deck_id: number; is_active: boolean }>(
      `SELECT c.deck_id, c.is_active FROM card c JOIN deck d ON d.deck_id = c.deck_id ${DECK_IN_INSTITUTION}
        WHERE c.card_id = $1 AND ar.institution_id = $2 AND NOT d.is_deleted AND d.visibility <> 'private'
          AND NOT ${isAskedCopy('c')} AND ${hasContent('c')}
        FOR UPDATE OF c`,
      [cardId, institutionId],
    );
    if (!rows[0]) throw cardNotFound();
    return rows[0];
  }

  async function setDeckHidden({ userId, scope }: Actor, deckId: number, hidden: boolean) {
    return withTransaction(pool, async (client) => {
      const deck = await lockDeck(client, scope.institutionId, deckId);
      await client.query(`UPDATE deck SET is_hidden = $2, updated_at = LOCALTIMESTAMP WHERE deck_id = $1`, [
        deckId,
        hidden,
      ]);
      if (hidden) await closeReports(client, { deckId }, 'fixed', userId, 'Mazo ocultado por moderación.');
      await audit(client, {
        userId,
        institutionId: scope.institutionId,
        action: hidden ? 'deck_hidden' : 'deck_restored',
        tableName: 'deck',
        recordId: deckId,
        oldValue: { isHidden: deck.is_hidden },
        newValue: { isHidden: hidden, name: deck.name },
      });
      return { deckId, isHidden: hidden };
    });
  }

  async function setCardHidden({ userId, scope }: Actor, cardId: number, hidden: boolean) {
    return withTransaction(pool, async (client) => {
      const card = await lockCard(client, scope.institutionId, cardId);
      await client.query(`UPDATE card SET is_active = $2, updated_at = LOCALTIMESTAMP WHERE card_id = $1`, [
        cardId,
        !hidden,
      ]);
      await refreshDiagnostic(client, card.deck_id);
      if (hidden) await closeReports(client, { cardId }, 'fixed', userId, 'Tarjeta ocultada por moderación.');
      await audit(client, {
        userId,
        institutionId: scope.institutionId,
        action: hidden ? 'card_hidden' : 'card_restored',
        tableName: 'card',
        recordId: cardId,
        oldValue: { isActive: card.is_active },
        newValue: { isActive: !hidden },
      });
      return { cardId, isHidden: hidden };
    });
  }

  return {
    /**
     * CU-29: public decks (section or institution visibility) with open "inappropriate" reports or hidden
     * by moderation, and the reported cards.
     */
    async reported(institutionId: number): Promise<{ decks: ReportedDeck[]; cards: ReportedCard[] }> {
      const { rows: decks } = await pool.query<{
        deck_id: number;
        name: string;
        visibility: 'section' | 'institution';
        author_name: string;
        cards: number;
        students: number;
        reports: number;
        is_hidden: boolean;
      }>(
        `SELECT d.deck_id, d.name, d.visibility, ${PERSON_NAME} AS author_name,
                (SELECT count(*)::int FROM card c WHERE c.deck_id = d.deck_id AND c.is_active) AS cards,
                (SELECT count(*)::int FROM (
                   SELECT s.student_id FROM deck_subscription s WHERE s.deck_id = d.deck_id
                   UNION SELECT e.student_id FROM deck_assignment da JOIN enrollment e ON e.section_id = da.section_id
                          WHERE da.deck_id = d.deck_id AND e.status = 'active') st) AS students,
                (SELECT count(*)::int FROM error_report r JOIN card c ON c.card_id = r.card_id
                  WHERE c.deck_id = d.deck_id AND r.status = 'open' AND r.reason = 'inappropriate') AS reports,
                d.is_hidden
           FROM deck d ${DECK_IN_INSTITUTION} JOIN app_user u ON u.user_id = d.author_id
          WHERE ar.institution_id = $1 AND NOT d.is_deleted AND d.visibility <> 'private'
            AND (d.is_hidden OR EXISTS (SELECT 1 FROM error_report r JOIN card c ON c.card_id = r.card_id
                                         WHERE c.deck_id = d.deck_id AND r.status = 'open' AND r.reason = 'inappropriate'))
          ORDER BY d.is_hidden, reports DESC, d.name, d.deck_id`,
        [institutionId],
      );
      const { rows: cards } = await pool.query<{
        card_id: number;
        deck_id: number;
        deck_name: string;
        type: string;
        front: string;
        back: string;
        image_id: string | null;
        zones: Zone[];
        reports: number;
        report_list: InappropriateReport[];
        is_active: boolean;
      }>(
        `SELECT c.card_id, c.deck_id, d.name AS deck_name, c.type, c.front, c.back, c.is_active, ${REPORTS} AS report_list,
                c.image_id, COALESCE(c.image_zones, '[]') AS zones,
                (SELECT count(*)::int FROM error_report r
                  WHERE r.card_id = c.card_id AND r.status = 'open' AND r.reason = 'inappropriate') AS reports
           FROM card c JOIN deck d ON d.deck_id = c.deck_id ${DECK_IN_INSTITUTION}
          WHERE ar.institution_id = $1 AND ${inModeration('c')}
          ORDER BY NOT c.is_active, reports DESC, c.card_id`,
        [institutionId],
      );
      return {
        decks: decks.map((d) => ({
          deckId: d.deck_id,
          name: d.name,
          visibility: d.visibility,
          authorName: d.author_name,
          cardCount: d.cards,
          studentCount: d.students,
          reportCount: d.reports,
          isHidden: d.is_hidden,
        })),
        cards: cards.map((c) => ({
          cardId: c.card_id,
          deckId: c.deck_id,
          deckName: c.deck_name,
          type: c.type,
          front: c.front,
          back: c.back,
          imageId: c.image_id,
          zones: c.zones,
          reportCount: c.reports,
          reports: c.report_list,
          isHidden: !c.is_active,
        })),
      };
    },

    /**
     * The cards of a deck in the moderation list, to read them before deciding, in the order of the deck: the active ones and
     * the hidden ones that can be restored. The cursor is a card id, as in the review of the teacher.
     */
    async readDeck(institutionId: number, deckId: number, { after, limit }: { after?: number; limit: number }) {
      const { rows } = await pool.query<{ name: string; cards: ModeratedCard[] }>(
        `SELECT d.name, COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY x."cardId") FROM (
                  SELECT c.card_id AS "cardId", c.type, c.front, c.back, c.image_id AS "imageId", COALESCE(c.image_zones, '[]') AS zones,
                         CASE WHEN un.unit_id IS NOT NULL THEN
                           jsonb_build_object('unitId', un.unit_id, 'number', un.number, 'name', un.name) END AS unit,
                         COALESCE((SELECT jsonb_agg(jsonb_build_object('optionId', o.option_id, 'text', o.text,
                                                                       'isCorrect', o.is_correct) ORDER BY o.option_id)
                                     FROM card_option o WHERE o.card_id = c.card_id), '[]') AS options,
                         ${REPORTS} AS reports, NOT c.is_active AS "isHidden"
                    FROM card c LEFT JOIN unit un ON un.unit_id = c.unit_id
                   WHERE c.deck_id = d.deck_id AND ${CARD_TO_READ} AND c.card_id > $3
                   ORDER BY c.card_id LIMIT $4) x), '[]') AS cards
           FROM deck d ${DECK_IN_INSTITUTION}
          WHERE d.deck_id = $1 AND ar.institution_id = $2 AND ${OPEN_TO_MODERATION}`,
        [deckId, institutionId, after ?? 0, limit + 1],
      );
      if (!rows[0]) throw deckNotFound();
      const cards = rows[0].cards.slice(0, limit);
      return { deck: { deckId, name: rows[0].name }, cards, nextAfter: rows[0].cards.length > limit ? cards[limit - 1].cardId : null };
    },

    hideDeck: (actor: Actor, deckId: number) => setDeckHidden(actor, deckId, true),
    restoreDeck: (actor: Actor, deckId: number) => setDeckHidden(actor, deckId, false),

    /** "Mantener" (design 37): the deck stays public and its open reports are dismissed. */
    async keepDeck({ userId, scope }: Actor, deckId: number) {
      return withTransaction(pool, async (client) => {
        const deck = await lockDeck(client, scope.institutionId, deckId);
        await closeReports(client, { deckId }, 'dismissed', userId, 'Mazo revisado y mantenido.');
        await audit(client, {
          userId,
          institutionId: scope.institutionId,
          action: 'deck_kept',
          tableName: 'deck',
          recordId: deckId,
          newValue: { isHidden: deck.is_hidden, name: deck.name },
        });
        return { deckId, isHidden: deck.is_hidden };
      });
    },

    hideCard: (actor: Actor, cardId: number) => setCardHidden(actor, cardId, true),
    restoreCard: (actor: Actor, cardId: number) => setCardHidden(actor, cardId, false),

    /** "Mantener tarjeta": it stays as it is and its open reports are dismissed. `card_kept` is another thing (asked-cards.ts). */
    async keepCard({ userId, scope }: Actor, cardId: number) {
      return withTransaction(pool, async (client) => {
        const card = await lockCard(client, scope.institutionId, cardId);
        await closeReports(client, { cardId }, 'dismissed', userId, 'Tarjeta revisada y mantenida.');
        await audit(client, {
          userId,
          institutionId: scope.institutionId,
          action: 'card_report_dismissed',
          tableName: 'card',
          recordId: cardId,
          newValue: { isActive: card.is_active },
        });
        return { cardId, isHidden: !card.is_active };
      });
    },

    /** CU-32, RF-54: the institution's audit log, newest first, with filters and a cursor (`before`). */
    async auditLog(institutionId: number, filters: AuditFilters): Promise<{ entries: AuditEntry[]; nextBefore: string | null }> {
      const { rows } = await pool.query<{
        audit_id: string;
        occurred_at: string;
        user_id: number;
        actor_name: string;
        action: string;
        table_name: string;
        record_id: string;
        old_value: string | null;
        new_value: string | null;
      }>(
        `SELECT l.audit_id, to_char(l.occurred_at, 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS occurred_at, l.user_id,
                ${PERSON_NAME} AS actor_name, l.action, l.table_name, l.record_id, l.old_value, l.new_value
           FROM audit_log l JOIN app_user u ON u.user_id = l.user_id
          WHERE l.institution_id = $1 AND l.action <> 'card_kept' -- made by the server, also in private decks
            AND ($2::text IS NULL OR l.action = $2)
            AND ($3::int IS NULL OR l.user_id = $3)
            AND ($4::date IS NULL OR ${localDateOf('l.occurred_at')} >= $4::date)
            AND ($5::date IS NULL OR ${localDateOf('l.occurred_at')} <= $5::date)
            AND ($6::bigint IS NULL OR l.audit_id < $6::bigint)
          ORDER BY l.audit_id DESC
          LIMIT $7`,
        [
          institutionId,
          filters.action ?? null,
          filters.userId ?? null,
          filters.from ?? null,
          filters.to ?? null,
          filters.before ?? null,
          filters.limit + 1,
        ],
      );
      const page = rows.slice(0, filters.limit);
      const entries = page.map((r) => ({
        auditId: r.audit_id,
        occurredAt: r.occurred_at,
        userId: r.user_id,
        actorName: r.actor_name,
        action: r.action,
        tableName: r.table_name,
        recordId: r.record_id,
        oldValue: auditValue(r.action, r.old_value),
        newValue: auditValue(r.action, r.new_value),
      }));
      const targets = await auditTargets(pool, institutionId, entries);
      return {
        entries: entries.map((entry, i) => ({ ...entry, target: targets[i] })),
        nextBefore: rows.length > filters.limit ? page[page.length - 1].audit_id : null,
      };
    },
  };
}

export type ModerationService = ReturnType<typeof createModerationService>;
