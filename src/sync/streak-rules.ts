// Rules of the streak, without the database: the ones of the phone (memora-app/src/services/review/streakRules.ts and
// docs/05_logica_fsrs.md, "Racha") plus what only the server knows, every review of every phone. Days are day numbers.

export type Streak = {
  /** Days with reviews in the run that ends on `last`; a frozen day keeps the run without adding to it. */
  current: number;
  best: number;
  last: number | null;
  freezes: number;
  /** Last frozen day. Studying on it gives the freeze back. */
  frozen: number | null;
};

export const NEW_STREAK: Streak = { current: 0, best: 0, last: null, freezes: 1, frozen: null };

/** The streak as it stands on `today`: 0 once a day passed without reviewing or freezing it. */
export function streakOn({ current, last, frozen }: Pick<Streak, 'current' | 'last' | 'frozen'>, today: number): number {
  if (last === null) return 0;
  const missed = today - last - 1;
  return missed <= 0 || (missed === 1 && frozen === last + 1) ? current : 0;
}

function runOf({ current, last, frozen }: Streak) {
  if (last === null || current === 0) return null;
  const first = last - current + 1;
  return { first: frozen !== null && frozen >= first && frozen < last ? first - 1 : first, last };
}

function studied(row: Streak, day: number) {
  const run = runOf(row);
  return run !== null && day >= run.first && day <= run.last && row.frozen !== day;
}

/** The row whose freezes count: the one that froze the latest day, unless the other one studied that day. */
function freezeHolder(a: Streak, b: Streak): Streak {
  if (a.frozen !== null && studied(b, a.frozen)) return b;
  if (b.frozen !== null && studied(a, b.frozen)) return a;
  if (a.frozen !== b.frozen) return (a.frozen ?? -Infinity) > (b.frozen ?? -Infinity) ? a : b;
  return a.freezes <= b.freezes ? a : b;
}

/** Two phones can spend the same freeze on different days: the run of the one that does not count is cut at its day. */
function withoutLostFreeze(row: Streak, other: Streak, kept: number | null): Streak {
  const run = runOf(row);
  const lost = row.frozen;
  if (!run || lost === null || lost === kept || lost < run.first || lost >= run.last || studied(other, lost)) return row;
  return { ...row, current: run.last - lost };
}

/** One streak out of two counted apart: their runs are joined when no day is missing between them. */
export function mergeStreaks(a: Streak, b: Streak): Streak {
  const { freezes, frozen } = freezeHolder(a, b);
  const rows = [withoutLostFreeze(a, b, frozen), withoutLostFreeze(b, a, frozen)];
  const [newer, older] = (a.last ?? -Infinity) >= (b.last ?? -Infinity) ? rows : rows.reverse();
  const [run, before] = [runOf(newer), runOf(older)];
  let { current } = newer;
  if (run && before) {
    const joined = before.last >= run.first - 1 || (frozen === run.first - 1 && before.last === run.first - 2);
    const frozenBetween = frozen !== null && frozen > before.last && frozen < run.last ? 1 : 0;
    if (joined) current = Math.max(current, older.current + run.last - before.last - frozenBetween);
  }
  return { current, best: Math.max(a.best, b.best, current), last: newer.last, freezes, frozen };
}

/** The streak that the days with reviews tell by themselves, whichever phone they came from. `days` in order. */
function fromDays(days: number[], frozen: number | null): Pick<Streak, 'current' | 'best' | 'last'> {
  let [current, best] = [0, 0];
  let last: number | null = null;
  for (const day of days) {
    const follows = last !== null && (day === last + 1 || (day === last + 2 && frozen === last + 1));
    current = follows ? current + 1 : 1;
    best = Math.max(best, current);
    last = day;
  }
  return { current, best, last };
}

/**
 * The streak of a student after what a phone says it counted (`claims`), from the stored one and all their days with
 * reviews. The order in which phones and reviews arrive does not matter, and repeating it changes nothing.
 */
export function settleStreak(stored: Streak | null, claims: Streak[], reviewDays: number[], today: number): Streak {
  const days = reviewDays.filter((day) => day <= today);
  const known = new Set(days);
  /** A clock ahead leaves a run in the future, and a freeze is only for tomorrow at most: neither counts. */
  const clean = (row: Streak): Streak => {
    const unused = row.frozen !== null && (row.frozen > today + 1 || known.has(row.frozen));
    return {
      ...row,
      ...(row.last !== null && row.last > today && { current: 0, last: null }),
      ...(unused && { freezes: row.freezes + 1, frozen: null }),
    };
  };
  return claims.map(clean).reduce(
    (before, claim) => {
      const total = before.freezes + (before.frozen === null ? 0 : 1);
      const merged = mergeStreaks(before, claim);
      // A phone spends freezes, it never adds them.
      const freezes = Math.max(0, Math.min(merged.freezes, total - (merged.frozen === null ? 0 : 1)));
      return withDays({ ...merged, freezes }, days);
    },
    withDays(clean(stored ?? NEW_STREAK), days),
  );
}

const withDays = (row: Streak, days: number[]) => mergeStreaks(row, { ...row, ...fromDays(days, row.frozen) });
