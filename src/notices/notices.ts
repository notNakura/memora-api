// Notices about assessments, grades and endorsements (CU-30, RF-51). The texts have no grammatical gender (RF-56) and the
// moments are in Venezuelan time. `link` is the screen they open: evaluacion/<id>, resultados/<attempt id> or mazo/<id>.
import type { Pool, PoolClient } from 'pg';
import { withTransaction } from '../db.js';
import { publicName } from '../decks/visibility.js';
import { localMoment } from '../sync/local-day.js';

export const fit = (text: string, max: number) => {
  const characters = [...text]; // as PostgreSQL counts them, without cutting an emoji in half
  return characters.length <= max ? text : `${characters.slice(0, max - 1).join('')}…`;
};

/** FROM and WHERE: the people `n` who still study in the section `s`, whose institution is not suspended. */
const STUDENTS = `FROM section s
  JOIN academic_term t ON t.term_id = s.term_id
  JOIN institution i ON i.institution_id = t.institution_id AND i.status = 'active'
  JOIN subject su ON su.subject_id = s.subject_id
  JOIN enrollment n ON n.section_id = s.section_id AND n.status = 'active'
   AND EXISTS (SELECT 1 FROM membership m
                WHERE m.user_id = n.student_id AND m.institution_id = i.institution_id AND m.status = 'active')`;

/** «Parcial 1» de Sistemas de Información III */
const nameOf = (title: string, subject: string) => `«${fit(title, 60)}» de ${fit(subject, 40)}`;

/** The dates are stored in UTC without a zone. It ends in «m.», so a sentence that ends with it needs no other period. */
const when = (stored: string) => localMoment(new Date(`${stored}Z`));

/** Call it in the transaction that publishes it, which happens only once: a published assessment is never a draft again. */
export async function notifyPublished(client: PoolClient, assessment: {
  assessmentId: number;
  sectionId: number;
  title: string;
  subjectName: string;
  phase: string;
  opensAt: string | null;
  closesAt: string | null;
}) {
  const { assessmentId, sectionId, title, subjectName, phase, opensAt, closesAt } = assessment;
  const opening = phase === 'scheduled' ? `abre ${when(opensAt!)} y ` : '';
  await client.query(
    `INSERT INTO notification (user_id, type, title, body, link)
     SELECT n.student_id, 'new_assessment', 'Nueva evaluación', $2, $3 ${STUDENTS} WHERE s.section_id = $1`,
    [sectionId, `${nameOf(title, subjectName)}: ${opening}cierra ${when(closesAt!)}`, `evaluacion/${assessmentId}`],
  );
}

/**
 * Assessments of the student $1 that close within a day, by the date that is theirs (the rule of /sync/push), which they
 * have not presented and were not told about.
 */
const CLOSING = `
  SELECT 'evaluacion/' || a.assessment_id AS link, a.title, su.name AS "subjectName", to_jsonb(a.opens_at) AS "opensAt",
         a.opens_at > LOCALTIMESTAMP AS "isScheduled", to_jsonb(c.closes_at) AS "closesAt"
    ${STUDENTS}
    JOIN assessment a ON a.section_id = s.section_id AND a.type = 'teacher' AND a.status <> 'draft'
    LEFT JOIN assessment_exception x ON x.assessment_id = a.assessment_id AND x.student_id = n.student_id
   CROSS JOIN LATERAL (SELECT GREATEST(a.closes_at, x.new_closes_at) AS closes_at) c
   WHERE n.student_id = $1 AND NOT s.is_archived
     AND c.closes_at > LOCALTIMESTAMP AND c.closes_at <= LOCALTIMESTAMP + INTERVAL '1 day'
     AND NOT EXISTS (SELECT 1 FROM attempt y
                      WHERE y.assessment_id = a.assessment_id AND y.student_id = $1 AND y.finished_at IS NOT NULL)
     AND NOT EXISTS (SELECT 1 FROM notification o
                      WHERE o.user_id = $1 AND o.type = 'assessment_closing' AND o.link = 'evaluacion/' || a.assessment_id)
   ORDER BY c.closes_at, a.assessment_id`;
type Closing = { link: string; title: string; subjectName: string; opensAt: string; isScheduled: boolean; closesAt: string };

/**
 * Creates the closing notices of one person. /sync/pull calls it before it reads: notices only reach a phone that way, so
 * there is nothing to schedule and nothing is lost while the server is off. One notice per assessment, ever.
 */
