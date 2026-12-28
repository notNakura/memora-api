// Conflict rule 1 (docs/07_sincronizacion.md) without the database: the memory of a card is its review_log replayed
// through FSRS in chronological order. Everything the next review needs is in card_state, so reviews that arrive in
// order continue from it and only a late one makes the history be replayed.
import {
  applyReview, type CardMemory, intervalFor, LEECH_LAPSES, MASTERED_STABILITY_DAYS, NEW_CARD, type Rating, TYPING_STABILITY_DAYS,
} from './fsrs.js';

export type ReviewSource = 'review' | 'diagnostic' | 'challenge' | 'assessment' | 'reinforcement';

/** A row of review_log that schedules (free practice is never replayed). */
export type LoggedReview = {
  source: ReviewSource;
  rating: Rating;
  /** Rating the phone used after its time correction. */
  appliedRating: Rating;
  responseTimeMs: number;
  at: Date;
  elapsedDays: number;
  /** The phone already had a memory of the card, so this was not its first review. */
  hadMemory: boolean;
  newStability: number;
  newDifficulty: number;
  /** Arrived in this batch: the stored card_state does not include it yet. */
  added: boolean;
};

type RetentionAt = (at: Date) => number;

const DAY_MS = 86_400_000;
/** A failed card comes back within minutes. */
const RELEARN_MS = 5 * 60_000;
/** elapsed_days has two decimals: two phones that continued from the same review can differ in this much. */
const ELAPSED_TOLERANCE_MS = 0.01 * DAY_MS;

/** Answers of an assessment: right is Good and wrong is Again. */
const isExam = ({ source }: Pick<LoggedReview, 'source'>) => source === 'assessment' || source === 'diagnostic';

/**
 * One review with the rule of its source (docs/05_logica_fsrs.md); the one of the challenge belongs here too. Reading
 * an exam question takes longer than recalling a card, so its time neither turns a Good into a Hard nor moves the
 * average: it only counts as the first average of the card. A new card the student knew in the diagnostic skips learning:
 * it goes to review with the first stability of a Good (CU-09).
 */
export function applyLogged(memory: CardMemory, review: Pick<LoggedReview, 'source' | 'rating' | 'responseTimeMs' | 'at'>, retentionAt: RetentionAt) {
  const { rating, at } = review;
  const responseTimeMs = isExam(review) ? (memory.avgResponseMs ?? review.responseTimeMs) : review.responseTimeMs;
  const retention = retentionAt(at);
  const result = applyReview(memory, { rating, responseTimeMs, at, retention });
  if (review.source !== 'diagnostic' || rating === 1 || result.memory.status !== 'learning') return result;
  const intervalDays = intervalFor(result.memory.stability!, retention);
  const dueAt = new Date(at.getTime() + intervalDays * DAY_MS);
  return { ...result, intervalDays, memory: { ...result.memory, status: 'review' as const, dueAt } };
}

const play = (from: CardMemory, reviews: LoggedReview[], retentionAt: RetentionAt) =>
  reviews.reduce((memory, review) => applyLogged(memory, review, retentionAt).memory, from);

/** Same position in the history. The retention only moves due_at, so due_at is not compared. */
export const sameProgress = (a: CardMemory, b: CardMemory) =>
  a.lastReviewAt?.getTime() === b.lastReviewAt?.getTime() &&
  a.stability === b.stability &&
  a.difficulty === b.difficulty &&
  a.lapses === b.lapses;

/** What came before a review whose previous history is not in review_log. */
type LostHistory = { lapses: number; average: number | null; wasLearning: boolean; mastered: boolean };

/** Memory right after `review`, from the values its phone computed on top of the lost history. */
function memoryAfter(review: LoggedReview, lost: LostHistory, retentionAt: RetentionAt): CardMemory {
  const { lapses, average, wasLearning, mastered } = lost;
  const failed = review.rating === 1;
  // Hard keeps a card in learning; the other successes take it out.
  const learning = failed || (wasLearning && review.appliedRating === 2);
  const averageBefore = average ?? review.responseTimeMs;
  const time = isExam(review) ? averageBefore : review.responseTimeMs;
  const untilDue = learning ? RELEARN_MS : intervalFor(review.newStability, retentionAt(review.at)) * DAY_MS;
  return {
    status: learning ? 'learning' : mastered && review.newStability > MASTERED_STABILITY_DAYS ? 'mastered' : 'review',
    stability: review.newStability,
    difficulty: review.newDifficulty,
    format: review.newStability > TYPING_STABILITY_DAYS ? 'typing' : 'choice',
    lastReviewAt: review.at,
    dueAt: new Date(review.at.getTime() + untilDue),
    lapses: lapses + (failed ? 1 : 0),
    avgResponseMs: Math.max(1, Math.round(averageBefore + 0.25 * (time - averageBefore))),
    isLeech: lapses + (failed ? 1 : 0) >= LEECH_LAPSES,
  };
}

