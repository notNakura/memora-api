// Error reports and problem cards (screen 29, CU-26, RF-15, RF-43). The author of the deck attends them; a teacher also
// reads those of the decks assigned to their sections. Nobody is told who reported or who fails a card.
import type { Pool } from 'pg';
import { withTransaction } from '../db.js';
import { ApiError } from '../http/errors.js';
import type { InstitutionScope } from '../scoping/index.js';
import { LEECH_LAPSES } from '../sync/fsrs.js';
import { LOCAL_TODAY, localDateOf } from '../sync/local-day.js';
import { closeCardReports } from './notices.js';

type Actor = { userId: number; scope: InstitutionScope };

type AttendedCard = {
  cardId: number;
  type: string;
  front: string;
  back: string;
  version: number;
  updatedAt: string;
  deck: { deckId: number; name: string };
  /** The caller is the author: only they can correct the card. */
  isOwn: boolean;
};
export type ReportedCard = AttendedCard & {
  /** People, not reports. */
  reporterCount: number;
  /** Newest open report. */
  lastReportId: number;
  /** False for inappropriate content alone: the administrator closes it, or its author could hide it from them. */
  canDismiss: boolean;
  /** Open reports, newest first. Only the day: next to the last review of each student, the time would tell who reported. */
  reports: { reason: string; description: string | null; reportedAt: string; daysAgo: number }[];
};
export type ProblemCard = AttendedCard & { studentCount: number };

const CARD = `c.card_id AS "cardId", c.type, c.front, c.back, c.version, to_jsonb(c.updated_at) AS "updatedAt",
  jsonb_build_object('deckId', d.deck_id, 'name', d.name) AS deck, d.author_id = $1 AS "isOwn"`;

/** $1 = caller, $2 = active institution, $3 = they are a teacher there. */
const attended = (join: string) => `FROM card c
  JOIN deck d ON d.deck_id = c.deck_id AND NOT d.is_deleted
  JOIN subject su ON su.subject_id = d.subject_id
  JOIN area a ON a.area_id = su.area_id AND a.institution_id = $2
  ${join}
 WHERE c.is_active AND (d.author_id = $1 OR ($3 AND NOT d.is_hidden AND d.visibility <> 'private' AND EXISTS (
   SELECT 1 FROM deck_assignment x JOIN section s ON s.section_id = x.section_id
    WHERE x.deck_id = d.deck_id AND s.teacher_id = $1 AND NOT s.is_archived)))
 GROUP BY c.card_id, d.deck_id`;

/** The phone writes this date with its own clock, which may be ahead. */
const REPORTED_AT = 'LEAST(r.reported_at, LOCALTIMESTAMP)';

export function createReportsService(pool: Pool) {
  return {
    async list({ userId, scope }: Actor): Promise<{ reports: ReportedCard[]; problemCards: ProblemCard[] }> {
      const params = [userId, scope.institutionId, scope.roles.includes('teacher')];
      const [reports, problemCards] = await Promise.all([
        pool.query<ReportedCard>(
          `SELECT ${CARD}, count(DISTINCT r.reporter_id)::int AS "reporterCount", max(r.report_id) AS "lastReportId",
                  d.author_id = $1 AND bool_or(r.reason <> 'inappropriate') AS "canDismiss",
                  jsonb_agg(jsonb_build_object('reason', r.reason, 'description', r.description, 'reportedAt', ${localDateOf(REPORTED_AT)},
                    'daysAgo', ${LOCAL_TODAY} - ${localDateOf(REPORTED_AT)}) ORDER BY r.report_id DESC) AS reports
             ${attended(`JOIN error_report r ON r.card_id = c.card_id AND r.status = 'open'`)}
            ORDER BY max(r.report_id) DESC`,
          params,
        ),
        pool.query<ProblemCard>(
          `SELECT ${CARD}, count(*)::int AS "studentCount"
             ${attended(`JOIN card_state cs ON cs.card_id = c.card_id AND cs.lapses >= ${LEECH_LAPSES}`)}
            ORDER BY count(*) DESC, c.card_id`,
          params,
        ),
      ]);
      return { reports: reports.rows, problemCards: problemCards.rows };
    },

    /**
     * The author keeps the card as it is (correcting it is an edit of the deck, see decks.service.ts). What it answers
     * depends only on the reports up to `lastReportId`, open or not, so a retry gets the same.
     */
    dismiss: ({ userId, scope }: Actor, cardId: number, { lastReportId, response }: { lastReportId: number; response?: string }) =>
      withTransaction(pool, async (client) => {
        // The deck first, like every edit: a correction and a dismissal at once run one after the other.
        await client.query('SELECT 1 FROM deck WHERE deck_id = (SELECT deck_id FROM card WHERE card_id = $1) FOR UPDATE', [cardId]);
        const { rows } = await client.query<{ dismissible: boolean | null }>(
          `SELECT bool_or(r.reason <> 'inappropriate') AS dismissible
             FROM error_report r JOIN card c ON c.card_id = r.card_id JOIN deck d ON d.deck_id = c.deck_id
             JOIN subject su ON su.subject_id = d.subject_id JOIN area a ON a.area_id = su.area_id
            WHERE c.card_id = $1 AND r.report_id <= $2 AND d.author_id = $3 AND a.institution_id = $4 AND NOT d.is_deleted`,
          [cardId, lastReportId, userId, scope.institutionId],
        );
        const { dismissible } = rows[0];
        if (dismissible === null) throw new ApiError(404, 'REPORT_NOT_FOUND', 'No encontramos ese reporte entre los de tus tarjetas.');
        if (!dismissible) {
          throw new ApiError(409, 'REPORT_FOR_ADMIN', 'Los reportes de contenido inapropiado los revisa el administrador de la institución.');
        }
        await closeCardReports(client, [cardId], {
          status: 'dismissed',
          reviewerId: userId,
          by: 'author',
          lastReportId,
          resolution: response || 'Se revisó y la tarjeta queda igual.',
        });
      }),
  };
}
