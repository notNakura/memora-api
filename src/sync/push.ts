// POST /sync/push: applies the phone's pending changes (docs/07_sincronizacion.md).
// Only the "Se crean en el teléfono y se suben" tables are accepted. The whole batch runs in one transaction;
// each change has its own savepoint so a rejected change never undoes the others.
import type { Pool, PoolClient } from 'pg';
import { awardBadges, unitGuard } from '../badges/badges.js';
import { withTransaction } from '../db.js';
import { reviewedCard } from '../decks/asked-cards.js';
import { STUDIABLE_CARDS, VISIBLE_DECKS } from '../decks/visibility.js';
import { notifyReport } from '../reports/notices.js';
import { addAnswer, addAttempt, assertNotVoided, isRetake, settleAttempts, updateAttempt } from './attempts.js';
import { type PushedCards, recomputeCardStates, storeStateWithoutHistory } from './card-state.js';
import { SCOPE } from './pull.js';
import { PHONE_DATE, REASONS, reject, Rejected } from './rejections.js';
import { readStreak, updateStreak } from './streak.js';
import type { Streak } from './streak-rules.js';

export const UPLOAD_TABLES = [
  'review_log',
  'challenge',
  'challenge_card',
  'attempt',
  'answer',
  'card_state',
  'streak',
  'error_report',
  'deck_subscription',
] as const;

export type ChangeOp = 'insert' | 'update' | 'delete';
export type Change = { id: number; table: string; op: ChangeOp; recordId: string; payload: Record<string, unknown> };
export type ChangeResult = {
  id: number;
  status: 'applied' | 'duplicate' | 'rejected';
  reason?: string;
  /** Rule 1 kept the server's newer state; the change is settled, the phone gets the winner on pull. */
  conflict?: true;
  /** Integer assigned by the server (error_report). */
  serverId?: number;
};
export type PushResult = { results: ChangeResult[]; conflicts: number };

const DOWNLOAD_TABLES = new Set([
  'institution', 'area', 'membership', 'academic_term', 'subject', 'unit', 'section', 'enrollment',
  'unit_unlock', 'deck_endorsement', 'deck_assignment', 'assessment', 'question', 'assessment_exception',
  'reinforcement_plan', 'plan_card', 'badge', 'user_badge', 'notification',
]);
const ONLINE_ONLY_TABLES = new Set(['deck', 'card', 'card_option']);

/** Every column of the phone is a scalar. An object is not even safe to read as text: its own toString may not be callable. */
const isScalar = (value: unknown) => typeof value !== 'object' || value === null;

/** Columns the phone may write per table (anything else in the payload is ignored). */
const COLUMNS: Record<string, string[]> = {
  review_log: [
    'review_id', 'student_id', 'card_id', 'occurred_at', 'source', 'rating', 'applied_rating', 'response_time_ms',
    'elapsed_days', 'retrievability', 'new_stability', 'new_difficulty', 'challenge_id',
  ],
  challenge: [
    'challenge_id', 'student_id', 'started_at', 'finished_at', 'total_time_sec', 'time_per_question_sec',
    'extra_time_sec', 'pauses',
  ],
  challenge_card: ['challenge_id', 'card_id', 'selected_option_id', 'response_time_ms', 'confirmed'],
  error_report: ['card_id', 'reporter_id', 'reason', 'description', 'reported_at'],
  deck_subscription: ['student_id', 'deck_id', 'subscribed_at', 'exam_date'],
};

/** The owner column must be the caller; it is filled in when the phone left it out. */
function own(payload: Record<string, unknown>, column: string, userId: number) {
  const value = payload[column];
  if (value !== undefined && value !== null && Number(value) !== userId) reject(REASONS.otherPerson);
  payload[column] = userId;
}

function pick(table: string, payload: Record<string, unknown>) {
  const columns = COLUMNS[table].filter((c) => payload[c] !== undefined);
  return { columns, values: columns.map((c) => payload[c]) };
}

