// POST /sync/push: applies the phone's pending changes (docs/07_sincronizacion.md).
// Only the "Se crean en el teléfono y se suben" tables are accepted. The whole batch runs in one transaction;
// each change has its own savepoint so a rejected change never undoes the others.
import type { Pool, PoolClient } from 'pg';
import { withTransaction } from '../db.js';
import { STUDIABLE_CARDS, VISIBLE_DECKS } from '../decks/visibility.js';
import { type PushedCards, recomputeCardStates, storeStateWithoutHistory } from './card-state.js';
import { SCOPE } from './pull.js';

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

export const REASONS = {
  downloadOnly: 'Esta información solo la cambia el servidor o un administrador.',
  onlineOnly: 'Los mazos y tarjetas se publican con conexión desde el editor.',
  unknownTable: 'Esta información no se sincroniza.',
  notAllowed: 'Esta operación no está permitida.',
  appendOnly: 'El historial de repasos solo agrega filas.',
  otherPerson: 'No puedes enviar datos de otra persona.',
  notFound: 'No encontramos el registro relacionado con este cambio.',
  noAccess: 'No tienes acceso a esa evaluación.',
  deckNotVisible: 'Ese mazo ya no está disponible para ti.',
  suspended: 'La institución está suspendida: no acepta cambios.',
  late: 'La evaluación ya había cerrado cuando empezaste el intento.',
  attemptTaken: 'Ese intento ya se había registrado.',
  invalid: 'Los datos de este cambio no son válidos.',
} as const;

const DOWNLOAD_TABLES = new Set([
  'institution', 'area', 'membership', 'academic_term', 'subject', 'unit', 'section', 'enrollment',
  'unit_unlock', 'deck_endorsement', 'deck_assignment', 'assessment', 'question', 'assessment_exception',
  'reinforcement_plan', 'plan_card', 'badge', 'user_badge', 'notification',
]);
const ONLINE_ONLY_TABLES = new Set(['deck', 'card', 'card_option']);

/** Columns the phone may write per table (anything else in the payload is ignored). */
const COLUMNS: Record<string, string[]> = {
  review_log: [
    'review_id', 'student_id', 'card_id', 'occurred_at', 'source', 'rating', 'applied_rating', 'response_time_ms',
    'elapsed_days', 'retrievability', 'new_stability', 'new_difficulty', 'challenge_id', 'attempt_id',
  ],
  challenge: [
    'challenge_id', 'student_id', 'started_at', 'finished_at', 'total_time_sec', 'time_per_question_sec',
    'extra_time_sec', 'pauses',
  ],
  challenge_card: ['challenge_id', 'card_id', 'selected_option_id', 'response_time_ms', 'confirmed'],
  attempt: [
    'attempt_id', 'assessment_id', 'student_id', 'attempt_number', 'started_at', 'finished_at', 'mastery_pct',
    'grade', 'extra_time_sec',
  ],
  answer: ['attempt_id', 'question_id', 'selected_option_id', 'is_correct', 'response_time_ms'],
  streak: ['current_days', 'best_streak', 'last_activity_date', 'freezes_available', 'last_freeze_date'],
  error_report: ['card_id', 'reporter_id', 'reason', 'description', 'reported_at'],
  deck_subscription: ['student_id', 'deck_id', 'subscribed_at', 'exam_date'],
};