/**
 * Start of a card whose first reviews are not in review_log: the oldest review that continued from the lost history,
 * with the values its phone computed. Failures and average time come from undoing the known reviews on `current`
 * (the average is exact to about 2 ms, because it is stored rounded). Null when that does not explain `current`.
 * Known limit: if the oldest review is a Hard that arrives late, the log cannot tell whether the card was in learning.
 */
function startWithoutHistory(current: CardMemory, reviews: LoggedReview[], retentionAt: RetentionAt) {
  const known = reviews.filter((r) => !r.added);
  const first = known[0];
  if (!first?.hadMemory || current.avgResponseMs === null) return null;

  const lapses = current.lapses - known.filter((r) => r.rating === 1).length;
  // Inverse of the moving average: average + 0.25 · (time − average).
  const average = known.reduceRight((avg, r) => (isExam(r) ? avg : Math.max(1, (4 * avg - r.responseTimeMs) / 3)), current.avgResponseMs);

  const baseOf = (r: LoggedReview) => r.at.getTime() - r.elapsedDays * DAY_MS;
  const start = reviews.find(
    (r) => r === first || (r.hadMemory && Math.abs(baseOf(r) - baseOf(first)) <= ELAPSED_TOLERANCE_MS),
  )!;
  // The late reviews are older than the lost history: they are already behind `current`.
  const late = reviews.filter((r) => r.added && r.at <= current.lastReviewAt!);
  if (late.every((r) => reviews.indexOf(r) < reviews.indexOf(start))) return null;

  // The log does not say whether the card was in learning: the option that explains `current` is the right one.
  for (const wasLearning of [false, true]) {
    const lost = { lapses, average, wasLearning, mastered: current.status === 'mastered' };
    if (lapses >= 0 && sameProgress(play(memoryAfter(first, lost, retentionAt), known.slice(1), retentionAt), current)) {
      return { memory: memoryAfter(start, lost, retentionAt), rest: reviews.slice(reviews.indexOf(start) + 1) };
    }
  }
  return null;
}

/**
 * Memory that comes only from the log. When its oldest review is not the first one of the card (that one was rejected
 * or has not arrived yet), it starts from what the phone computed on it.
 */
function rebuild(reviews: LoggedReview[], retentionAt: RetentionAt): CardMemory {
  if (!reviews[0]?.hadMemory) return play(NEW_CARD, reviews, retentionAt);
  const lost = { lapses: 0, average: null, wasLearning: false, mastered: false };
  return play(memoryAfter(reviews[0], lost, retentionAt), reviews.slice(1), retentionAt);
}

/** What the card was just before `at`: where the server starts to compute a review that the phone does not send. */
export function memoryBefore(current: CardMemory | null, reviews: LoggedReview[], at: Date, retentionAt: RetentionAt): CardMemory {
  const earlier = reviews.filter((r) => r.at < at);
  const later = reviews.find((r) => !r.added && r.at >= at);
  if (!later) return replay(current, earlier, retentionAt);
  // The stored state already counts later reviews. If what came before is lost, that state is the closest thing left.
  return !earlier.length && later.hadMemory && current ? current : rebuild(earlier, retentionAt);
}

/** Memory of a card after `reviews`: its whole scheduling history in chronological order, with the new ones marked. */
export function replay(current: CardMemory | null, reviews: LoggedReview[], retentionAt: RetentionAt): CardMemory {
  const known = reviews.filter((r) => !r.added);
  const fromLog = rebuild(known, retentionAt);
  const explained =
    !current ||
    (sameProgress(fromLog, current) && fromLog.avgResponseMs === current.avgResponseMs && fromLog.status === current.status);
  if (explained) return rebuild(reviews, retentionAt);

  // The card had a state that review_log does not explain: it is kept as the starting point, never restarted.
  const { lastReviewAt } = current;
  const inOrder = reviews.filter((r) => r.added && (!lastReviewAt || r.at > lastReviewAt));
  if (known.length + inOrder.length < reviews.length) {
    const start = startWithoutHistory(current, reviews, retentionAt);
    if (start) return play(start.memory, start.rest, retentionAt);
  }
  return play(current, inOrder, retentionAt);
}
