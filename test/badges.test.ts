// Badges by /sync/push and /sync/pull (RF-22, CU-15). Sample data: María (2) teaches Sección 1; every test has a new
// student there. Unit 1 is empty at first, so each test decides which of its cards the student studies.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { addMissingBadges } from '../src/badges/badges.js';
import { dayNumber, localDay } from '../src/sync/local-day.js';
import { type Row, setupAssessments } from './fixtures/assessments.js';
import { answersOf, attemptChanges, type Change, phoneOf } from './fixtures/attempts.js';
import { signUpComplete } from './helpers.js';

let t: Awaited<ReturnType<typeof setupAssessments>>;
let phone: ReturnType<typeof phoneOf>;
let ana: { id: number; accessToken: string };
beforeAll(async () => {
  t = await setupAssessments();
  phone = phoneOf(t);
  await addMissingBadges(t.ctx.pool);
});
afterAll(() => t.close());
beforeEach(async () => {
  await t.query('DELETE FROM deck_assignment');
  ana = await signUpComplete(t.ctx);
  await t.query(`INSERT INTO membership (user_id, institution_id, role) VALUES ($1, 1, 'student')`, [ana.id]);
  await t.query('INSERT INTO enrollment (section_id, student_id) VALUES (1, $1)', [ana.id]);
});

const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
const earned = async () =>
  (await t.query('SELECT code FROM user_badge JOIN badge USING (badge_id) WHERE student_id = $1 ORDER BY code', [ana.id])).map((b) => b.code);
/** A deck with `count` cards of unit 1, assigned to the section of the student unless told otherwise. */
async function unitDeck(count: number, assign = true) {
  const deck = await t.createDeck([count], assign);
  const cards = (await t.query('SELECT card_id FROM card WHERE deck_id = $1 AND unit_id = 1 ORDER BY card_id', [deck.deckId])).map((c) => c.card_id as number);
  return { deckId: deck.deckId as number, cards };
}
/** One step from Dominada: strong, with an average of 5 s. */
const setState = (cards: number[], status = 'review', studentId = ana.id) =>
  t.query(
    `INSERT INTO card_state (student_id, card_id, status, stability, difficulty, last_review_at, due_at, avg_response_ms)
     SELECT $1, unnest($2::int[]), $3, 40, 5, LOCALTIMESTAMP - INTERVAL '40 days', LOCALTIMESTAMP, 5000`,
    [studentId, cards, status],
  );
const review = (cardId: number, rating = 3, more: Row = {}): Change => {
  const review_id = randomUUID();
  const memory = more.source === 'practice' ? {} : { new_stability: 60, new_difficulty: 5 };
  const payload = {
    ...{ review_id, card_id: cardId, occurred_at: daysAgo(0.5), source: 'review', rating, applied_rating: rating },
    ...{ response_time_ms: 2000, elapsed_days: 39.5, retrievability: 0.9, ...memory, ...more },
  };
  return { table: 'review_log', op: 'insert', recordId: review_id, payload };
};
const subscription = (op: string, deckId: number): Change => ({
  table: 'deck_subscription', op, recordId: `${ana.id}:${deckId}`, payload: { student_id: ana.id, deck_id: deckId },
});
const send = async (...changes: Change[]) => {
  const results = await phone.push(ana.accessToken, changes);
  expect(results.filter((r) => r.status === 'rejected')).toEqual([]);
};

it('awards the unit with the review that masters its last active card, once and for good', async () => {
  const [first, second] = [await unitDeck(2), await unitDeck(2)];
  const [a, b, c, removed] = [...first.cards, ...second.cards];
  await t.query('UPDATE card SET is_active = FALSE WHERE card_id = $1', [removed]);
  await setState([a, b, c]);
  await send(review(a), review(b));
  expect(await earned()).toEqual([]); // the other deck has a card of the same unit
  await send(review(c, 3, { source: 'practice' }));
  expect(await earned()).toEqual([]);
  await send(review(c));
  expect(await earned()).toEqual(['UNIT_MASTERED']);

  const { user_badge: [before] } = await t.pull(ana.accessToken);
  await send(review(a, 1, { occurred_at: daysAgo(0) }));
  await unitDeck(3);
  const { user_badge, badge } = await t.pull(ana.accessToken);
  expect(user_badge).toEqual([before]);
  expect(badge.map((x) => x.code).sort()).toEqual(['FIRST_CHALLENGE', 'STREAK_7', 'UNIT_MASTERED']);
});

