// Grouped statistics of Usuarios (screen 36, RF-56, RNF-12): active students by sex and by age. The administrator never
// reads the sex or the birth date of a person, so the counts that could give them away do not leave the server.
import type { Pool } from 'pg';
import { localDay } from '../sync/local-day.js';

/** A group with fewer people than this never shows its count. */
export const MIN_GROUP = 5;

export const SEX_GROUPS = ['female', 'male', 'not_given'] as const;
export const AGE_GROUPS = ['under_18', '18_20', '21_23', '24_26', '27_plus', 'not_given'] as const;

/** `count` is null when it is hidden. */
export type StatGroup<G extends string> = { group: G; count: number | null };
export type StudentStats = {
  total: number;
  sex: StatGroup<(typeof SEX_GROUPS)[number]>[];
  age: StatGroup<(typeof AGE_GROUPS)[number]>[];
};

/**
 * Hides the groups with fewer than MIN_GROUP people and also the smallest of the others, with its ties. The
 * administrator knows the total (it can be counted in the list of members), so hiding only the small ones would give one
 * away by subtraction, and sometimes several: three that add up to 12 are 4, 4 and 4.
 *
 * This way the hidden groups always have at least two different counts, and swapping those counts among them gives this
 * same answer: whoever reads it, even knowing this rule, cannot tell which one belongs to each group.
 */
export function hideSmallGroups(counts: readonly number[]): (number | null)[] {
  if (counts.every((n) => n >= MIN_GROUP)) return [...counts];
  const smallestAllowed = Math.min(...counts.filter((n) => n >= MIN_GROUP));
  return counts.map((n) => (n <= smallestAllowed ? null : n));
}

export async function studentStats(pool: Pool, institutionId: number): Promise<StudentStats> {
  const { rows } = await pool.query<{ sex: string; age: string; n: number }>(
    `SELECT sex, CASE WHEN years IS NULL THEN 'not_given' WHEN years < 18 THEN 'under_18' WHEN years <= 20 THEN '18_20'
                      WHEN years <= 23 THEN '21_23' WHEN years <= 26 THEN '24_26' ELSE '27_plus' END AS age, count(*)::int AS n
       FROM (SELECT COALESCE(NULLIF(u.sex, 'unspecified'), 'not_given') AS sex,
                    extract(year FROM age($2::date, u.birth_date)) AS years
               FROM membership m JOIN app_user u ON u.user_id = m.user_id
              WHERE m.institution_id = $1 AND m.role = 'student' AND m.status = 'active') student
      GROUP BY 1, 2`,
    [institutionId, localDay(new Date())],
  );
  const grouped = <G extends string>(groups: readonly G[], column: 'sex' | 'age'): StatGroup<G>[] => {
    const counts = groups.map((g) => rows.reduce((sum, r) => (r[column] === g ? sum + r.n : sum), 0));
    const shown = hideSmallGroups(counts);
    return groups.map((group, i) => ({ group, count: shown[i] }));
  };
  return {
    total: rows.reduce((sum, r) => sum + r.n, 0),
    sex: grouped(SEX_GROUPS, 'sex'),
    age: grouped(AGE_GROUPS, 'age'),
  };
}
