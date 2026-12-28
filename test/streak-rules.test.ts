// Two phones and the server, without the database: every way of sharing a few days (src/sync/streak-rules.ts).
import { describe, expect, it } from 'vitest';
import { dayNumber } from '../src/sync/local-day.js';
import { NEW_STREAK, settleStreak, type Streak, streakOn } from '../src/sync/streak-rules.js';
import { mergeStreaks, streakOn as phoneStreakOn, type StreakRow, withStudyDay } from './fixtures/phone-streak.js';

const START = dayNumber('2026-12-20');
const LAST = 5;
const text = (day: number | null) => (day === null ? null : new Date(day * 86_400_000).toISOString().slice(0, 10));
const number = (day: string | null) => (day === null ? null : dayNumber(day));
const toRow = (s: Streak): StreakRow => ({
  ...{ student_id: 3, current_days: s.current, best_streak: s.best, last_activity_date: text(s.last) },
  ...{ freezes_available: s.freezes, last_freeze_date: text(s.frozen) },
});
const toStreak = (r: StreakRow): Streak => ({
  ...{ current: r.current_days, best: r.best_streak, last: number(r.last_activity_date) },
  ...{ freezes: r.freezes_available, frozen: number(r.last_freeze_date) },
});
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** A phone that is offline from START on, where the streak was 3: `mask` has the days it studies, `freezes` the one it freezes. */
function offline(mask: number, freezes: number | null) {
  let row = toRow({ ...NEW_STREAK, current: 3, best: 3, last: START });
  const days: number[] = [];
  for (let day = START; day <= START + LAST; day++) {
    if (day > START && mask & (1 << (day - START - 1))) {
      days.push(day);
      row = withStudyDay(row, 3, text(day)!) ?? row;
    }
    if (freezes === day + 1 && row.freezes_available > 0 && phoneStreakOn(row, text(day)!) > 0) {
      row = { ...row, freezes_available: row.freezes_available - 1, last_freeze_date: text(day + 1) };
    }
  }
  return { row, days };
}

function server() {
  const days = new Set([START - 2, START - 1, START]);
  let streak: Streak = { ...NEW_STREAK, current: 3, best: 3, last: START };
  const settle = (claims: Streak[]) => (streak = settleStreak(streak, claims, [...days].sort((a, b) => a - b), START + LAST));
  return {
    get: () => streak,
    /** Reviews, download and streak, as in memora-app/src/services/sync/syncNow.ts. */
    sync(phone: ReturnType<typeof offline>) {
      phone.days.forEach((day) => days.add(day));
      settle([]);
      phone.row = mergeStreaks(phone.row, toRow(streak));
      if (!same(phone.row, toRow(streak))) settle([toStreak(phone.row)]);
    },
  };
}

/** Days of the run that ends on the last one, and the longest one, counting them one by one. */
function count(days: Set<number>, frozen: number | null) {
  let [current, best] = [0, 0];
  for (let day = START - 2; day <= Math.max(...days); day++) {
    if (days.has(day)) best = Math.max(best, ++current);
    else if (day !== frozen) current = 0;
  }
  return { current, best, last: Math.max(...days) };
}

const FREEZES = [null, 1, 2, 3, 4, 5, 6].map((n) => n && START + n);

