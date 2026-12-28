// The grades of an assessment for its teacher (RF-39, CU-24, screen 32) and their CSV file. It only reads.
import type { Pool } from 'pg';
import { ApiError } from '../http/errors.js';
import type { Actor } from '../teacher/teacher.service.js';
import { type AssessmentSummary, findAssessment, UTC_NOW } from './access.js';

export type GradedAttempt = {
  attemptNumber: number;
  /** Percentage. */
  masteryPct: number;
  /** Over 20. The teacher always sees it, whatever the assessment shows to the student. */
  grade: number;
  finishedAt: string;
  /** Its end reached the server after the closing date in force now; it is valid because it started before (RNF-11). */
  isLateSync: boolean;
};

/** Started and not ended, as far as the server knows: the phone may have more to send. */
export type UnfinishedAttempt = {
  attemptId: string;
  attemptNumber: number;
  startedAt: string;
  /** With the student's own time and the pauses received so far. Null without a time limit. */
  timeEndsAt: string | null;
  isTimeUp: boolean;
};

export type StudentGrade = {
  studentId: number;
  name: string;
  /** False when they presented it and are no longer in the section. */
  isEnrolled: boolean;
  /** The finished ones, in order. */
  attempts: GradedAttempt[];
  /** Never counts for the grade. Its teacher can void it. */
  unfinishedAttempt: UnfinishedAttempt | null;
  /** The attempt number that counts; null when they have not presented it. */
  countingAttempt: number | null;
  reachedMinimum: boolean;
  hasPendingPlan: boolean;
  /** Granted by the teacher; 0 and null when there is no exception. */
  extraTimeSec: number;
  newClosesAt: string | null;
};

export type Grades = {
  assessment: AssessmentSummary;
  /** Of the students in the list. The average, over 20, is null until somebody presents it. */
  summary: { studentCount: number; submittedCount: number; reachedCount: number; averageGrade: number | null };
  students: StudentGrade[];
};

type Row = Omit<StudentGrade, 'countingAttempt' | 'reachedMinimum'> & { nationalId: string | null };

/** $1 = assessment. The active students of its section, and whoever presented it and left. */
const STUDENTS = `
  SELECT u.user_id AS "studentId", u.national_id AS "nationalId", concat_ws(' ', u.first_names, u.last_names) AS name,
         e.student_id IS NOT NULL AS "isEnrolled", COALESCE(t.attempts, '[]') AS attempts, r.attempt AS "unfinishedAttempt",
         EXISTS (SELECT 1 FROM reinforcement_plan p JOIN attempt y ON y.attempt_id = p.attempt_id
                  WHERE y.assessment_id = a.assessment_id AND y.student_id = u.user_id AND NOT p.is_completed) AS "hasPendingPlan",
         COALESCE(x.extra_time_sec, 0) AS "extraTimeSec", to_jsonb(x.new_closes_at) AS "newClosesAt"
    FROM assessment a
    CROSS JOIN app_user u
    LEFT JOIN enrollment e ON e.section_id = a.section_id AND e.student_id = u.user_id AND e.status = 'active'
    LEFT JOIN assessment_exception x ON x.assessment_id = a.assessment_id AND x.student_id = u.user_id
    LEFT JOIN LATERAL (
      SELECT jsonb_agg(jsonb_build_object(
               'attemptNumber', y.attempt_number, 'masteryPct', y.mastery_pct, 'grade', y.grade, 'finishedAt', y.finished_at,
               'isLateSync', COALESCE(y.synced_at >= GREATEST(a.closes_at, x.new_closes_at), FALSE)
             ) ORDER BY y.attempt_number) AS attempts
        FROM attempt y
       WHERE y.assessment_id = a.assessment_id AND y.student_id = u.user_id AND y.mastery_pct IS NOT NULL
    ) t ON TRUE
    LEFT JOIN LATERAL (
      SELECT jsonb_build_object('attemptId', y.attempt_id, 'attemptNumber', y.attempt_number, 'startedAt', y.started_at,
                                'timeEndsAt', l.ends_at, 'isTimeUp', COALESCE(l.ends_at <= ${UTC_NOW}, FALSE)) AS attempt
        FROM attempt y
       -- Effective time of docs/05_logica_fsrs.md: LEAST skips the limit the teacher did not set.
       CROSS JOIN LATERAL (SELECT y.started_at + make_interval(secs => (y.extra_time_sec + COALESCE(x.extra_time_sec, 0)
           + u.time_factor * LEAST(a.total_time_min * 60, a.time_per_question_sec
               * (SELECT count(*) FROM question q WHERE q.assessment_id = a.assessment_id)))::float8) AS ends_at) l
       WHERE y.assessment_id = a.assessment_id AND y.student_id = u.user_id AND y.finished_at IS NULL
       ORDER BY y.attempt_number DESC LIMIT 1
    ) r ON TRUE
   WHERE a.assessment_id = $1
     AND u.user_id IN (SELECT student_id FROM enrollment WHERE section_id = a.section_id
                       UNION SELECT student_id FROM attempt WHERE assessment_id = a.assessment_id)
     AND (e.student_id IS NOT NULL OR t.attempts IS NOT NULL)
   ORDER BY u.last_names, u.first_names, u.user_id`;