class Rejected extends Error {}
const reject = (reason: string): never => {
  throw new Rejected(reason);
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

/** Never a draft. Rule 2: valid when started_at is before assessment.closes_at, or the student's exception new_closes_at. */
async function checkAttempt(client: PoolClient, payload: Record<string, unknown>, userId: number) {
  const { rows } = await client.query<{ allowed: boolean; suspended: boolean; on_time: boolean }>(
    `SELECT a.status <> 'draft' AND (a.type = 'diagnostic' OR EXISTS (
               SELECT 1 FROM enrollment e
                WHERE e.section_id = a.section_id AND e.student_id = $2 AND e.status = 'active')) AS allowed,
            i.status = 'suspended' AS suspended,
            (COALESCE(x.new_closes_at, a.closes_at) IS NULL
             OR $3::timestamp < COALESCE(x.new_closes_at, a.closes_at)) AS on_time
       FROM assessment a
       JOIN deck d ON d.deck_id = a.deck_id
       JOIN subject s ON s.subject_id = d.subject_id
       JOIN area ar ON ar.area_id = s.area_id
       JOIN institution i ON i.institution_id = ar.institution_id
       LEFT JOIN assessment_exception x ON x.assessment_id = a.assessment_id AND x.student_id = $2
      WHERE a.assessment_id = $1`,
    [payload.assessment_id, userId, payload.started_at ?? null],
  );
  const row = rows[0];
  if (!row || !row.allowed) reject(REASONS.noAccess);
  if (row.suspended) reject(REASONS.suspended);
  if (!payload.started_at || !row.on_time) reject(REASONS.late);
}

async function assertDeckVisible(client: PoolClient, userId: number, deckId: unknown) {
  const { rowCount } = await client.query(`${VISIBLE_DECKS} SELECT 1 FROM visible_deck WHERE deck_id = $2`, [userId, deckId]);
  if (!rowCount) reject(REASONS.deckNotVisible);
}

/** A card can be reported if its deck is visible or came in an assessment (all_deck of the download). */
async function assertCardVisible(client: PoolClient, userId: number, cardId: unknown) {
  const { rowCount } = await client.query(
    `${SCOPE} SELECT 1 FROM card c WHERE c.card_id = $2
       AND (c.deck_id IN (SELECT deck_id FROM visible_deck) OR c.deck_id IN (SELECT deck_id FROM all_deck))`,
    [userId, cardId],
  );
  if (!rowCount) reject(REASONS.deckNotVisible);
}

/**
 * Cards of the batch whose progress is accepted. Read once, before the first change: a subscription removed later in
 * the same batch still counts, and the changes of the batch cannot vouch for each other.
 */
async function studiableCards(client: PoolClient, userId: number, changes: Change[]) {
  const cardIds = changes.map((c) => Number(c.payload.card_id)).filter((id) => Number.isInteger(id) && id > 0 && id <= 2_147_483_647);
  if (!cardIds.length) return new Set<number>();
  const { rows } = await client.query<{ card_id: number }>(STUDIABLE_CARDS, [userId, [...new Set(cardIds)]]);
  return new Set(rows.map((r) => r.card_id));
}

type Outcome = { status: 'applied' | 'duplicate'; conflict?: true; serverId?: number };

/** What the replay needs to trust a review: its UUID, the card and an ISO date in UTC of this or the last century. */
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const REVIEW_DATE = /^(19|20)\d{2}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d+)?Z?$/;

