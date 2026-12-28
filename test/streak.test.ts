// The streak by /sync/push and /sync/pull, and what the teacher sees (RF-22, RF-34, RF-38). Its rules, one by one, are in
// test/streak-rules.test.ts. Sample data: Carla (4) studies in Sección 1, of María (2).
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { dayNumber, localDay } from '../src/sync/local-day.js';
import { type Row, setupAssessments } from './fixtures/assessments.js';
import { type Change, phoneOf } from './fixtures/attempts.js';
import { mergeStreaks, type StreakRow, withStudyDay } from './fixtures/phone-streak.js';

const CARLA = 4;
let t: Awaited<ReturnType<typeof setupAssessments>>;
let push: ReturnType<typeof phoneOf>['push'];
beforeAll(async () => {
  t = await setupAssessments();
  push = phoneOf(t).push;
});
afterAll(() => t.close());
beforeEach(async () => {
  await t.query('DELETE FROM review_log WHERE student_id = $1', [CARLA]);
  await t.query('DELETE FROM streak WHERE student_id = $1', [CARLA]);
});

/** Calendar day in Venezuela, `ago` days before today. */
const day = (ago: number) => new Date((dayNumber(localDay(new Date())) - ago) * 86_400_000).toISOString().slice(0, 10);
/** The UTC moment of that local day and time. */
const at = (ago: number, time = '00:00:00') => new Date(`${day(ago)}T${time}-04:00`).toISOString();
const review = (occurred_at: string, source = 'review'): Change => {
  const review_id = randomUUID();
  const memory = source === 'practice' ? {} : { new_stability: 3, new_difficulty: 5 };
  const payload = { review_id, student_id: CARLA, card_id: 2, occurred_at, source, rating: 3, applied_rating: 3, response_time_ms: 4000, ...memory };
  return { table: 'review_log', op: 'insert', recordId: review_id, payload };
};
const streak = (current_days: number, ago: number, more: Partial<StreakRow> = {}): StreakRow => ({
  ...{ student_id: CARLA, current_days, best_streak: current_days, last_activity_date: day(ago), freezes_available: 1, last_freeze_date: null },
  ...more,
});
const claim = (payload: object): Change => ({ table: 'streak', op: 'insert', recordId: String(CARLA), payload });
const stored = async () => (await t.pull(t.carla)).streak[0] as StreakRow | undefined;
const seenByTeacher = async () => (await t.send('get', '/institutions/1/teacher/sections/1/students/4', t.maria)).body.streak;

/** A phone that reviewed offline on those days and then syncs as memora-app does: reviews, download, streak. */
function offlinePhone(...ago: number[]) {
  const reviews = ago.map((n) => review(at(n)));
  let local = ago.reduce<StreakRow | null>((row, n) => withStudyDay(row, CARLA, day(n)) ?? row, null)!;
  return async () => {
    const results = await push(t.carla, reviews);
    local = mergeStreaks(local, (await stored())!);
    results.push(...(await push(t.carla, [claim(local)])));
    return { local, results };
  };
}

it.each([false, true])('counts every day reviewed on two phones, whichever syncs first, and once however often it is sent', async (reversed) => {
  const phones = [offlinePhone(4, 2, 0), offlinePhone(3, 1)];
  if (reversed) phones.reverse();
  for (const sync of phones) await sync();
  expect(await stored()).toEqual(streak(5, 0));
  for (const sync of phones) {
    const { local, results } = await sync();
    expect(local).toEqual(streak(5, 0));
    expect(results.at(-1)).toEqual({ id: 1, status: 'applied' });
  }
  expect(await stored()).toEqual(streak(5, 0));
});

it('counts the days in the local time of the student, without the free practice', async () => {
  await push(t.carla, [review(at(3, '23:59:00')), review(at(2, '00:01:00')), review(at(2, '23:59:00'))]);
  await push(t.carla, [review(at(1), 'practice')]);
  expect(await stored()).toEqual(streak(2, 2));
  expect(await seenByTeacher()).toEqual({ currentDays: 0, bestStreak: 2 });
  await push(t.carla, [review(at(1), 'reinforcement')]);
  expect(await seenByTeacher()).toEqual({ currentDays: 3, bestStreak: 3 }); // it still stands: today is not over
});

it('does not count the answers of an assessment, which no phone counts', async () => {
  await t.query(
    `INSERT INTO review_log (student_id, card_id, source, rating, applied_rating, response_time_ms, occurred_at, new_stability, new_difficulty)
     VALUES ($1, 2, 'assessment', 3, 3, 4000, $2, 3, 5)`,
    [CARLA, at(1).replace('Z', '')],
  );
  await push(t.carla, [review(at(0))]);
  expect(await stored()).toEqual(streak(1, 0));
});

it('a shorter and newer streak neither replaces the long one nor lowers the best', async () => {
  await push(t.carla, [claim(streak(10, 1, { best_streak: 30 }))]);
  expect(await push(t.carla, [claim(streak(1, 0))])).toEqual([{ id: 1, status: 'applied', conflict: true }]);
  expect(await stored()).toEqual(streak(11, 0, { best_streak: 30 }));
});

it('a frozen day keeps the streak without adding, and studying on it gives the freeze back', async () => {
  const frozen = { freezes_available: 0, last_freeze_date: day(1) };
  await push(t.carla, [review(at(3)), review(at(2)), review(at(0)), claim(streak(2, 2, frozen))]);
  expect(await stored()).toEqual(streak(3, 0, frozen));
  await push(t.carla, [review(at(1))]); // from another phone
  expect(await stored()).toEqual(streak(4, 0));
});

it('a clock ahead does not stop the streak', async () => {
  await push(t.carla, [review(at(1)), review(at(-90)), claim(streak(1, -90))]);
  expect(await stored()).toEqual(streak(1, 1));
  await push(t.carla, [review(at(0))]);
  expect(await stored()).toEqual(streak(2, 0));
});

it('refuses only the row that makes no sense, and nobody writes the streak of another person', async () => {
  const bad: Row[] = [
    { current_days: -1 }, { current_days: 1.5 }, { current_days: '3' }, { current_days: null }, { best_streak: 1 }, { best_streak: 1e9 },
    ...['infinity', '2026-02-31', 'ayer', 20261228, {}].map((date) => ({ last_activity_date: date })), { last_freeze_date: ['2026-12-01'] },
  ];
  const results = await push(t.carla, [...bad.map((more) => claim({ ...streak(2, 0), ...more })), review(at(0))]);
  expect(results.map((r) => r.reason ?? r.status)).toEqual([...bad.map(() => 'Los datos de este cambio no son válidos.'), 'applied']);
  expect((await push(t.luis, [claim(streak(50, 0))]))[0].reason).toBe('No puedes enviar datos de otra persona.');
  expect(await stored()).toEqual(streak(1, 0));
});