/** The attempt that counts: the one with the highest mastery and, between equals, the last one. The only place that says so. */
export const countingAttempt = (attempts: GradedAttempt[]): GradedAttempt | null =>
  attempts.reduce<GradedAttempt | null>((best, x) => (best && best.masteryPct > x.masteryPct ? best : x), null);

const cell = (value: string) => {
  // A spreadsheet runs what starts like a formula, and the names are written by the students.
  const text = /^\s*[=+\-@＝＋－＠]|^[\t\r]/.test(value) ? `'${value}` : value;
  return /[";\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};
/** As Excel reads it in Spanish: BOM, semicolons and decimal comma. */
const toCsv = (rows: string[][]) => `\uFEFF${rows.map((r) => `${r.map(cell).join(';')}\r\n`).join('')}`;
const decimal = (value: number | undefined) => (value === undefined ? '' : String(value).replace('.', ','));

export function createGradesService(pool: Pool) {
  async function read(actor: Actor, assessmentId: number) {
    const assessment = await findAssessment(pool, actor, assessmentId, { archived: true });
    if (assessment.status === 'draft') {
      throw new ApiError(409, 'ASSESSMENT_NOT_PUBLISHED', 'Publica la evaluación para ver sus notas.');
    }
    const { rows } = await pool.query<Row>(STUDENTS, [assessmentId]);
    return { assessment, rows: rows.map((row) => ({ ...row, counts: countingAttempt(row.attempts) })) };
  }

  return {
    async grades(actor: Actor, assessmentId: number): Promise<Grades> {
      const { assessment, rows } = await read(actor, assessmentId);
      const students = rows.map(({ nationalId: _, counts, ...row }) => ({
        ...row,
        countingAttempt: counts?.attemptNumber ?? null,
        reachedMinimum: counts !== null && counts.masteryPct >= assessment.minMastery,
      }));
      const graded = rows.flatMap((r) => r.counts?.grade ?? []);
      return {
        assessment,
        summary: {
          studentCount: students.length,
          submittedCount: graded.length,
          reachedCount: students.filter((s) => s.reachedMinimum).length,
          averageGrade: graded.length ? Math.round((100 * graded.reduce((a, b) => a + b, 0)) / graded.length) / 100 : null,
        },
        students,
      };
    },

    /** One line per student with the attempt that counts; empty cells when they have not presented it. */
    async csv(actor: Actor, assessmentId: number): Promise<string> {
      const { rows } = await read(actor, assessmentId);
      return toCsv([
        ['Cédula', 'Nombre', 'Nota (sobre 20)', 'Dominio (%)', 'Intento'],
        ...rows.map(({ nationalId, name, counts }) => [
          ...[nationalId ?? '', name, decimal(counts?.grade), decimal(counts?.masteryPct), decimal(counts?.attemptNumber)],
        ]),
      ]);
    },
  };
}
