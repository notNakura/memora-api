// A teacher voids an attempt its phone will never end, and what happens when that phone comes back (memora-api#61).
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ASSESSMENTS, inHours, type Row, setupAssessments, stored } from './fixtures/assessments.js';
import { answersOf, attemptChanges, type AttemptOptions, phoneOf } from './fixtures/attempts.js';

const [LUIS, CARLA] = [3, 4];
const VOIDED = 'Este intento se anuló en tu sección y ya no cuenta. Mira en Evaluar si puedes presentar la evaluación otra vez.';
let t: Awaited<ReturnType<typeof setupAssessments>>;
let phone: ReturnType<typeof phoneOf>;
let deck: Row;
const voidIt = (assessmentId: number, attemptId: string, token = t.maria, institutionId = 1) =>
  t.send('delete', `/institutions/${institutionId}/assessments/${assessmentId}/attempts/${attemptId}`, token);
const gradesOf = async (assessmentId: number, studentId = LUIS) => {
  const { body } = await t.send('get', `${ASSESSMENTS}/${assessmentId}/grades`, t.maria);
  return { body, student: body.students.find((s: Row) => s.studentId === studentId) as Row };
};
const attemptsOf = (assessmentId: number) =>
  t.query('SELECT attempt_id, attempt_number, mastery_pct::float8 AS mastery FROM attempt WHERE assessment_id = $1 ORDER BY attempt_number', [assessmentId]);
/** Luis starts it, answers two questions and loses the phone. `changes` is everything that phone may send. */
const lose = async (exam: Row, options: AttemptOptions = {}) => {
  const attemptId = randomUUID();
  const changes = attemptChanges(exam, { attemptId, answers: answersOf(6, true), ...options });
  const results = await phone.push(t.luis, changes.slice(0, 3));
  expect(results.map((r) => r.status)).toEqual(['applied', 'applied', 'applied']);
  return { attemptId, changes };
};
const reasons = async (changes: Parameters<typeof phone.push>[1]) => [
  ...new Set((await phone.push(t.luis, changes)).map((r) => r.reason ?? r.status)),
];

beforeAll(async () => {
  t = await setupAssessments();
  phone = phoneOf(t);
  deck = await t.createDeck();
});
afterAll(() => t.close());

describe('the attempts in progress in the grades', () => {
  it('tell since when and until when, with the time of each student', async () => {
    const exam = await phone.publish(deck.deckId, { totalTimeMin: 60, timePerQuestionSec: 1200 });
    const startedAt = inHours(-1.5);
    const { attemptId } = await lose(exam, { startedAt });
    const unfinished = async () => (await gradesOf(exam.assessmentId)).student.unfinishedAttempt;
    const base = { attemptId, attemptNumber: 1, startedAt: stored(startedAt) };
    expect(await unfinished()).toEqual({ ...base, timeEndsAt: stored(new Date(Date.parse(startedAt) + 3_600_000).toISOString()), isTimeUp: true });
    const endsIn = async () => Math.round((Date.parse(`${(await unfinished()).timeEndsAt}Z`) - Date.parse(startedAt)) / 60_000);
    expect(await endsIn()).toBe(60);
    await t.send('put', `${ASSESSMENTS}/${exam.assessmentId}/exceptions/${LUIS}`, t.maria, { extraTimeSec: 600, reason: 'Reposo' });
    await phone.push(t.luis, [{ table: 'attempt', op: 'update', recordId: attemptId, payload: { attempt_id: attemptId, extra_time_sec: 300 } }]);
    await t.query('UPDATE app_user SET time_factor = 1.5 WHERE user_id = $1', [LUIS]);
    try {
      expect(await endsIn()).toBe(60 * 1.5 + 10 + 5);
      expect((await unfinished()).isTimeUp).toBe(false);
      await t.query('UPDATE assessment SET total_time_min = NULL, time_per_question_sec = 300 WHERE assessment_id = $1', [exam.assessmentId]);
      expect(await endsIn()).toBe(6 * 5 * 1.5 + 10 + 5);
      await t.query('UPDATE assessment SET time_per_question_sec = NULL WHERE assessment_id = $1', [exam.assessmentId]);
      expect(await unfinished()).toEqual({ ...base, timeEndsAt: null, isTimeUp: false });
    } finally {
      await t.query('UPDATE app_user SET time_factor = 1 WHERE user_id = $1', [LUIS]);
    }
    expect((await gradesOf(exam.assessmentId, CARLA)).student.unfinishedAttempt).toBeNull();
  });
});

