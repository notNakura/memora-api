// Notices about error reports (CU-16, RF-23). None of them tells the author who reported the card.
import type { PoolClient } from 'pg';

/** SQL over a card alias: its question, short enough for the body of a notice (200 characters). */
export const shortFront = (alias: string) =>
  `CASE WHEN length(${alias}.front) > 60 THEN left(${alias}.front, 59) || '…' ELSE ${alias}.front END`;

/** SQL: this person is still in the institution of the area `a`. Whoever left it receives nothing more from it. */
const isMember = (user: string) => `EXISTS (SELECT 1 FROM membership m
  WHERE m.user_id = ${user} AND m.institution_id = a.institution_id AND m.status = 'active')`;

/**
 * Tells the author of the deck about a new report and, when it is inappropriate content of a shared deck (the ones they
 * moderate), the administrators of the institution. Whoever reports does not get their own notice.
 */
export async function notifyReport(client: PoolClient, reportId: number) {
  await client.query(
    `INSERT INTO notification (user_id, type, title, body, link)
     SELECT x.user_id, 'report_update', 'Nuevo reporte de error',
            'Reportaron la tarjeta «' || ${shortFront('c')} || '» del mazo «' || left(d.name, 60) || '»: ' ||
              CASE r.reason WHEN 'missing_answer' THEN 'falta una respuesta válida' WHEN 'wrong_answer' THEN 'la respuesta es incorrecta'
                            WHEN 'confusing' THEN 'la pregunta es confusa' ELSE 'contenido inapropiado' END || '.',
            x.link
       FROM error_report r
       JOIN card c ON c.card_id = r.card_id
       JOIN deck d ON d.deck_id = c.deck_id AND NOT d.is_deleted
       JOIN subject su ON su.subject_id = d.subject_id
       JOIN area a ON a.area_id = su.area_id
      CROSS JOIN LATERAL (
        SELECT d.author_id, 'reportes?tarjeta=' || c.card_id
        UNION ALL
        SELECT m.user_id, 'moderacion' FROM membership m
         WHERE r.reason = 'inappropriate' AND d.visibility <> 'private'
           AND m.institution_id = a.institution_id AND m.role = 'institution_admin' AND m.status = 'active'
      ) x(user_id, link)
      WHERE r.report_id = $1 AND x.user_id <> r.reporter_id AND ${isMember('x.user_id')}`,
    [reportId],
  );
}
