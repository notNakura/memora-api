// Offline sync (docs/07_sincronizacion.md): GET /sync/pull and POST /sync/push.
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTokenService } from '../src/auth/tokens.js';
import { createTestContext } from './helpers.js';

type Ctx = Awaited<ReturnType<typeof createTestContext>>;
type Row = Record<string, unknown>;

/** Access token of a sample user of db/schema.sql (3 Luis, 4 Carla, 2 María the teacher). */
async function tokenOf(ctx: Ctx, userId: number) {
  const { rows } = await ctx.pool.query('SELECT password_hash FROM app_user WHERE user_id = $1', [userId]);
  const tokens = createTokenService(ctx.config.jwtSecret, {
    access: ctx.config.accessTokenTtl,
    refresh: ctx.config.refreshTokenTtl,
  });
  return (await tokens.issue(userId, rows[0].password_hash)).accessToken;
}

const pull = (ctx: Ctx, token: string, since?: string) =>
  request(ctx.app)
    .get('/sync/pull')
    .query(since ? { since } : {})
    .set('Authorization', `Bearer ${token}`);

const push = (ctx: Ctx, token: string, changes: unknown[]) =>
  request(ctx.app).post('/sync/push').set('Authorization', `Bearer ${token}`).send({ device: 'Android – test', changes });

const ids = (rows: Row[], key: string) => rows.map((r) => r[key]).sort();