it('awards what a batch earned before undoing it, as if each change had come alone', async () => {
  const undoing: ((deck: { deckId: number; cards: number[] }) => Promise<Change[]>)[] = [
    async ({ cards }) => [review(cards[0], 1, { occurred_at: daysAgo(0.1) })],
    async ({ cards }) => [review(cards[0], 1, { occurred_at: daysAgo(0.1), source: 'challenge' })],
    async () => {
      const other = await unitDeck(1, false);
      await t.query(`UPDATE deck SET visibility = 'institution' WHERE deck_id = $1`, [other.deckId]);
      return [subscription('insert', other.deckId)];
    },
    async ({ deckId }) => attemptChanges(await phone.publish(deckId, { questionCount: 4 }), { answers: answersOf(4, false) }),
  ];
  for (const undo of undoing) {
    await t.query('DELETE FROM deck_assignment');
    await t.query('DELETE FROM user_badge WHERE student_id = $1', [ana.id]);
    await t.query('DELETE FROM deck_subscription WHERE student_id = $1', [ana.id]);
    const deck = await unitDeck(4);
    await setState(deck.cards);
    await send(...deck.cards.map((id) => review(id)), ...(await undo(deck)));
    expect(await earned()).toEqual(['UNIT_MASTERED']);
  }
});

it('awards what was already met before a first batch that undoes it: the phone sends before it downloads', async () => {
  const other = await unitDeck(1, false);
  const undoing: ((deck: { deckId: number; cards: number[] }) => Promise<Change[]>)[] = [
    async ({ cards }) => [review(cards[0], 1)],
    async ({ deckId }) => attemptChanges(await phone.publish(deckId, { questionCount: 4 }), { answers: answersOf(4, false) }),
    // The unit is complete only between both changes: without the deck whose card is not mastered.
    async ({ cards }) => {
      await t.query(`UPDATE deck SET visibility = 'institution' WHERE deck_id = $1`, [other.deckId]);
      await t.query('INSERT INTO deck_subscription (student_id, deck_id) VALUES ($1, $2)', [ana.id, other.deckId]);
      return [subscription('delete', other.deckId), review(cards[0], 1)];
    },
  ];
  for (const undo of undoing) {
    await t.query('DELETE FROM deck_assignment');
    await t.query('DELETE FROM user_badge WHERE student_id = $1', [ana.id]);
    const deck = await unitDeck(4);
    await setState(deck.cards, 'mastered');
    await send(...(await undo(deck)));
    expect(await t.query(`SELECT 1 FROM card_state WHERE student_id = $1 AND card_id = ANY($2) AND status <> 'mastered'`, [ana.id, deck.cards])).not.toEqual([]);
    expect(await earned()).toEqual(['UNIT_MASTERED']);
  }
});

it('saves the reviews even if the badges fail', async () => {
  const { cards: [card] } = await unitDeck(1);
  await setState([card], 'mastered');
  await t.query('ALTER TABLE user_badge RENAME TO user_badge_away');
  const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    await send(review(card));
    expect(quiet).toHaveBeenCalled();
  } finally {
    quiet.mockRestore();
    await t.query('ALTER TABLE user_badge_away RENAME TO user_badge');
  }
  expect(await t.query('SELECT 1 FROM review_log WHERE student_id = $1', [ana.id])).toHaveLength(1);
  await t.pull(ana.accessToken);
  expect(await earned()).toEqual(['UNIT_MASTERED']);
});

it('an assessment settles the badge too, and the copy it keeps of a corrected card does not count', async () => {
  const { deckId, cards } = await unitDeck(4);
  await setState(cards, 'mastered');
  const assessment = await phone.publish(deckId, { questionCount: 4 });
  const { rows } = await t.ctx.pool.query('SELECT * FROM card WHERE card_id = $1', [cards[0]]);
  await t.query(
    `INSERT INTO card (deck_id, unit_id, type, front, back, is_active) VALUES ($1, 1, 'basic', $2, $3, FALSE)`,
    [deckId, rows[0].front, rows[0].back],
  );
  await send(...attemptChanges(assessment, { answers: answersOf(4, true) }));
  expect(await earned()).toEqual(['UNIT_MASTERED']);
});

it('gives it on the next download to whoever already met it, without repeating it when requests coincide', async () => {
  const { cards } = await unitDeck(3);
  await setState(cards, 'mastered');
  await t.query('INSERT INTO streak (student_id, current_days, best_streak, last_activity_date) VALUES ($1, 2, 9, CURRENT_DATE)', [ana.id]);
  await Promise.all([t.pull(ana.accessToken), t.pull(ana.accessToken), send(review(cards[0])), send(review(cards[1])), t.pull(ana.accessToken)]);
  expect(await earned()).toEqual(['STREAK_7', 'UNIT_MASTERED']);
  expect((await t.pull(ana.accessToken)).user_badge).toHaveLength(2);
});

