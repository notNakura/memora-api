// The streak of a student (RF-22, RF-34): it comes from review_log, which has the reviews of all their phones, joined
// with what each phone counted. The phone sends its reviews first and its streak after the download.
import type { PoolClient } from 'pg';
import { dayNumber, dayNumberOf, localDayNumberOf, today } from './local-day.js';
import { REASONS, reject } from './rejections.js';
import { settleStreak, type Streak } from './streak-rules.js';

/** Columns of a streak row as the fields of Streak. */
export const STREAK_FIELDS = `current_days AS current, best_streak AS best, ${dayNumberOf('last_activity_date')} AS last,
  freezes_available AS freezes, ${dayNumberOf('last_freeze_date')} AS frozen`;

const MAX_COUNT = 100_000;
function count(value: unknown, missing: number): number {
  if (value === undefined) return missing;
  return Number.isInteger(value) && (value as number) >= 0 && (value as number) <= MAX_COUNT ? (value as number) : reject(REASONS.invalid);
}
function day(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !/^(19|20)\d{2}-\d{2}-\d{2}(T|$)/.test(value)) return reject(REASONS.invalid);
  const text = value.slice(0, 10);
  const number = dayNumber(text);
  const exists = !Number.isNaN(number) && new Date(number * 86_400_000).toISOString().startsWith(text);
  return exists ? number : reject(REASONS.invalid);
}

/** The streak row a phone sends. */
export function readStreak(payload: Record<string, unknown>): Streak {
  const streak = {
    current: count(payload.current_days, 0),
    best: count(payload.best_streak, 0),
    last: day(payload.last_activity_date),
    freezes: count(payload.freezes_available, 1),
    frozen: day(payload.last_freeze_date),
  };
  return streak.best >= streak.current ? streak : reject(REASONS.invalid);
}

/**
 * Brings the streak up to date with the reviews in review_log and the rows the phone sent (by change id). Returns
 * the last of those changes if it differs from the result: the phone gets the server's on its next pull. The others are
 * only older rows of the same phone. The caller holds the student's lock.
 */
export async function updateStreak(client: PoolClient, studentId: number, claims: Map<number, Streak>): Promise<number[]> {
  const { rows: stored } = await client.query<Streak>(`SELECT ${STREAK_FIELDS} FROM streak WHERE student_id = $1`, [studentId]);
  // As on the phone: neither free practice nor the answers of an assessment, which the server logs, are a day of review.
  const { rows: days } = await client.query<{ day: number }>(
    `SELECT DISTINCT ${localDayNumberOf('occurred_at')} AS day FROM review_log
      WHERE student_id = $1 AND source NOT IN ('practice', 'assessment', 'diagnostic') ORDER BY day`,
    [studentId],
  );
  const streak = settleStreak(stored[0] ?? null, [...claims.values()], days.map((d) => d.day), today());
  await client.query(
    `INSERT INTO streak (student_id, current_days, best_streak, last_activity_date, freezes_available, last_freeze_date)
     VALUES ($1, $2, $3, DATE '1970-01-01' + $4::int, $5, DATE '1970-01-01' + $6::int)
     ON CONFLICT (student_id) DO UPDATE SET current_days = EXCLUDED.current_days, best_streak = EXCLUDED.best_streak,
       last_activity_date = EXCLUDED.last_activity_date, freezes_available = EXCLUDED.freezes_available,
       last_freeze_date = EXCLUDED.last_freeze_date`,
    [studentId, streak.current, streak.best, streak.last, streak.freezes, streak.frozen],
  );
  const differs = (claim: Streak) => (Object.keys(streak) as (keyof Streak)[]).some((field) => claim[field] !== streak[field]);
  return [...claims].slice(-1).filter(([, claim]) => differs(claim)).map(([changeId]) => changeId);
}