describe('GET /sync/pull', () => {
  let ctx: Ctx;
  let luis: string;
  beforeAll(async () => {
    ctx = await createTestContext();
    luis = await tokenOf(ctx, 3);
    // An institution Luis does not belong to, with its own area: it must never reach his phone.
    await ctx.pool.query(
      `INSERT INTO institution (name, type, join_code, join_mode, created_by) VALUES ('Ajena', 'institute', 'AJENA234', 'open', 1);
       INSERT INTO area (institution_id, name) VALUES (3, 'Área ajena');`,
    );
  });
  afterAll(async () => {
    await ctx.close();
  });

  it('requires a session', async () => {
    const res = await request(ctx.app).get('/sync/pull');
    expect(res.status).toBe(401);
  });

  it('returns only the rows of the caller institutions and their own private rows, plus a cursor', async () => {
    const res = await pull(ctx, luis);
    expect(res.status).toBe(200);
    expect(typeof res.body.cursor).toBe('string');
    const t = res.body.tables as Record<string, Row[]>;

    expect(ids(t.institution, 'institution_id')).toEqual([1, 2]);
    expect(ids(t.area, 'area_id')).toEqual([1, 2, 3]);
    expect(t.membership.every((m) => m.user_id === 3)).toBe(true);
    expect(ids(t.membership, 'institution_id')).toEqual([1, 2]);
    expect(t.enrollment.every((e) => e.student_id === 3)).toBe(true);
    expect(t.enrollment).toHaveLength(1);
    expect(t.unit_unlock).toEqual([]); // Carla's unlock is hers
    expect(t.assessment_exception).toEqual([]); // Carla's exception is hers
    expect(t.notification.every((n) => n.user_id === 3)).toBe(true);
    expect(t.notification).toHaveLength(2);
    expect(t.user_badge.every((b) => b.student_id === 3)).toBe(true);
    expect(ids(t.section, 'section_id')).toEqual([1]);
    expect(ids(t.assessment, 'assessment_id')).toEqual([1]);
    expect(ids(t.question, 'question_id')).toEqual([1, 2]);
    expect(ids(t.badge, 'badge_id')).toEqual([1, 2]);
    expect(ids(t.deck, 'deck_id')).toEqual([1, 2]);
    expect(t.card).toHaveLength(4);
    expect(t.card_state.every((c) => c.student_id === 3)).toBe(true);
    expect(t.attempt.every((a) => a.student_id === 3)).toBe(true);
    expect(t.reinforcement_plan).toHaveLength(1);

    // Never on the phone: email_code, audit_log and app_user.password_hash; only the caller's own user row.
    expect(t).not.toHaveProperty('email_code');
    expect(t).not.toHaveProperty('audit_log');
    expect(t.app_user).toHaveLength(1);
    expect(t.app_user[0].user_id).toBe(3);
    expect(t.app_user[0]).not.toHaveProperty('password_hash');
    expect(JSON.stringify(res.body)).not.toContain('ejemploHash');
  });

  it('with ?since only returns notifications created after the cursor', async () => {
    await ctx.pool.query(`UPDATE notification SET created_at = created_at - INTERVAL '10 minutes'`);
    const first = await pull(ctx, luis);
    await ctx.pool.query(
      `INSERT INTO notification (user_id, type, title, body, created_at)
       VALUES (3, 'membership_update', 'Nuevo aviso', 'Cuerpo', LOCALTIMESTAMP + INTERVAL '1 second')`,
    );
    const res = await pull(ctx, luis, first.body.cursor);
    expect(res.status).toBe(200);
    expect(res.body.tables.notification.map((n: Row) => n.title)).toEqual(['Nuevo aviso']);
    // Status-bearing tables without updated_at always come in full.
    expect(ids(res.body.tables.institution, 'institution_id')).toEqual([1, 2]);
  });

  it('a notification being saved during a pull comes in the next one', async () => {
    const saving = await ctx.pool.connect();
    try {
      await saving.query('BEGIN');
      await saving.query(
        `INSERT INTO notification (user_id, type, title, body) VALUES (3, 'membership_update', 'Guardado a la vez', 'Cuerpo')`,
      );
      const during = await pull(ctx, luis);
      const titles = (res: request.Response) => res.body.tables.notification.map((n: Row) => n.title);
      expect(titles(during)).not.toContain('Guardado a la vez');
      await saving.query('COMMIT');
      expect(titles(await pull(ctx, luis, during.body.cursor))).toContain('Guardado a la vez');
    } finally {
      saving.release();
    }
  });

  it('rejects a cursor that is not a date', async () => {
    const res = await pull(ctx, luis, 'ayer');
    expect(res.status).toBe(400);
  });

  it("stops sending the caller's own progress in an institution they were removed from", async () => {
    // Rows of institution 1 reached through card -> deck -> subject -> area, or attempt -> assessment -> deck.
    const inst1Cards = `SELECT c.card_id FROM card c JOIN deck d ON d.deck_id = c.deck_id
      JOIN subject s ON s.subject_id = d.subject_id JOIN area a ON a.area_id = s.area_id WHERE a.institution_id = 1`;
    const inst1Decks = `SELECT d.deck_id FROM deck d JOIN subject s ON s.subject_id = d.subject_id
      JOIN area a ON a.area_id = s.area_id WHERE a.institution_id = 1`;
    const inst1Attempts = `SELECT t.attempt_id FROM attempt t JOIN assessment x ON x.assessment_id = t.assessment_id
      WHERE x.deck_id IN (${inst1Decks})`;
    const own = async (sql: string, key: string) =>
      (await ctx.pool.query(`SELECT ${key} FROM (${sql}) q`)).rows.map((r) => r[key]);
    const cards = await own(inst1Cards, 'card_id');
    const decks = await own(inst1Decks, 'deck_id');
    const attempts = await own(inst1Attempts, 'attempt_id');

    const before = (await pull(ctx, luis)).body.tables as Record<string, Row[]>;
    expect(before.card_state.some((r) => cards.includes(r.card_id))).toBe(true);
    expect(before.attempt.some((r) => attempts.includes(r.attempt_id))).toBe(true);

    await ctx.pool.query(`UPDATE membership SET status = 'removed' WHERE user_id = 3 AND institution_id = 1`);
    const t = (await pull(ctx, luis)).body.tables as Record<string, Row[]>;
    expect(t.card_state.filter((r) => cards.includes(r.card_id))).toEqual([]);
    expect(t.deck_subscription.filter((r) => decks.includes(r.deck_id))).toEqual([]);
    expect(t.attempt.filter((r) => attempts.includes(r.attempt_id))).toEqual([]);
    expect(t.reinforcement_plan.filter((r) => attempts.includes(r.attempt_id))).toEqual([]);
    expect(t.plan_card.filter((r) => cards.includes(r.card_id))).toEqual([]);

    await ctx.pool.query(`UPDATE membership SET status = 'active' WHERE user_id = 3 AND institution_id = 1`);
  });

  it('sends a suspended institution with its status and only the removed membership of a removed one', async () => {
    await ctx.pool.query(`UPDATE institution SET status = 'suspended' WHERE institution_id = 1`);
    await ctx.pool.query(`UPDATE membership SET status = 'removed' WHERE user_id = 3 AND institution_id = 2`);
    const res = await pull(ctx, luis);
    const t = res.body.tables as Record<string, Row[]>;
    expect(t.institution).toEqual([expect.objectContaining({ institution_id: 1, status: 'suspended' })]);
    expect(t.membership).toEqual(
      expect.arrayContaining([expect.objectContaining({ institution_id: 2, status: 'removed' })]),
    );
    expect(ids(t.area, 'area_id')).toEqual([1, 2]); // the Inglés area of institution 2 is gone
  });
});