it('does not count decks they do not study or can no longer see, nor cards without a unit', async () => {
  const { deckId, cards } = await unitDeck(2, false);
  await setState(cards, 'mastered');
  const nothing = async () => {
    await t.pull(ana.accessToken);
    expect(await earned()).toEqual([]);
  };
  await nothing(); // visible in the section, but not added
  await t.query('INSERT INTO deck_subscription (student_id, deck_id) VALUES ($1, $2)', [ana.id, deckId]);
  const undone: [string, string][] = [
    [`UPDATE deck SET is_hidden = TRUE WHERE deck_id = ${deckId}`, `UPDATE deck SET is_hidden = FALSE WHERE deck_id = ${deckId}`],
    [`UPDATE deck SET visibility = 'private' WHERE deck_id = ${deckId}`, `UPDATE deck SET visibility = 'section' WHERE deck_id = ${deckId}`],
    [`UPDATE deck SET is_deleted = TRUE WHERE deck_id = ${deckId}`, `UPDATE deck SET is_deleted = FALSE WHERE deck_id = ${deckId}`],
    [`UPDATE institution SET status = 'suspended' WHERE institution_id = 1`, `UPDATE institution SET status = 'active' WHERE institution_id = 1`],
    [`UPDATE membership SET status = 'removed' WHERE user_id = ${ana.id}`, `UPDATE membership SET status = 'active' WHERE user_id = ${ana.id}`],
    [`UPDATE card SET unit_id = NULL WHERE card_id IN (${cards})`, `UPDATE card SET unit_id = 1 WHERE card_id IN (${cards})`],
  ];
  for (const [lose, recover] of undone) {
    await t.query(lose);
    await nothing();
    await t.query(recover);
  }
  await t.pull(ana.accessToken);
  expect(await earned()).toEqual(['UNIT_MASTERED']);
});

it('awards seven days in a row, not six, and keeps the badge when the streak is lost', async () => {
  const { cards: [card] } = await unitDeck(1);
  const noon = (ago: number) => new Date((dayNumber(localDay(new Date())) - ago) * 86_400_000 + 16 * 3_600_000).toISOString();
  const days = (...ago: number[]) => ago.map((n) => review(card, 3, { occurred_at: noon(n), new_stability: 3 }));
  await send(...days(20, 19, 18, 17, 16, 15));
  expect(await earned()).toEqual([]);
  await send(...days(14, 2));
  expect(await earned()).toEqual(['STREAK_7']);
});

it('awards the first challenge that ends with every card confirmed', async () => {
  const { deckId, cards } = await unitDeck(2);
  const challenge = (confirmed: boolean[]): Change[] => {
    const challenge_id = randomUUID();
    const change = (table: string, op: string, payload: Row) => ({ table, op, recordId: challenge_id, payload: { challenge_id, ...payload } });
    return [
      change('challenge', 'insert', { started_at: daysAgo(0) }),
      ...confirmed.map((ok, i) => change('challenge_card', 'insert', { card_id: cards[i], response_time_ms: 2000, confirmed: ok })),
      change('challenge', 'update', { finished_at: daysAgo(0) }),
    ];
  };
  await send(...challenge([true, false]), ...challenge([]), ...challenge([true, true]).slice(0, -1));
  expect(await earned()).toEqual([]);
  await t.query('UPDATE deck SET is_hidden = TRUE WHERE deck_id = $1', [deckId]);
  await send(...challenge([true, true]));
  expect(await earned()).toEqual([]); // not for what they can no longer see
  await t.query('UPDATE deck SET is_hidden = FALSE WHERE deck_id = $1', [deckId]);
  await send();
  expect(await earned()).toEqual(['FIRST_CHALLENGE']);
});

it('adds the missing badges to a database that already exists, without touching the others', async () => {
  const before = await t.query('SELECT * FROM badge ORDER BY badge_id');
  await addMissingBadges(t.ctx.pool);
  expect(await t.query('SELECT * FROM badge ORDER BY badge_id')).toEqual(before);
  expect(before.map((b) => b.code)).toEqual(['UNIT_MASTERED', 'STREAK_7', 'FIRST_CHALLENGE']);
});

it('an impossible card or stability rejects only its change', async () => {
  const { cards: [card] } = await unitDeck(1);
  const results = await phone.push(ana.accessToken, [review(card), review(9_999_999_999, 1), review(card, 3, { new_stability: { toString: 1 } }), review(card, 1)]);
  expect(results.map((r) => r.status)).toEqual(['applied', 'rejected', 'rejected', 'applied']);
});
