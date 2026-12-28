// How a report starts and ends, with its notices (CU-16, CU-26, CU-29, RF-23, RF-43). Nobody is told who reported the card.
import type { PoolClient } from 'pg';
import { canSeeDeck } from '../decks/visibility.js';

/** SQL over a card alias: its question, short enough for the body of a notice (200 characters). */
export const shortFront = (alias: string) =>
  `CASE WHEN length(${alias}.front) > 60 THEN left(${alias}.front, 59) || '…' ELSE ${alias}.front END`;

/** SQL: this person is still in the institution of the area `a`. Whoever left it receives nothing more from it. */
const isMember = (user: string) => `EXISTS (SELECT 1 FROM membership m
  WHERE m.user_id = ${user} AND m.institution_id = a.institution_id AND m.status = 'active')`;

/**
 * Tells the author of the deck about a new report and, when it is inappropriate content of a shared deck (the ones they
 * moderate), the administrators of the institution. One notice per person, with a link to where they can attend it: an
 * author who only administrates cannot open the list of reports. Whoever reports does not get their own notice.
 */
export async function notifyReport(client: PoolClient, reportId: number) {
  const moderated = `(r.reason = 'inappropriate' AND d.visibility <> 'private')`;
  await client.query(
    `INSERT INTO notification (user_id, type, title, body, link)
     SELECT x.user_id, 'report_update', 'Nuevo reporte de error',
            'Reportaron la tarjeta «' || ${shortFront('c')} || '» del mazo «' || left(d.name, 60) || '»: ' ||
              CASE r.reason WHEN 'missing_answer' THEN 'falta una respuesta válida' WHEN 'wrong_answer' THEN 'la respuesta es incorrecta'
                            WHEN 'confusing' THEN 'la pregunta es confusa' ELSE 'contenido inapropiado' END || '.',
            CASE WHEN x.is_admin AND ${moderated} THEN 'moderacion/institucion/' || a.institution_id WHEN x.has_list THEN 'reportes?tarjeta=' || c.card_id END
       FROM error_report r
       JOIN card c ON c.card_id = r.card_id
       JOIN deck d ON d.deck_id = c.deck_id AND NOT d.is_deleted
       JOIN subject su ON su.subject_id = d.subject_id
       JOIN area a ON a.area_id = su.area_id
      CROSS JOIN LATERAL (
        SELECT m.user_id, bool_or(m.role = 'institution_admin') AS is_admin, bool_or(m.role IN ('student', 'teacher')) AS has_list
          FROM membership m
         WHERE m.institution_id = a.institution_id AND m.status = 'active' AND m.user_id <> r.reporter_id
           AND (m.user_id = d.author_id OR (m.role = 'institution_admin' AND ${moderated}))
         GROUP BY m.user_id
      ) x
      WHERE r.report_id = $1`,
    [reportId],
  );
}

type Closing = {
  status: 'fixed' | 'dismissed';
  reviewerId: number;
  /** At most 120 characters: the notice is the only place where whoever reported reads it. */
  resolution: string;
  /** Inappropriate content belongs to the administrator and the rest to the author: neither closes the other's. */
  by: 'author' | 'admin';
  /** Only up to this report: the author has not read the later ones. */
  lastReportId?: number;
};

/**
 * Closes the open reports of these cards and tells each person who reported one, once per card. The notice quotes the card
 * as it is now, so only to who can still see its deck; without the quote, equal notices to a person become one.
 */
export async function closeCardReports(client: PoolClient, cardIds: number[], closing: Closing) {
  const { status, reviewerId, resolution, by, lastReportId = null } = closing;
  await client.query(
    `WITH closed AS (
       UPDATE error_report r SET status = $2, reviewer_id = $3, resolution = $4, resolved_at = LOCALTIMESTAMP
        WHERE r.card_id = ANY($1) AND r.status = 'open' AND (r.reason = 'inappropriate') = $5
          AND ($6::int IS NULL OR r.report_id <= $6)
       RETURNING r.card_id, r.reporter_id
     )
     INSERT INTO notification (user_id, type, title, body)
     SELECT DISTINCT x.reporter_id, 'report_update', 'Respuesta a tu reporte',
            'Tu reporte' || CASE WHEN ${canSeeDeck('x.reporter_id', 'd.deck_id')} THEN ' de «' || ${shortFront('c')} || '»' ELSE '' END || ': ' || $4
       FROM (SELECT DISTINCT card_id, reporter_id FROM closed) x
       JOIN card c ON c.card_id = x.card_id
       JOIN deck d ON d.deck_id = c.deck_id
       JOIN subject su ON su.subject_id = d.subject_id
       JOIN area a ON a.area_id = su.area_id
      WHERE x.reporter_id <> $3 AND ${isMember('x.reporter_id')}`,
    [cardIds, status, reviewerId, resolution, by === 'admin', lastReportId],
  );
}