/** INSERT ... ON CONFLICT DO NOTHING; returns 'duplicate' when the key already existed. */
async function insertOnce(client: PoolClient, table: string, payload: Record<string, unknown>) {
  const { columns, values } = pick(table, payload);
  const { rowCount } = await client.query(
    `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(', ')})
     ON CONFLICT DO NOTHING`,
    values,
  );
  return rowCount ? 'applied' : 'duplicate';
}

async function updateOwn(
  client: PoolClient,
  table: string,
  allowed: string[],
  key: string,
  payload: Record<string, unknown>,
  userId: number,
) {
  const columns = allowed.filter((c) => payload[c] !== undefined);
  if (!columns.length) return 'applied' as const;
  const { rowCount } = await client.query(
    `UPDATE ${table} SET ${columns.map((c, i) => `${c} = $${i + 3}`).join(', ')}
     WHERE ${key} = $1 AND student_id = $2`,
    [payload[key], userId, ...columns.map((c) => payload[c])],
  );
  if (!rowCount) reject(REASONS.notFound);
  return 'applied' as const;
}

async function assertOwnRow(client: PoolClient, sql: string, params: unknown[]) {
  const { rowCount } = await client.query(sql, params);
  if (!rowCount) reject(REASONS.notFound);
}

async function assertDeckVisible(client: PoolClient, userId: number, deckId: unknown) {
  const { rowCount } = await client.query(`${VISIBLE_DECKS} SELECT 1 FROM visible_deck WHERE deck_id = $2`, [userId, deckId]);
  if (!rowCount) reject(REASONS.deckNotVisible);
}

/**
 * A card can be reported if its deck is visible or came in an assessment (all_deck of the download), its institution is
 * not suspended and it is still in the deck: nobody could attend the report of a deleted one, nor of a personal deck.
 */
async function assertCanReport(client: PoolClient, userId: number, cardId: unknown) {
  // Waits for an edit that is deleting it, and makes the next one wait: it will close this report.
  await client.query('SELECT 1 FROM deck WHERE deck_id = (SELECT deck_id FROM card WHERE card_id = $1) FOR KEY SHARE', [cardId]);
  const { rows } = await client.query<{ suspended: boolean | null; gone: boolean; personal: boolean }>(
    `${SCOPE} SELECT i.status = 'suspended' AS suspended, d.is_deleted OR NOT c.is_active AS gone, d.subject_id IS NULL AS personal
       FROM card c JOIN deck d USING (deck_id) LEFT JOIN subject USING (subject_id) LEFT JOIN area USING (area_id)
       LEFT JOIN institution i USING (institution_id)
      WHERE c.card_id = $2
       AND (c.deck_id IN (SELECT deck_id FROM visible_deck) OR c.deck_id IN (SELECT deck_id FROM all_deck))`,
    [userId, cardId],
  );
  if (!rows[0]) reject(REASONS.deckNotVisible);
  if (rows[0].personal) reject(REASONS.personalDeck);
  if (rows[0].suspended) reject(REASONS.suspended);
  if (rows[0].gone) reject(REASONS.cardGone);
}

/** A question may show a copy of a card its author corrected later: the report is about the card people go on using. */
async function reportedCard(client: PoolClient, cardId: unknown) {
  const { rows } = await client.query<{ id: number }>(`SELECT ${reviewedCard('c')} AS id FROM card c WHERE c.card_id = $1`, [cardId]);
  return rows[0]?.id ?? cardId;
}

/**
 * Cards of the batch whose progress is accepted. Read once, before the first change: a subscription removed later in
 * the same batch still counts, and the changes of the batch cannot vouch for each other.
 */
async function studiableCards(client: PoolClient, userId: number, changes: Change[]) {
  const cardIds = changes.map((c) => c.payload.card_id).filter(isScalar).map(Number).filter((id) => Number.isInteger(id) && id > 0 && id <= 2_147_483_647);
  if (!cardIds.length) return new Set<number>();
  const { rows } = await client.query<{ card_id: number }>(STUDIABLE_CARDS, [userId, [...new Set(cardIds)]]);
  return new Set(rows.map((r) => r.card_id));
}