export async function notifyClosing(pool: Pool, userId: number) {
  if (!(await pool.query(CLOSING, [userId])).rowCount) return;
  await withTransaction(pool, async (client) => {
    // Two phones at once: the second one waits here and then finds the notice, or the attempt that was being sent.
    await client.query('SELECT 1 FROM app_user WHERE user_id = $1 FOR NO KEY UPDATE', [userId]);
    const { rows } = await client.query<Closing>(CLOSING, [userId]);
    for (const { link, title, subjectName, opensAt, isScheduled, closesAt } of rows) {
      const dates = isScheduled
        ? `abre ${when(opensAt)} y cierra ${when(closesAt)}`
        : `cierra ${when(closesAt)} Todavía no la has presentado.`;
      await client.query(
        `INSERT INTO notification (user_id, type, title, body, link) VALUES ($1, 'assessment_closing', 'Evaluación por cerrar', $2, $3)`,
        [userId, `${nameOf(title, subjectName)} ${dates}`, link],
      );
    }
  });
}

/** Tells the student that their attempt no longer counts, and whether they can start another one now. */
export async function notifyVoided(client: PoolClient, assessmentId: number, studentId: number) {
  const { rows } = await client.query<{ title: string; subjectName: string; closesAt: string; isOpen: boolean }>(
    `SELECT a.title, su.name AS "subjectName", to_jsonb(c.closes_at) AS "closesAt", c.closes_at > LOCALTIMESTAMP AS "isOpen"
       ${STUDENTS}
       JOIN assessment a ON a.section_id = s.section_id
       LEFT JOIN assessment_exception x ON x.assessment_id = a.assessment_id AND x.student_id = n.student_id
      CROSS JOIN LATERAL (SELECT GREATEST(a.closes_at, x.new_closes_at) AS closes_at) c
      WHERE a.assessment_id = $1 AND n.student_id = $2`,
    [assessmentId, studentId],
  );
  for (const { title, subjectName, closesAt, isOpen } of rows) {
    const next = isOpen ? `Puedes empezar otro: cierra ${when(closesAt)}` : 'Ya cerró: pide otro plazo para presentarla.';
    await client.query(
      `INSERT INTO notification (user_id, type, title, body, link) VALUES ($1, 'new_assessment', 'Intento anulado', $2, $3)`,
      [studentId, fit(`Se anuló tu intento de ${nameOf(title, subjectName)}. ${next}`, 200), `evaluacion/${assessmentId}`],
    );
  }
}

/** Call it with the attempts that have just been graded, which happens once. Only when the teacher shows the grade. */
export async function notifyGraded(client: PoolClient, attemptIds: string[]) {
  await client.query(
    `INSERT INTO notification (user_id, type, title, body, link)
     SELECT y.student_id, 'grade_published', 'Nota publicada',
            a.title || CASE y.attempt_number WHEN 2 THEN ' (segundo intento)' ELSE '' END || ' · '
              || replace(trim_scale(y.grade)::text, '.', ',') || ' de 20 puntos.',
            'resultados/' || y.attempt_id
       ${STUDENTS}
       JOIN assessment a ON a.section_id = s.section_id AND a.type = 'teacher' AND a.show_grade
       JOIN attempt y ON y.assessment_id = a.assessment_id AND y.student_id = n.student_id
      WHERE y.attempt_id = ANY($1)`,
    [attemptIds],
  );
}

/** Tells the author of a deck what the teacher of the section decided. The phone has the whole comment, if it is longer. */
export async function notifyEndorsement(client: PoolClient, deckId: number, sectionId: number) {
  const { rows } = await client.query<{ authorId: number; deck: string; teacher: string | null; status: string; comment: string | null }>(
    `SELECT d.author_id AS "authorId", d.name AS deck, r.status, r.comment,
            (SELECT ${publicName('u')} FROM app_user u WHERE u.user_id = r.teacher_id) AS teacher
       ${STUDENTS}
       JOIN deck_endorsement r ON r.section_id = s.section_id
       JOIN deck d ON d.deck_id = r.deck_id AND d.author_id = n.student_id
      WHERE d.deck_id = $1 AND s.section_id = $2`,
    [deckId, sectionId],
  );
  for (const { authorId, deck, teacher, status, comment } of rows) {
    const approved = status === 'approved';
    const who = teacher ? `Prof. ${fit(teacher, 40)} ${approved ? 'avaló' : 'no avaló'}` : approved ? 'Avalaron' : 'No avalaron';
    await client.query(
      `INSERT INTO notification (user_id, type, title, body, link) VALUES ($1, 'endorsement_update', $2, $3, $4)`,
      [
        authorId,
        approved ? 'Tu mazo fue avalado' : 'Tu mazo no fue avalado',
        fit(`${who} «${fit(deck, 50)}»${comment ? `: ${comment}` : '.'}`, 200),
        `mazo/${deckId}`,
      ],
    );
  }
}
