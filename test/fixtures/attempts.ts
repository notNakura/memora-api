// A student's phone presenting an assessment: what it queues for /sync/push. On top of test/fixtures/assessments.ts.
import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import { ASSESSMENTS, inHours, type Row, type setupAssessments } from './assessments.js';

type Setup = Awaited<ReturnType<typeof setupAssessments>>;
export type Change = { table: string; op: string; recordId: string; payload: Row };

export type AttemptOptions = {
  /** Position -> right (true), wrong (false) or "No lo sé todavía" (null). Positions left out are not sent. */
  answers?: Record<number, boolean | null>;
  number?: number;
  attemptId?: string;
  startedAt?: string;
  /** Null: the student is still answering. */
  finishedAt?: string | null;
  timeMs?: number;
};

/** Same answer for the positions 1 to `count`, except the ones in `other`. */
export const answersOf = (count: number, right: boolean, other: AttemptOptions['answers'] = {}) =>
  ({ ...Object.fromEntries(Array.from({ length: count }, (_, i) => [i + 1, right])), ...other }) as Record<number, boolean | null>;

/** The changes of an attempt in the order the phone makes them: it starts, answers and ends. */
export function attemptChanges(assessment: Row, options: AttemptOptions = {}): Change[] {
  const { answers = {}, number = 1, attemptId = randomUUID(), startedAt = inHours(0), finishedAt = startedAt, timeMs = 4000 } = options;
  const change = (table: string, op: string, recordId: string, payload: Row) => ({ table, op, recordId, payload });
  const start = { attempt_id: attemptId, assessment_id: assessment.assessmentId, attempt_number: number, started_at: startedAt };
  return [
    change('attempt', 'insert', attemptId, start),
    ...Object.entries(answers).map(([position, right]) => {
      const question = assessment.questions.find((q: Row) => q.position === Number(position))!;
      const option = right === null ? null : question.options.find((o: Row) => o.isCorrect === right).optionId;
      const payload = { attempt_id: attemptId, question_id: question.questionId, selected_option_id: option, response_time_ms: timeMs };
      return change('answer', 'insert', `${attemptId}:${question.questionId}`, payload);
    }),
    ...(finishedAt ? [change('attempt', 'update', attemptId, { attempt_id: attemptId, finished_at: finishedAt })] : []),
  ];
}

export function phoneOf(t: Setup) {
  const push = async (token: string, changes: Change[]) => {
    const numbered = changes.map((c, i) => ({ id: i + 1, ...c }));
    const res = await t.send('post', '/sync/push', token, { device: 'Android', changes: numbered });
    expect(res.status).toBe(200);
    return res.body.results as { status: string; reason?: string; conflict?: true }[];
  };
  return {
    push,
    /** Sends the attempt and returns the only status or reason of all its changes. */
    async present(token: string, assessment: Row, options?: AttemptOptions) {
      const results = await push(token, attemptChanges(assessment, options));
      return results[0].reason ?? [...new Set(results.map((r) => r.reason ?? r.status))].join(', ');
    },
    /** The attempts of that assessment as the student's phone receives them. */
    pulled: async (token: string, assessmentId: number) =>
      (await t.pull(token)).attempt.filter((a) => a.assessment_id === assessmentId).sort((a, b) => a.attempt_number - b.attempt_number),
    async publish(deckId: number, body: object = {}) {
      const draft = await t.createDraft(deckId, { opensAt: inHours(-5), closesAt: inHours(48), ...body });
      const res = await t.send('post', `${ASSESSMENTS}/${draft.assessmentId}/publish`, t.maria);
      expect(res.status).toBe(200);
      return res.body.assessment as Row;
    },
  };
}
