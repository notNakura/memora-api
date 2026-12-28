// Which assessments a teacher reaches and how they are read. Every query of the module starts here.
import type { Pool, PoolClient } from 'pg';
import { isAskedCopy } from '../decks/asked-cards.js';
import { isAnswerable } from '../decks/options.js';
import { VISIBLE_DECKS } from '../decks/visibility.js';
import { ApiError } from '../http/errors.js';
import type { Actor } from '../teacher/teacher.service.js';

type Db = Pool | PoolClient;

export type AssessmentSummary = {
  assessmentId: number;
  sectionId: number;
  sectionName: string;
  /** Then its assessments can only be read. */
  isSectionArchived: boolean;
  subjectName: string;
  deckId: number;
  deckName: string;
  title: string;
  status: 'draft' | 'published' | 'closed';
  /** What the status and the dates mean right now. */
  phase: 'draft' | 'scheduled' | 'open' | 'closed';
  /** Percentage. */
  minMastery: number;
  totalTimeMin: number | null;
  timePerQuestionSec: number | null;
  opensAt: string | null;
  closesAt: string | null;
  updatesCards: boolean;
  createsPlan: boolean;
  allowsRetake: boolean;
  showGrade: boolean;
  questionCount: number;
  /** Active students of the section, and how many of them finished an attempt. */
  studentCount: number;
  submittedCount: number;
  /** Somebody started it, even if they have not finished. */
  hasAttempts: boolean;
};

export type Question = {
  questionId: number;
  position: number;
  cardId: number;
  unitId: number | null;
  /** What the student reads: the teacher's wording, or the one of the card. */
  prompt: string;
  isPromptEdited: boolean;
  cardFront: string;
  options: { optionId: number; text: string; isCorrect: boolean }[];
  /** False when the author deleted the card or it lost its four options: the question has to be removed. */
  isUsable: boolean;
};

export type Assessment = AssessmentSummary & { questions: Question[] };

/** The database stores UTC without a zone. */
export const UTC_NOW = `(now() AT TIME ZONE 'UTC')`;

/**
 * $1 = teacher, $2 = active institution. Assessments of all the sections of the teacher, the archived ones included.
 * Its counts are those of the grades (STUDENTS in grades.service.ts): who presented it and left the section still counts.
 */
export const SUMMARY = `
  SELECT a.assessment_id AS "assessmentId", a.section_id AS "sectionId", s.name AS "sectionName", s.is_archived AS "isSectionArchived",
         su.name AS "subjectName",
         a.deck_id AS "deckId", d.name AS "deckName", a.title, a.status,
         CASE WHEN a.status = 'draft' THEN 'draft'
              WHEN a.status = 'closed' OR a.closes_at <= ${UTC_NOW} THEN 'closed'
              WHEN a.opens_at > ${UTC_NOW} THEN 'scheduled' ELSE 'open' END AS phase,
         (a.min_mastery * 100)::int AS "minMastery", a.total_time_min AS "totalTimeMin",
         a.time_per_question_sec AS "timePerQuestionSec", to_jsonb(a.opens_at) AS "opensAt", to_jsonb(a.closes_at) AS "closesAt",
         a.updates_cards AS "updatesCards", a.creates_plan AS "createsPlan", a.allows_retake AS "allowsRetake",
         a.show_grade AS "showGrade",
         (SELECT count(*)::int FROM question q WHERE q.assessment_id = a.assessment_id) AS "questionCount",
         (SELECT count(*)::int FROM (
            SELECT e.student_id FROM enrollment e WHERE e.section_id = a.section_id AND e.status = 'active'
            UNION SELECT x.student_id FROM attempt x WHERE x.assessment_id = a.assessment_id AND x.mastery_pct IS NOT NULL) u) AS "studentCount",
         (SELECT count(DISTINCT x.student_id)::int FROM attempt x
           WHERE x.assessment_id = a.assessment_id AND x.mastery_pct IS NOT NULL) AS "submittedCount",
         EXISTS (SELECT 1 FROM attempt x WHERE x.assessment_id = a.assessment_id) AS "hasAttempts"
    FROM assessment a
    JOIN section s ON s.section_id = a.section_id AND s.teacher_id = $1
    JOIN academic_term t ON t.term_id = s.term_id AND t.institution_id = $2
    JOIN subject su ON su.subject_id = s.subject_id
    JOIN deck d ON d.deck_id = a.deck_id
   WHERE a.type = 'teacher'`;

/**
 * Anything out of the teacher's reach is a 404, so nobody can probe other sections. An archived section is out of it, as
 * in the teacher panel, except to consult its grades.
 */
export async function findAssessment(db: Db, actor: Actor, assessmentId: number, { archived = false } = {}): Promise<AssessmentSummary> {
  const { rows } = await db.query<AssessmentSummary>(`${SUMMARY} AND a.assessment_id = $3`, [
    actor.userId,
    actor.institutionId,
    assessmentId,
  ]);
  if (!rows[0] || (rows[0].isSectionArchived && !archived)) throw new ApiError(404, 'ASSESSMENT_NOT_FOUND', 'No encontramos esta evaluación.');
  return rows[0];
}

/** Locks the assessment and then reads it: an attempt that arrives meanwhile waits for the change, or is already seen. */
export async function lockAssessment(client: PoolClient, actor: Actor, assessmentId: number) {
  await findAssessment(client, actor, assessmentId);
  await client.query('SELECT 1 FROM assessment WHERE assessment_id = $1 FOR UPDATE', [assessmentId]);
  return findAssessment(client, actor, assessmentId);
}

export async function loadAssessment(db: Db, actor: Actor, assessmentId: number): Promise<Assessment> {
  const assessment = await findAssessment(db, actor, assessmentId);
  const { rows: questions } = await db.query<Question>(
    `SELECT q.question_id AS "questionId", q.position, q.card_id AS "cardId", c.unit_id AS "unitId",
            COALESCE(q.prompt_override, c.front) AS prompt, q.prompt_override IS NOT NULL AS "isPromptEdited",
            c.front AS "cardFront", ${isAnswerable('c')} OR ${isAskedCopy('c')} AS "isUsable",
            COALESCE((SELECT jsonb_agg(jsonb_build_object('optionId', o.option_id, 'text', o.text, 'isCorrect', o.is_correct)
                                       ORDER BY o.option_id)
                        FROM card_option o WHERE o.card_id = c.card_id), '[]') AS options
       FROM question q JOIN card c ON c.card_id = q.card_id
      WHERE q.assessment_id = $1 ORDER BY q.position`,
    [assessmentId],
  );
  return { ...assessment, questions };
}

/** The section can be assessed on the deck: assigned, seen by the teacher and not taken down by the moderation. */
export async function isDeckAssigned(db: Db, actor: Actor, sectionId: number, deckId: number): Promise<boolean> {
  const { rowCount } = await db.query(
    `${VISIBLE_DECKS} SELECT 1 FROM deck d JOIN deck_assignment x ON x.deck_id = d.deck_id AND x.section_id = $3
      WHERE d.deck_id = $2 AND NOT d.is_hidden AND d.deck_id IN (SELECT deck_id FROM visible_deck)`,
    [actor.userId, deckId, sectionId],
  );
  return rowCount === 1;
}

/** Like isDeckAssigned, with the deck locked so its author cannot change it halfway. Lock it before the assessment. */
export async function lockAssignedDeck(client: PoolClient, actor: Actor, sectionId: number, deckId: number): Promise<boolean> {
  await client.query('SELECT 1 FROM deck WHERE deck_id = $1 FOR UPDATE', [deckId]);
  return isDeckAssigned(client, actor, sectionId, deckId);
}