describe('two phones that studied without connection', () => {
  it('end with every day they reviewed, whichever syncs first, and the phones agree', () => {
    const wrong: unknown[] = [];
    for (const freeze of FREEZES) {
      for (let a = 0; a < 32; a++) {
        for (let b = 0; b < 32; b++) {
          const results = [false, true].map((reversed) => {
            const phones = [offline(a, freeze), offline(b, null)];
            const api = server();
            if (reversed) phones.reverse();
            for (const phone of [...phones, ...phones]) api.sync(phone);
            const before = api.get();
            for (const phone of phones) api.sync(phone);
            const settled = same(before, api.get());
            const agree = phones.every((p) => p.row.current_days === before.current && p.row.last_activity_date === text(before.last));
            return { streak: before, settled, agree };
          });
          const [{ streak }] = results;
          const days = new Set([START - 2, START - 1, START, ...offline(a | b, null).days]);
          const spent = offline(a, freeze).row.last_freeze_date;
          const used = spent !== null && !days.has(number(spent)!);
          const expected = { ...count(days, number(spent)), freezes: used ? 0 : 1, frozen: used ? number(spent) : null };
          const ok = results.every((r) => r.settled && r.agree && same(r.streak, streak)) && Object.entries(expected).every(([k, v]) => streak[k as keyof Streak] === v);
          if (!ok) wrong.push({ freeze: freeze && freeze - START, a: a.toString(2), b: b.toString(2), expected, results });
        }
      }
    }
    // One failed expectation instead of thousands of calls to expect.
    expect(wrong.slice(0, 3)).toEqual([]);
  });

  it('cannot spend the only freeze twice: the run of the day that lost it is cut there', () => {
    const wrong: unknown[] = [];
    let twice = 0;
    for (const [fa, fb] of FREEZES.flatMap((a) => FREEZES.map((b) => [a, b])).filter(([a, b]) => a && b && a !== b)) {
      for (let a = 0; a < 32; a++) {
        for (let b = 0; b < 32; b++) {
          const phones = [offline(a, fa), offline(b, fb)];
          if (phones.some((p) => p.row.freezes_available > 0)) continue;
          twice += 1;
          const days = new Set([START - 2, START - 1, START, ...phones.flatMap((p) => p.days)]);
          const reviewed = [...days].sort((x, y) => x - y);
          const start = { ...NEW_STREAK, current: 3, best: 3, last: START };
          for (const order of [phones, [...phones].reverse()]) {
            const streak = settleStreak(start, order.map((p) => toStreak(p.row)), reviewed, START + LAST);
            const ok = streak.freezes + (streak.frozen === null ? 0 : 1) === 1 && streak.current === count(days, streak.frozen).current;
            if (!ok) wrong.push({ fa: fa! - START, fb: fb! - START, a: a.toString(2), b: b.toString(2), order: order === phones, streak, real: count(days, streak.frozen) });
          }
        }
      }
    }
    expect(twice).toBeGreaterThan(100);
    expect(wrong.length + JSON.stringify(wrong.slice(0, 4))).toEqual('0[]');
  });
});

describe('settleStreak', () => {
  const row = (current: number, last: number, more: Partial<Streak> = {}): Streak => ({ ...NEW_STREAK, current, best: current, last: START + last, ...more });
  const settle = (stored: Streak | null, claims: Streak[], days: number[] = [], today = 0) =>
    settleStreak(stored, claims, days.map((d) => START + d), START + today);

  it('keeps a long streak that still stands when a shorter and newer one arrives, also without its reviews', () => {
    expect(settle(row(10, -1), [row(1, 0)])).toEqual(row(11, 0));
    expect(settle(row(1, 0), [row(10, -1)])).toEqual(row(11, 0));
    // With a day really missing it starts again, and the best one stays.
    expect(settle(row(10, -5), [row(1, 0)])).toEqual(row(1, 0, { best: 10 }));
    expect(settle(row(2, 0, { best: 30 }), [row(3, 0, { best: 4 })]).best).toBe(30);
  });

  it('ignores a run and a freeze in the future, and goes on counting', () => {
    const ahead = row(1, 300, { freezes: 0, frozen: START + 301 });
    expect(settle(row(4, -1), [ahead], [-1, 0, 300])).toEqual(row(5, 0));
    expect(settle(ahead, [], [0])).toEqual(row(1, 0)); // stored before this rule
    expect(settle(row(4, 0), [row(4, 0, { freezes: 0, frozen: START + 1 })])).toMatchObject({ freezes: 0, frozen: START + 1 });
  });

  it('never gives more freezes than there were', () => {
    expect(settle(row(4, 0), [row(4, 0, { freezes: 9 })]).freezes).toBe(1);
    expect(settle(row(4, 0), [row(4, 0, { freezes: 9, frozen: START + 1 })]).freezes).toBe(0);
    expect(settle(null, [row(4, 0, { freezes: 9 })]).freezes).toBe(1);
  });

  it('stands during the next day, over a frozen one, and is 0 after a missed one', () => {
    const [plain, frozen] = [row(6, 0), row(6, 0, { frozen: START + 1 })];
    expect([0, 1, 2].map((d) => streakOn(plain, START + d))).toEqual([6, 6, 0]);
    expect([1, 2, 3].map((d) => streakOn(frozen, START + d))).toEqual([6, 6, 0]);
  });
});