describe('POST /sync/push', () => {
  let ctx: Ctx;
  let luis: string;
  let carla: string;
  beforeAll(async () => {
    ctx = await createTestContext();
    luis = await tokenOf(ctx, 3);
    carla = await tokenOf(ctx, 4);
  });
  afterAll(async () => {
    await ctx.close();
  });

  it('rejects a null character in the device name', async () => {
    const res = await request(ctx.app)
      .post('/sync/push')
      .set('Authorization', `Bearer ${luis}`)
      .send({ device: 'Android\0', changes: [] });
    expect(res.status).toBe(400);
    expect(res.body.error.fields.device).toBe('El nombre del dispositivo no es válido.');
  });

  const review = (reviewId: string, occurredAt: string) => ({
    id: 1,
    table: 'review_log',
    op: 'insert',
    recordId: reviewId,
    payload: {
      review_id: reviewId,
      student_id: 3,
      card_id: 2,
      occurred_at: occurredAt,
      source: 'review',
      rating: 3,
      applied_rating: 3,
      response_time_ms: 4000,
      elapsed_days: 1,
      retrievability: 0.9,
      new_stability: 7.5,
      new_difficulty: 5,
    },
  });

  it('applies a review_log once and answers duplicate when the same UUID arrives again', async () => {
    const change = review('7f1f7a1e-4a8b-4c55-9a59-111111111111', '2026-11-20T10:00:00');
    const first = await push(ctx, luis, [change]);
    expect(first.status).toBe(200);
    expect(first.body.results).toEqual([{ id: 1, status: 'applied' }]);

    const again = await push(ctx, luis, [change]);
    expect(again.body.results).toEqual([{ id: 1, status: 'duplicate' }]);
    const { rows } = await ctx.pool.query(`SELECT count(*)::int AS n FROM review_log WHERE review_id = $1`, [
      change.recordId,
    ]);
    expect(rows[0].n).toBe(1);
  });

  it('rejects download-only and never-on-the-phone tables with a Spanish reason, and applies the rest', async () => {
    const res = await push(ctx, luis, [
      { id: 10, table: 'institution', op: 'update', recordId: '1', payload: { institution_id: 1, status: 'active' } },
      { id: 11, table: 'audit_log', op: 'insert', recordId: '9', payload: {} },
      { ...review('7f1f7a1e-4a8b-4c55-9a59-222222222222', '2026-11-20T10:05:00'), id: 12 },
    ]);
    expect(res.status).toBe(200);
    expect(res.body.results[0]).toEqual({
      id: 10,
      status: 'rejected',
      reason: 'Esta información solo la cambia el servidor o un administrador.',
    });
    expect(res.body.results[1]).toMatchObject({ id: 11, status: 'rejected' });
    expect(res.body.results[2]).toEqual({ id: 12, status: 'applied' });
    const { rows } = await ctx.pool.query(`SELECT status FROM institution WHERE institution_id = 1`);
    expect(rows[0].status).toBe('active');
  });

  // JSON can carry an object whose toString is not a function: reading it as text throws.
  it.each([
    ['review_log', ['review_id', 'student_id', 'card_id', 'occurred_at']],
    ['challenge', ['student_id', 'started_at']],
    ['challenge_card', ['card_id']],
    ['attempt', ['student_id', 'started_at', 'finished_at']],
    ['card_state', ['student_id', 'card_id', 'last_review_at', 'stability']],
    ['streak', ['student_id', 'last_activity_date']],
    ['error_report', ['reporter_id', 'card_id', 'description']],
    ['deck_subscription', ['student_id', 'deck_id', 'exam_date']],
  ])('refuses only the change of %s that carries an object instead of a value', async (table, columns) => {
    const { payload } = review(randomUUID(), '2026-11-20T10:07:00');
    const valid = { ...payload, attempt_id: undefined, last_review_at: '2026-11-20T10:07:00', stability: 2 };
    const objects: unknown[] = [{ toString: 1, valueOf: 1 }, {}, ['2026-11-20T10:07:00']];
    const broken = columns.flatMap((column) => objects.map((value) => ({ table, op: 'insert', recordId: 'x', payload: { ...valid, [column]: value } })));
    const good = review(randomUUID(), '2026-11-20T10:08:00');
    const res = await push(ctx, luis, [...broken, good].map((c, id) => ({ ...c, id })));
    expect(res.status).toBe(200);
    const invalid = { status: 'rejected', reason: 'Los datos de este cambio no son válidos.' };
    expect(res.body.results).toEqual([...broken.map((_, id) => ({ id, ...invalid })), { id: broken.length, status: 'applied' }]);
  });

  it('refuses only the change whose text does not fit', async () => {
    const report = { table: 'error_report', op: 'insert', recordId: '-1', payload: { card_id: 1, reason: 'confusing', description: 'x'.repeat(501) } };
    const res = await push(ctx, luis, [{ ...report, id: 1 }, { ...review(randomUUID(), '2026-11-20T10:09:00'), id: 2 }]);
    expect(res.body.results.map((r: { status: string }) => r.status)).toEqual(['rejected', 'applied']);
  });

  it("rejects a change that carries another person's id", async () => {
    const change = review('7f1f7a1e-4a8b-4c55-9a59-333333333333', '2026-11-20T10:06:00');
    const res = await push(ctx, carla, [change]); // payload says student 3, caller is 4
    expect(res.body.results).toEqual([{ id: 1, status: 'rejected', reason: 'No puedes enviar datos de otra persona.' }]);
  });

  const attempt = (attemptId: string, studentId: number, startedAt: string, number = 2) => ({
    id: 20,
    table: 'attempt',
    op: 'insert',
    recordId: attemptId,
    payload: {
      attempt_id: attemptId,
      assessment_id: 1,
      student_id: studentId,
      attempt_number: number,
      started_at: startedAt,
      finished_at: startedAt,
      mastery_pct: 80,
      grade: 16,
    },
  });

  it('accepts an offline attempt started before closes_at and marks synced_at', async () => {
    await ctx.pool.query(`UPDATE assessment SET opens_at = '2026-11-01T00:00:00'`);
    await ctx.pool.query(`INSERT INTO reinforcement_plan (attempt_id, is_completed) SELECT attempt_id, TRUE FROM attempt
                          ON CONFLICT (attempt_id) DO UPDATE SET is_completed = TRUE`);
    const res = await push(ctx, luis, [attempt('0a1b2c3d-0000-4000-8000-000000000001', 3, '2026-11-20T09:00:00')]);
    expect(res.body.results).toEqual([{ id: 20, status: 'applied' }]);
    const { rows } = await ctx.pool.query(`SELECT synced_at FROM attempt WHERE attempt_id = $1`, [
      '0a1b2c3d-0000-4000-8000-000000000001',
    ]);
    expect(rows[0].synced_at).not.toBeNull();
  });

  it('rejects an attempt started after closes_at, unless an exception reopens it for that student', async () => {
    await ctx.pool.query(`UPDATE assessment SET closes_at = '2026-11-19T12:00:00', opens_at = '2026-11-01T00:00:00'`);
    await ctx.pool.query(
      `UPDATE assessment_exception SET new_closes_at = '2026-11-25T12:00:00' WHERE assessment_id = 1 AND student_id = 4`,
    );
    const late = await push(ctx, luis, [attempt('0a1b2c3d-0000-4000-8000-000000000002', 3, '2026-11-20T09:00:00', 1)]);
    expect(late.body.results).toEqual([
      { id: 20, status: 'rejected', reason: 'La evaluación ya había cerrado cuando empezaste el intento.' },
    ]);

    const reopened = await push(ctx, carla, [attempt('0a1b2c3d-0000-4000-8000-000000000003', 4, '2026-11-20T09:00:00', 1)]);
    expect(reopened.body.results).toEqual([{ id: 20, status: 'applied' }]);
  });

  const cardState = (lastReviewAt: string, stability: number) => ({
    id: 30,
    table: 'card_state',
    op: 'update',
    recordId: '3:3',
    payload: {
      student_id: 3,
      card_id: 3,
      status: 'review',
      stability,
      difficulty: 5,
      format: 'choice',
      last_review_at: lastReviewAt,
      due_at: '2026-11-30T10:00:00',
      lapses: 1,
      avg_response_ms: 4000,
      is_leech: 0,
    },
  });

  // Dates after the seed reviews (stamped with the real clock) so the test does not depend on today.
  // Card 3 has no reviews in review_log; with them card_state is computed from the log (test/card-state.test.ts).
  it('without a review history keeps the newest card_state: an older device state counts as a conflict', async () => {
    const newer = await push(ctx, luis, [cardState('2099-01-02T10:00:00', 9.5)]);
    expect(newer.body).toMatchObject({ results: [{ id: 30, status: 'applied' }], conflicts: 0 });

    const older = await push(ctx, luis, [cardState('2099-01-01T08:00:00', 2.2)]);
    expect(older.body).toMatchObject({ results: [{ id: 30, status: 'applied', conflict: true }], conflicts: 1 });

    const { rows } = await ctx.pool.query(`SELECT stability FROM card_state WHERE student_id = 3 AND card_id = 3`);
    expect(Number(rows[0].stability)).toBe(9.5);
  });

  it('records the run in the server sync_log', async () => {
    const { rows } = await ctx.pool.query(
      `SELECT records_sent, conflicts, result FROM sync_log WHERE user_id = 3 AND device = 'Android – test'
       ORDER BY sync_id DESC LIMIT 1`,
    );
    expect(rows[0]).toEqual({ records_sent: 1, conflicts: 1, result: 'success' });
  });

  it('rejects a malformed batch with 400', async () => {
    const res = await push(ctx, luis, [{ table: 'review_log' }]);
    expect(res.status).toBe(400);
  });
});