/**
 * An option of another deck answers the same as one that does not exist. Not only the options the card has now: the ones it
 * had when an assessment asked it are in a copy of the same deck (keepAskedCards), and an offline phone may choose them.
 */
async function assertOptionOfDeck(client: PoolClient, { selected_option_id, card_id }: Record<string, unknown>) {
  if (selected_option_id == null) return;
  await assertOwnRow(
    client,
    `SELECT 1 FROM card_option o JOIN card chosen ON chosen.card_id = o.card_id JOIN card c ON c.deck_id = chosen.deck_id
      WHERE o.option_id = $1 AND c.card_id = $2`,
    [selected_option_id, card_id],
  );
}

/** What the changes leave to settle once, when the whole batch is in. */
type Pushed = PushedCards & { streaks: Map<number, Streak> };
type Outcome = { status: 'applied' | 'duplicate'; conflict?: true; serverId?: number };

/** What the replay needs to trust a review: its UUID, the card and its date. */
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

async function applyChange(
  client: PoolClient,
  change: Change,
  userId: number,
  pushed: Pushed,
  studiable: Set<number>,
): Promise<Outcome> {
  const { table, op } = change;
  const payload = { ...change.payload };
  if (DOWNLOAD_TABLES.has(table)) reject(REASONS.downloadOnly);
  if (ONLINE_ONLY_TABLES.has(table)) reject(REASONS.onlineOnly);
  if (!(UPLOAD_TABLES as readonly string[]).includes(table)) reject(REASONS.unknownTable);
  if (!Object.values(payload).every(isScalar)) reject(REASONS.invalid);

  /** After the insert, so what the server already has is still a duplicate; the savepoint undoes a rejected one. */
  const assertStudiable = () => {
    if (!studiable.has(Number(payload.card_id))) reject(REASONS.deckNotVisible);
  };

  switch (table) {
    case 'review_log': {
      if (op !== 'insert') reject(REASONS.appendOnly);
      own(payload, 'student_id', userId);
      if (payload.source === 'assessment' || payload.source === 'diagnostic' || payload.attempt_id) {
        // The server writes these from the answers when it grades the attempt, so they cannot count twice.
        await assertNotVoided(client, payload.attempt_id, userId);
        await assertOwnRow(client, 'SELECT 1 FROM attempt WHERE attempt_id = $1 AND student_id = $2', [payload.attempt_id, userId]);
        return { status: 'duplicate' };
      }
      if (!UUID.test(String(payload.review_id)) || !PHONE_DATE.test(String(payload.occurred_at)) || !Number.isInteger(payload.card_id)) {
        reject(REASONS.invalid);
      }
      const status = await insertOnce(client, table, payload);
      if (status === 'applied') assertStudiable();
      if (status === 'applied' && payload.source !== 'practice') {
        const cardId = payload.card_id as number;
        const reviews = pushed.reviews.get(cardId) ?? new Set();
        pushed.reviews.set(cardId, reviews.add(String(payload.review_id).toLowerCase()));
      }
      return { status };
    }

    case 'challenge':
      own(payload, 'student_id', userId);
      if (op === 'insert') return { status: await insertOnce(client, table, payload) };
      if (op === 'update') {
        const allowed = COLUMNS.challenge.filter((c) => c !== 'challenge_id' && c !== 'student_id');
        return { status: await updateOwn(client, table, allowed, 'challenge_id', payload, userId) };
      }
      return reject(REASONS.notAllowed);

    case 'challenge_card': {
      if (op !== 'insert') reject(REASONS.notAllowed);
      await assertOwnRow(client, 'SELECT 1 FROM challenge WHERE challenge_id = $1 AND student_id = $2', [
        payload.challenge_id,
        userId,
      ]);
      const status = await insertOnce(client, table, payload);
      if (status === 'applied') {
        assertStudiable();
        await assertOptionOfDeck(client, payload);
      }
      return { status };
    }

    case 'attempt':
      own(payload, 'student_id', userId);
      if (op === 'delete') reject(REASONS.notAllowed);
      return { status: await (op === 'insert' ? addAttempt : updateAttempt)(client, payload, userId) };

    case 'answer':
      if (op !== 'insert') reject(REASONS.notAllowed);
      return { status: await addAnswer(client, payload, userId) };

    case 'card_state': {
      if (op === 'delete') reject(REASONS.notAllowed);
      own(payload, 'student_id', userId);
      if (!Number.isInteger(payload.card_id)) reject(REASONS.invalid);
      const cardId = payload.card_id as number;
      const outcome = await storeStateWithoutHistory(client, userId, cardId, payload);
      assertStudiable(); // a card with a stored state always passes
      if (outcome === 'logged') pushed.states.set(cardId, { changeId: change.id, payload });
      return outcome === 'conflict' ? { status: 'applied', conflict: true } : { status: 'applied' };
    }

    case 'streak': {
      if (op === 'delete') reject(REASONS.notAllowed);
      own(payload, 'student_id', userId);
      // Settled with the reviews when the whole batch is in.
      pushed.streaks.set(change.id, readStreak(payload));
      return { status: 'applied' };
    }

    case 'error_report': {
      if (op !== 'insert') reject(REASONS.notAllowed);
      own(payload, 'reporter_id', userId);
      if (payload.reported_at != null && !PHONE_DATE.test(String(payload.reported_at))) reject(REASONS.invalid);
      payload.card_id = await reportedCard(client, payload.card_id);
      // No UUID here: the server assigns report_id, so a resent report is recognised by its content.
      const same = await client.query<{ report_id: number }>(
        `SELECT report_id FROM error_report WHERE card_id = $1 AND reporter_id = $2 AND reason = $3
           AND reported_at = COALESCE($4::timestamp, reported_at) AND description IS NOT DISTINCT FROM $5`,
        [payload.card_id, userId, payload.reason, payload.reported_at ?? null, payload.description ?? null],
      );
      if (same.rowCount) return { status: 'duplicate', serverId: same.rows[0].report_id };
      await assertCanReport(client, userId, payload.card_id);
      const { columns, values } = pick(table, payload);
      const { rows } = await client.query<{ report_id: number }>(
        `INSERT INTO error_report (${columns.join(', ')}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(', ')})
         RETURNING report_id`,
        values,
      );
      await notifyReport(client, rows[0].report_id);
      return { status: 'applied', serverId: rows[0].report_id };
    }

    case 'deck_subscription':
      own(payload, 'student_id', userId);
      if (op !== 'delete') await assertDeckVisible(client, userId, payload.deck_id);
      if (op === 'insert') return { status: await insertOnce(client, table, payload) };
      if (op === 'update') {
        return { status: await updateOwn(client, table, ['exam_date'], 'deck_id', payload, userId) };
      }
      await client.query('DELETE FROM deck_subscription WHERE student_id = $1 AND deck_id = $2', [
        userId,
        payload.deck_id,
      ]);
      return { status: 'applied' };
  }
  return reject(REASONS.unknownTable);
}