async function applyChange(
  client: PoolClient,
  change: Change,
  userId: number,
  pushed: PushedCards,
  studiable: Set<number>,
): Promise<Outcome> {
  const { table, op } = change;
  const payload = { ...change.payload };
  if (DOWNLOAD_TABLES.has(table)) reject(REASONS.downloadOnly);
  if (ONLINE_ONLY_TABLES.has(table)) reject(REASONS.onlineOnly);
  if (!(UPLOAD_TABLES as readonly string[]).includes(table)) reject(REASONS.unknownTable);

  /** After the insert, so what the server already has is still a duplicate; the savepoint undoes a rejected one. */
  const assertStudiable = () => {
    if (!studiable.has(Number(payload.card_id))) reject(REASONS.deckNotVisible);
  };

  switch (table) {
    case 'review_log': {
      if (op !== 'insert') reject(REASONS.appendOnly);
      own(payload, 'student_id', userId);
      if (!UUID.test(String(payload.review_id)) || !REVIEW_DATE.test(String(payload.occurred_at)) || !Number.isInteger(payload.card_id)) {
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
      if (status === 'applied') assertStudiable();
      return { status };
    }

    case 'attempt':
      own(payload, 'student_id', userId);
      if (op === 'insert') {
        const exists = await client.query('SELECT 1 FROM attempt WHERE attempt_id = $1', [payload.attempt_id]);
        if (exists.rowCount) return { status: 'duplicate' };
        await checkAttempt(client, payload, userId);
        const { columns, values } = pick(table, payload);
        await client.query(
          `INSERT INTO attempt (${columns.join(', ')}, synced_at)
           VALUES (${columns.map((_, i) => `$${i + 1}`).join(', ')}, LOCALTIMESTAMP)`,
          values,
        );
        return { status: 'applied' };
      }
      if (op === 'update') {
        const allowed = ['finished_at', 'mastery_pct', 'grade', 'extra_time_sec'];
        return { status: await updateOwn(client, table, allowed, 'attempt_id', payload, userId) };
      }
      return reject(REASONS.notAllowed);

    case 'answer':
      if (op !== 'insert') reject(REASONS.notAllowed);
      await assertOwnRow(client, 'SELECT 1 FROM attempt WHERE attempt_id = $1 AND student_id = $2', [
        payload.attempt_id,
        userId,
      ]);
      return { status: await insertOnce(client, table, payload) };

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
      const { columns, values } = pick(table, payload);
      // The newest activity date wins; an older device state is a conflict settled by the server.
      const { rowCount } = await client.query(
        `INSERT INTO streak (student_id${columns.map((c) => `, ${c}`).join('')})
         VALUES ($1${columns.map((_, i) => `, $${i + 2}`).join('')})
         ON CONFLICT (student_id) DO UPDATE SET ${
           columns.length ? columns.map((c) => `${c} = EXCLUDED.${c}`).join(', ') : 'student_id = EXCLUDED.student_id'
         }
         WHERE streak.last_activity_date IS NULL OR EXCLUDED.last_activity_date IS NULL
            OR EXCLUDED.last_activity_date >= streak.last_activity_date`,
        [userId, ...values],
      );
      return rowCount ? { status: 'applied' } : { status: 'applied', conflict: true };
    }

    case 'error_report': {
      if (op !== 'insert') reject(REASONS.notAllowed);
      own(payload, 'reporter_id', userId);
      // No UUID here: the server assigns report_id, so a resent report is recognised by its content.
      const same = await client.query<{ report_id: number }>(
        `SELECT report_id FROM error_report WHERE card_id = $1 AND reporter_id = $2 AND reason = $3
           AND reported_at = COALESCE($4::timestamp, reported_at) AND description IS NOT DISTINCT FROM $5`,
        [payload.card_id, userId, payload.reason, payload.reported_at ?? null, payload.description ?? null],
      );
      if (same.rowCount) return { status: 'duplicate', serverId: same.rows[0].report_id };
      await assertCardVisible(client, userId, payload.card_id);
      const { columns, values } = pick(table, payload);
      const { rows } = await client.query<{ report_id: number }>(
        `INSERT INTO error_report (${columns.join(', ')}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(', ')})
         RETURNING report_id`,
        values,
      );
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
    const pushed: PushedCards = { reviews: new Map(), states: new Map() };
    // One push at a time per student: two phones at once must not compute a card without each other's reviews.
    await client.query('SELECT 1 FROM app_user WHERE user_id = $1 FOR NO KEY UPDATE', [userId]);
    const studiable = await studiableCards(client, userId, changes);
    for (const change of changes) {
      await client.query('SAVEPOINT change');
      try {
        const outcome = await applyChange(client, change, userId, pushed, studiable);
        await client.query('RELEASE SAVEPOINT change');
        if (outcome.conflict) conflicts += 1;
        results.push({ id: change.id, ...outcome });
      } catch (err) {
        await client.query('ROLLBACK TO SAVEPOINT change');
        const code = (err as { code?: string }).code;
        if (err instanceof Rejected) results.push({ id: change.id, status: 'rejected', reason: err.message });
        else if (code && DATA_ERRORS[code]) results.push({ id: change.id, status: 'rejected', reason: DATA_ERRORS[code] });
        else throw err;
      }
    }
    for (const changeId of await recomputeCardStates(client, userId, pushed)) {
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