describe('DELETE /institutions/:institutionId/assessments/:assessmentId/attempts/:attemptId', () => {
  it('leaves nothing of it to count, tells who did what in the audit log and tells the student', async () => {
    const exam = await phone.publish(deck.deckId);
    const before = await gradesOf(exam.assessmentId);
    const { attemptId } = await lose(exam);
    expect((await voidIt(exam.assessmentId, attemptId)).status).toBe(204);
    expect(await gradesOf(exam.assessmentId)).toEqual(before);
    expect(await t.query('SELECT 1 FROM answer WHERE attempt_id = $1', [attemptId])).toEqual([]);
    const log = await t.query(
      `SELECT user_id, institution_id, record_id, old_value::jsonb AS old, occurred_at FROM audit_log WHERE action = 'attempt_voided' AND record_id = $1`,
      [attemptId],
    );
    const old = { assessmentId: exam.assessmentId, studentId: LUIS, attemptNumber: 1, startedAt: expect.any(String) };
    expect(log).toEqual([{ user_id: 2, institution_id: 1, record_id: attemptId, old, occurred_at: expect.any(Date) }]);
    const { notification } = await t.pull(t.luis);
    const link = `evaluacion/${exam.assessmentId}`;
    expect(notification.filter((n) => n.title === 'Intento anulado' && n.link === link)).toMatchObject([
      { type: 'new_assessment', body: expect.stringMatching(/^Se anuló tu intento de «Parcial 1» de .+\. Puedes empezar otro: cierra el .+ m\.$/) },
    ]);
    expect((await t.pull(t.carla)).notification.filter((n) => n.title === 'Intento anulado')).toEqual([]);
  });

  it('says in the notice that another date is needed when it already closed, and the longest names fit', async () => {
    const exam = await phone.publish(deck.deckId, { title: 'T'.repeat(120) });
    const [first, second] = [await lose(exam), randomUUID()];
    const [subject] = await t.query('SELECT name FROM subject WHERE subject_id = 1');
    await t.query('UPDATE subject SET name = $1 WHERE subject_id = 1', ['Materia '.repeat(10).trim()]);
    await t.query(`UPDATE assessment SET closes_at = '2099-10-01T03:59:59' WHERE assessment_id = $1`, [exam.assessmentId]);
    await voidIt(exam.assessmentId, first.attemptId);
    await phone.push(t.luis, attemptChanges(exam, { attemptId: second, finishedAt: null }));
    await t.send('post', `${ASSESSMENTS}/${exam.assessmentId}/close`, t.maria);
    expect((await voidIt(exam.assessmentId, second)).status).toBe(204);
    await t.query('UPDATE subject SET name = $1 WHERE subject_id = 1', [subject.name]);
    const sent = await t.query(`SELECT body FROM notification WHERE title = 'Intento anulado' AND link = $1 ORDER BY notification_id`, [`evaluacion/${exam.assessmentId}`]);
    expect(sent[0].body).toMatch(/Puedes empezar otro: cierra el 30 de septiembre a las 11:59 p\. m\.$/);
    expect(sent[1].body).toMatch(/Ya cerró: pide otro plazo para presentarla\.$/);
    // It closed, so only a date of their own lets them start again.
    expect(await reasons(attemptChanges(exam, { startedAt: inHours(1) }))).toContain('La evaluación ya había cerrado cuando empezaste el intento.');
    const newClosesAt = inHours(24);
    await t.send('put', `${ASSESSMENTS}/${exam.assessmentId}/exceptions/${LUIS}`, t.maria, { newClosesAt, reason: 'Perdió el teléfono' });
    expect(await phone.present(t.luis, exam, { startedAt: inHours(1), answers: answersOf(6, true) })).toBe('applied');
  });

  it('is only for the teacher of the section, while it can be changed', async () => {
    const exam = await phone.publish(deck.deckId);
    const other = await phone.publish(deck.deckId);
    const { attemptId } = await lose(exam);
    const answer = async (...args: Parameters<typeof voidIt>) => {
      const { status, body } = await voidIt(...args);
      return [status, body.error?.code];
    };
    const id = exam.assessmentId;
    expect(await answer(id, attemptId, t.luis)).toEqual([403, 'ROLE_REQUIRED']);
    expect(await answer(id, attemptId, t.colleague)).toEqual([404, 'ASSESSMENT_NOT_FOUND']);
    expect(await answer(id, attemptId, t.outsider)).toEqual([403, 'NOT_A_MEMBER']);
    expect(await answer(id, attemptId, t.outsider, 2)).toEqual([404, 'ASSESSMENT_NOT_FOUND']);
    expect(await answer(other.assessmentId, attemptId)).toEqual([404, 'ATTEMPT_NOT_FOUND']);
    expect(await answer(id, randomUUID())).toEqual([404, 'ATTEMPT_NOT_FOUND']);
    expect(await answer(id, 'x')).toEqual([400, 'VALIDATION']);
    for (const [off, on, expected] of [
      ['UPDATE section SET is_archived = TRUE WHERE section_id = 1', 'UPDATE section SET is_archived = FALSE WHERE section_id = 1', [404, 'ASSESSMENT_NOT_FOUND']],
      [`UPDATE institution SET status = 'suspended' WHERE institution_id = 1`, `UPDATE institution SET status = 'active' WHERE institution_id = 1`, [403, 'INSTITUTION_SUSPENDED']],
    ] as const) {
      await t.query(off);
      const got = await answer(id, attemptId);
      const seen = (await gradesOf(id)).student.unfinishedAttempt;
      await t.query(on);
      expect(got).toEqual(expected);
      expect(seen).toMatchObject({ attemptId });
    }
    expect(await attemptsOf(id)).toHaveLength(1);
  });

  it('never voids one that ended, and voiding twice changes nothing', async () => {
    const exam = await phone.publish(deck.deckId);
    const { attemptId, changes } = await lose(exam);
    await phone.push(t.luis, changes);
    const res = await voidIt(exam.assessmentId, attemptId);
    expect([res.status, res.body.error.code]).toEqual([409, 'ATTEMPT_FINISHED']);
    expect(await attemptsOf(exam.assessmentId)).toMatchObject([{ mastery: 100 }]);

    const again = await phone.publish(deck.deckId);
    const lost = await lose(again);
    const both = await Promise.all([voidIt(again.assessmentId, lost.attemptId), voidIt(again.assessmentId, lost.attemptId)]);
    expect(both.map((r) => r.status).sort()).toEqual([204, 404]);
    expect(await t.query('SELECT 1 FROM audit_log WHERE record_id = $1', [lost.attemptId])).toHaveLength(1);
  });
});