/** PostgreSQL errors that mean "this change's data is wrong", not "the server failed". */
const DATA_ERRORS: Record<string, string> = {
  '23503': REASONS.notFound, // foreign key
  '23505': REASONS.attemptTaken, // unique (only attempt_number can collide after ON CONFLICT DO NOTHING)
  '23514': REASONS.invalid, // check
  '23502': REASONS.invalid, // not null
  '22001': REASONS.invalid, // text longer than its column
  '22021': REASONS.invalid, // null character in a text
  '22P02': REASONS.invalid, // invalid text representation (bad UUID, number)
  '22007': REASONS.invalid, // invalid datetime
  '22008': REASONS.invalid, // datetime out of range
  '22003': REASONS.invalid, // numeric out of range
  '42703': REASONS.invalid, // unknown column
};

export async function pushChanges(pool: Pool, userId: number, device: string, changes: Change[]): Promise<PushResult> {
  return withTransaction(pool, async (client) => {
    const results: ChangeResult[] = [];
    let conflicts = 0;
    const pushed: Pushed = { reviews: new Map(), states: new Map(), graded: [], streaks: new Map() };
    // One push at a time per student: two phones at once must not compute a card without each other's reviews.
    await client.query('SELECT 1 FROM app_user WHERE user_id = $1 FOR NO KEY UPDATE', [userId]);
    const settle = async () => pushed.graded.push(...(await settleAttempts(client, userId)));
    /** Everything so far, as if it had come in its own batch. The states are compared at the end, with all the reviews. */
    const settleSoFar = async () => {
      await settle();
      await recomputeCardStates(client, userId, { ...pushed, states: new Map() });
      pushed.reviews.clear();
      pushed.graded = [];
    };
    /** Without them the reviews are still worth saving; the next sync tries again. */
    const award = async () => {
      await client.query('SAVEPOINT badges');
      try {
        await awardBadges(client, userId);
      } catch (err) {
        console.error('Badges failed:', err);
        await client.query('ROLLBACK TO SAVEPOINT badges');
      }
      await client.query('RELEASE SAVEPOINT badges');
    };
    const studiable = await studiableCards(client, userId, changes);
    const canUndoUnit = unitGuard(client, userId, changes, studiable);
    let hasReviews = false;
    /** Whether a badge may be waiting: at first, from before this batch, because the phone sends before it downloads. */
    let mayOweBadges = true;
    for (const change of changes) {
      // The first attempt and the reviews of its plan may come in this same batch, and they decide whether there is a second.
      if (change.table === 'attempt' && isRetake(change.payload)) await settle();
      if ((await canUndoUnit(change)) && (mayOweBadges || pushed.reviews.size)) {
        if (pushed.reviews.size) await settleSoFar();
        await award();
        mayOweBadges = false;
      }
      await client.query('SAVEPOINT change');
      try {
        const outcome = await applyChange(client, change, userId, pushed, studiable);
        hasReviews ||= pushed.reviews.size > 0;
        await client.query('RELEASE SAVEPOINT change');
        if (outcome.conflict) conflicts += 1;
        results.push({ id: change.id, ...outcome });
        if (change.table === 'deck_subscription') mayOweBadges = true; // without a deck, a unit may be complete
      } catch (err) {
        await client.query('ROLLBACK TO SAVEPOINT change');
        const code = (err as { code?: string }).code;
        if (err instanceof Rejected) results.push({ id: change.id, status: 'rejected', reason: err.message });
        else if (code && DATA_ERRORS[code]) {
          // A card that does not exist fails before assertStudiable: it answers the same as another person's.
          const unknownCard = code === '23503' && 'card_id' in change.payload && !studiable.has(Number(change.payload.card_id));
          results.push({ id: change.id, status: 'rejected', reason: unknownCard ? REASONS.deckNotVisible : DATA_ERRORS[code] });
        }
        else throw err;
      }
    }
    if (changes.some((c) => c.table === 'attempt' || c.table === 'review_log')) await settle();
    const differing = [...(await recomputeCardStates(client, userId, pushed))];
    if (pushed.streaks.size || hasReviews) differing.push(...(await updateStreak(client, userId, pushed.streaks)));
    await award();
    for (const changeId of differing) {
      const result = results.find((r) => r.id === changeId && r.status === 'applied');
      if (result) result.conflict = true;
      conflicts += 1;
    }
    const rejected = results.some((r) => r.status === 'rejected');
    await client.query(
      `INSERT INTO sync_log (user_id, device, records_sent, records_received, conflicts, result)
       VALUES ($1, $2, $3, 0, $4, $5)`,
      [userId, device, changes.length, conflicts, rejected ? 'partial' : 'success'],
    );
    return { results, conflicts };
  });
}
