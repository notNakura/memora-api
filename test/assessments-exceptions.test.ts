// Extra time or a later closing date for one student (RF-42, CU-25). People and sections: test/fixtures/assessments.ts.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ASSESSMENTS, inHours, type Row, setupAssessments, stored } from './fixtures/assessments.js';
import { answersOf, phoneOf } from './fixtures/attempts.js';

const [LUIS, CARLA, RICARDO] = [3, 4, 8];
let t: Awaited<ReturnType<typeof setupAssessments>>;
let phone: ReturnType<typeof phoneOf>;
let deck: Row;
const pathOf = (assessmentId: number, institutionId = 1) => `/institutions/${institutionId}/assessments/${assessmentId}/exceptions`;
const grant = (assessmentId: number, body: object, studentId = CARLA, token = t.maria) =>
  t.send('put', `${pathOf(assessmentId)}/${studentId}`, token, { reason: 'Reposo médico', ...body });
const list = async (assessmentId: number) => (await t.send('get', pathOf(assessmentId), t.maria)).body.exceptions as Row[];
const auditOf = (assessmentId: number) =>
  t.query(
    `SELECT action, user_id, institution_id, record_id, old_value::jsonb AS old, new_value::jsonb AS new FROM audit_log
      WHERE table_name = 'assessment_exception' AND record_id LIKE $1 ORDER BY audit_id`,
    [`${assessmentId}-%`],
  );

beforeAll(async () => {
  t = await setupAssessments();
  phone = phoneOf(t);
  deck = await t.createDeck();
});
afterAll(() => t.close());

describe('PUT /institutions/:institutionId/assessments/:assessmentId/exceptions/:studentId', () => {
  it('reopens a closed assessment for one student, who gets it on the phone; the others stay out', async () => {
    const exam = await phone.publish(deck.deckId);
    await t.send('post', `${ASSESSMENTS}/${exam.assessmentId}/close`, t.maria);
    const startedAt = inHours(1);
    expect(await phone.present(t.carla, exam, { startedAt })).toContain('ya había cerrado');
    const newClosesAt = inHours(24);
    const res = await grant(exam.assessmentId, { newClosesAt });
    expect(res.status).toBe(200);
    expect(res.body.exception).toEqual({
      ...{ studentId: CARLA, name: expect.stringContaining('Carla'), extraTimeSec: 0, reason: 'Reposo médico' },
      ...{ newClosesAt: stored(newClosesAt), grantedAt: expect.any(String) },
    });
    const received = async (token: string) => (await t.pull(token)).assessment_exception.filter((x) => x.assessment_id === exam.assessmentId);
    expect(await received(t.carla)).toMatchObject([{ student_id: CARLA, new_closes_at: stored(newClosesAt), extra_time_sec: 0 }]);
    expect(await received(t.luis)).toEqual([]);
    expect(await phone.present(t.luis, exam, { startedAt })).toContain('ya había cerrado');
    expect(await phone.present(t.carla, exam, { startedAt, answers: answersOf(6, true) })).toBe('applied');
  });

  it('keeps what is not sent, and leaves every change in the audit log', async () => {
    const { assessmentId } = await phone.publish(deck.deckId);
    const newClosesAt = inHours(72);
    await grant(assessmentId, { newClosesAt });
    const res = await grant(assessmentId, { extraTimeSec: 600, reason: '  Tiempo extendido ' });
    expect(res.body.exception).toMatchObject({ extraTimeSec: 600, newClosesAt: stored(newClosesAt), reason: 'Tiempo extendido' });
    await grant(assessmentId, { extraTimeSec: 300 }, LUIS);
    expect((await list(assessmentId)).map((x) => [x.studentId, x.extraTimeSec])).toEqual(expect.arrayContaining([[LUIS, 300], [CARLA, 600]]));
    const log = await auditOf(assessmentId);
    expect(log.map((a) => [a.action, a.user_id, a.institution_id, a.record_id])).toEqual(
      [CARLA, CARLA, LUIS].map((id) => ['exception_granted', 2, 1, `${assessmentId}-${id}`]),
    );
    expect(log[0].old).toBeNull();
    expect(log[1]).toMatchObject({
      old: { extraTimeSec: 0, reason: 'Reposo médico' },
      new: { extraTimeSec: 600, newClosesAt: stored(newClosesAt), reason: 'Tiempo extendido' },
    });
  });

  it('asks for a reason and something to grant, on a published assessment and for an active student', async () => {
    const { assessmentId } = await phone.publish(deck.deckId);
    const cases: [object, string][] = [
      [{ extraTimeSec: 60, reason: ' ' }, 'reason'],
      [{ extraTimeSec: 60, reason: 'x'.repeat(201) }, 'reason'],
      [{}, 'extraTimeSec'],
      [{ extraTimeSec: 0 }, 'extraTimeSec'],
      [{ extraTimeSec: -1 }, 'extraTimeSec'],
      [{ newClosesAt: inHours(-1) }, 'newClosesAt'],
      [{ newClosesAt: inHours(2) }, 'newClosesAt'], // it closes in 48 hours for everyone
      [{ newClosesAt: 'mañana' }, 'newClosesAt'],
    ];
    for (const [body, field] of cases) {
      const res = await grant(assessmentId, body);
      expect([res.status, Object.keys(res.body.error.fields)]).toEqual([400, [field]]);
    }
    expect((await grant(assessmentId, { extraTimeSec: 60 }, RICARDO)).body.error.code).toBe('STUDENT_NOT_FOUND');
    const draft = await t.createDraft(deck.deckId);
    expect((await grant(draft.assessmentId, { extraTimeSec: 60 })).body.error.code).toBe('ASSESSMENT_NOT_PUBLISHED');
    expect([await list(assessmentId), await auditOf(assessmentId)]).toEqual([[], []]);
  });

  it('is only for the teacher of the section, inside the active institution', async () => {
    const { assessmentId } = await phone.publish(deck.deckId);
    await grant(assessmentId, { extraTimeSec: 60 });
    const codes = async (token: string, institutionId = 1) => {
      const path = pathOf(assessmentId, institutionId);
      const calls = [t.send('get', path, token), t.send('put', `${path}/${CARLA}`, token, { extraTimeSec: 900, reason: 'No' })];
      return [...new Set((await Promise.all(calls)).map((r) => r.body.error?.code))];
    };
    expect(await codes(t.colleague)).toEqual(['ASSESSMENT_NOT_FOUND']);
    expect(await codes(t.carla)).toEqual(['ROLE_REQUIRED']);
    expect(await codes(t.outsider)).toEqual(['NOT_A_MEMBER']);
    expect(await codes(t.outsider, 2)).toEqual(['ASSESSMENT_NOT_FOUND']);
    expect(await list(assessmentId)).toMatchObject([{ studentId: CARLA, extraTimeSec: 60 }]);
  });
});