describe('the phone that comes back', () => {
  it('cannot revive it nor take the place of the next one, whatever it sends again; its reviews stay', async () => {
    const exam = await phone.publish(deck.deckId);
    const { attemptId, changes } = await lose(exam);
    const review = (occurredAt: string) => {
      const reviewId = randomUUID();
      const [stability, cardId] = [3.17, deck.cards[0].cardId];
      const payload = { review_id: reviewId, card_id: cardId, occurred_at: occurredAt, source: 'review', rating: 3, applied_rating: 3, response_time_ms: 900 };
      return { table: 'review_log', op: 'insert', recordId: reviewId, payload: { ...payload, new_stability: stability, new_difficulty: 5 } };
    };
    const progress = () => t.query('SELECT * FROM review_log WHERE student_id = $1 ORDER BY review_id', [LUIS]);
    expect(await reasons([review(inHours(-3))])).toEqual(['applied']);
    const before = await progress();
    await voidIt(exam.assessmentId, attemptId);
    expect(await progress()).toEqual(before);

    const capitals = attemptChanges(exam, { attemptId: attemptId.toUpperCase(), answers: { 1: true } });
    const whole = { ...changes[0], payload: { ...changes[0].payload, finished_at: inHours(0) } };
    const result = { ...review(inHours(0)), payload: { ...review(inHours(0)).payload, source: 'assessment', attempt_id: attemptId } };
    const all = [...changes, ...capitals, whole, result];
    // Before the student starts another one...
    expect(await reasons(all)).toEqual([VOIDED]);
    expect(await attemptsOf(exam.assessmentId)).toEqual([]);
    // ...while it goes on, and once it ended. A review of that phone is accepted all along.
    const next = attemptChanges(exam, { answers: answersOf(3, true) });
    await phone.push(t.luis, next.slice(0, 2));
    expect(await reasons(all)).toEqual([VOIDED]);
    expect(await reasons(next)).toEqual(['duplicate', 'applied']);
    expect(await reasons([...all, review(inHours(-2))])).toEqual([VOIDED, 'applied']);
    expect(await attemptsOf(exam.assessmentId)).toEqual([{ attempt_id: next[0].recordId, attempt_number: 1, mastery: 50 }]);
  });

  it('the next one is the first for the grade, the plan and the second attempt, which the old phone cannot take', async () => {
    const exam = await phone.publish(deck.deckId, { createsPlan: false });
    const { attemptId, changes } = await lose(exam, { startedAt: inHours(-4) });
    await voidIt(exam.assessmentId, attemptId);
    expect(await phone.present(t.luis, exam, { startedAt: inHours(-2), answers: answersOf(3, true) })).toBe('applied');
    // Without connection, the old phone ended the first one and went on with a second.
    const old = attemptChanges(exam, { number: 2, startedAt: inHours(-3), answers: answersOf(6, true) });
    expect((await phone.push(t.luis, [...changes, ...old])).every((r) => r.status === 'rejected')).toBe(true);
    expect((await gradesOf(exam.assessmentId)).student).toMatchObject({ countingAttempt: 1, attempts: [{ attemptNumber: 1, masteryPct: 50 }] });
    expect(await phone.present(t.luis, exam, { number: 2, startedAt: inHours(-1), answers: answersOf(6, true) })).toBe('applied');
    expect((await gradesOf(exam.assessmentId)).student).toMatchObject({ countingAttempt: 2, attempts: [{ masteryPct: 50 }, { masteryPct: 100 }] });

    const planned = await phone.publish(deck.deckId);
    const lost = await lose(planned);
    await voidIt(planned.assessmentId, lost.attemptId);
    await phone.present(t.luis, planned, { answers: answersOf(3, true) });
    expect((await gradesOf(planned.assessmentId)).student).toMatchObject({ hasPendingPlan: true, countingAttempt: 1 });
  });

  it('after voiding a second attempt, the second is the one available again', async () => {
    const exam = await phone.publish(deck.deckId, { createsPlan: false });
    await phone.present(t.luis, exam, { answers: answersOf(3, true) });
    const { attemptId, changes } = await lose(exam, { number: 2 });
    expect((await gradesOf(exam.assessmentId)).student).toMatchObject({ unfinishedAttempt: { attemptNumber: 2 }, countingAttempt: 1 });
    expect((await voidIt(exam.assessmentId, attemptId)).status).toBe(204);
    expect(await reasons(changes)).toEqual([VOIDED]);
    expect(await phone.present(t.luis, exam, { answers: answersOf(6, true) })).toBe('Ese intento ya se había registrado.');
    expect(await phone.present(t.luis, exam, { number: 2, answers: answersOf(6, true) })).toBe('applied');
    expect((await gradesOf(exam.assessmentId)).student).toMatchObject({ countingAttempt: 2, unfinishedAttempt: null });
  });

  it('every phone of the student is told in the download, and nobody else', async () => {
    const exam = await phone.publish(deck.deckId);
    const { attemptId } = await lose(exam);
    const told = async (token: string) => (await t.pull(token)).voided_attempt.filter((x) => x.assessment_id === exam.assessmentId);
    expect(await told(t.luis)).toEqual([]);
    await voidIt(exam.assessmentId, attemptId);
    expect(await told(t.luis)).toEqual([{ attempt_id: attemptId, assessment_id: exam.assessmentId, attempt_number: 1 }]);
    expect(await phone.pulled(t.luis, exam.assessmentId)).toEqual([]);
    for (const token of [t.carla, t.maria]) expect(await told(token)).toEqual([]);
    // Nor in the answer to somebody who sends that id.
    const [, answer] = attemptChanges(exam, { attemptId, answers: { 1: true } });
    expect((await phone.push(t.carla, [answer]))[0].reason).toBe('No encontramos el registro relacionado con este cambio.');
  });
});

describe('when the phone sends the end while the teacher voids it', () => {
  /** Makes both wait for the student, in that order. */
  const inOrder = async (...calls: (() => Promise<unknown>)[]) => {
    const client = await t.ctx.pool.connect();
    await client.query('BEGIN');
    await client.query('SELECT 1 FROM app_user WHERE user_id = $1 FOR NO KEY UPDATE', [LUIS]);
    const running: Promise<unknown>[] = [];
    try {
      for (const call of calls) {
        running.push(call());
        const waiting = async () =>
          (await t.query(`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`)).length;
        await expect.poll(waiting, { timeout: 5000 }).toBe(running.length);
      }
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
    return Promise.all(running);
  };

  it('the first one wins and the other is told', async () => {
    const exam = await phone.publish(deck.deckId);
    const ended = await lose(exam);
    const [, late] = await inOrder(() => phone.push(t.luis, ended.changes), async () => voidIt(exam.assessmentId, ended.attemptId));
    expect(late).toMatchObject({ status: 409, body: { error: { code: 'ATTEMPT_FINISHED' } } });
    expect(await attemptsOf(exam.assessmentId)).toMatchObject([{ attempt_id: ended.attemptId, mastery: 100 }]);

    const other = await phone.publish(deck.deckId);
    const lost = await lose(other);
    const [done, results] = await inOrder(async () => voidIt(other.assessmentId, lost.attemptId), () => reasons(lost.changes));
    expect(done).toMatchObject({ status: 204 });
    expect(results).toEqual([VOIDED]);
    expect(await attemptsOf(other.assessmentId)).toEqual([]);
  });

  it('neither blocks the other, nor extra time given meanwhile, and nothing is left halfway', async () => {
    for (let round = 0; round < 8; round += 1) {
      const exam = await phone.publish(deck.deckId);
      const { attemptId, changes } = await lose(exam);
      const extra = { extraTimeSec: 60, reason: 'Reposo' };
      const [voided, , given] = await Promise.all([
        voidIt(exam.assessmentId, attemptId),
        phone.push(t.luis, changes),
        t.send('put', `${ASSESSMENTS}/${exam.assessmentId}/exceptions/${LUIS}`, t.maria, extra),
      ]);
      expect(given.status).toBe(200);
      const left = [
        (await attemptsOf(exam.assessmentId)).map((a) => a.mastery),
        (await t.query('SELECT 1 FROM answer WHERE attempt_id = $1', [attemptId])).length,
        (await t.query('SELECT 1 FROM review_log WHERE attempt_id = $1', [attemptId])).length,
        (await t.query('SELECT 1 FROM audit_log WHERE record_id = $1', [attemptId])).length,
      ];
      expect([voided.status, ...left]).toEqual(voided.status === 204 ? [204, [], 0, 0, 1] : [409, [100], 6, 6, 0]);
    }
  });
});
