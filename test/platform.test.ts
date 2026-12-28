// Internal tool of the Memora team (CU-36, RF-62). Sample data: 1 UNERG (Pedro administrates it, 5 active members),
// 2 a course (María administrates it, 2 members), equipo@example.com is the platform administrator.
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runPlatformCommand } from '../src/platform/cli.js';
import { createTestContext, signUpComplete } from './helpers.js';

const TEAM = 'equipo@example.com';
let ctx: Awaited<ReturnType<typeof createTestContext>>;
let startId = 0;

beforeAll(async () => {
  ctx = await createTestContext();
});
afterAll(() => ctx.close());
beforeEach(async () => {
  await ctx.pool.query(`UPDATE institution SET status = 'active'; DELETE FROM notification WHERE type = 'membership_update'`);
  startId = Number((await ctx.pool.query('SELECT COALESCE(max(audit_id), 0) AS id FROM audit_log')).rows[0].id);
});

/** `answer`: what is typed when it asks; undefined when there is nobody to ask. */
async function run(args: string[], answer?: string, supportEmail?: string) {
  const lines: string[] = [];
  const questions: string[] = [];
  const ask = async (question: string) => {
    questions.push(question);
    return answer!;
  };
  const terminal = { print: (line: string) => lines.push(line), ask: answer === undefined ? null : ask };
  const code = await runPlatformCommand(args, ctx.pool, terminal, supportEmail);
  return { code, output: lines.join('\n'), questions };
}
const order = (...args: string[]) => run([...args, '--motivo', 'Denuncia de abuso', '--por', TEAM, '--confirmar']);

const logged = async () =>
  (await ctx.pool.query(
    `SELECT u.email AS by, l.institution_id, l.action, l.table_name, l.record_id, l.old_value::jsonb AS old, l.new_value::jsonb AS new
       FROM audit_log l JOIN app_user u USING (user_id) WHERE l.audit_id > $1 ORDER BY l.audit_id`,
    [startId],
  )).rows;
const notices = async () =>
  (await ctx.pool.query(
    `SELECT u.email, n.title, n.body, n.link FROM notification n JOIN app_user u USING (user_id)
      WHERE n.type = 'membership_update' ORDER BY n.notification_id`,
  )).rows;
const statusOf = async (id: number) =>
  (await ctx.pool.query('SELECT status FROM institution WHERE institution_id = $1', [id])).rows[0].status;
const isActive = async (id: number) => (await ctx.pool.query('SELECT is_active FROM app_user WHERE user_id = $1', [id])).rows[0].is_active;

describe('instituciones', () => {
  it('shows only the general data, and searches without case or accents', async () => {
    const all = await run(['instituciones']);
    expect(all.code).toBe(0);
    expect(all.output.split('\n')).toHaveLength(2);
    const found = await run(['instituciones', 'romulo', 'GALLEGOS']);
    const today = (await ctx.pool.query(`SELECT to_char(created_at, 'YYYY-MM-DD') AS d FROM institution WHERE institution_id = 1`)).rows[0].d;
    expect(found.output).toBe(
      `1 · Universidad Nacional Experimental Rómulo Gallegos (UNERG) · Universidad · activa · registrada el ${today} · miembros: 5 · administradores: 1`,
    );
    expect((await run(['instituciones', '%'])).output).toBe('No hay instituciones con ese nombre.');
  });

  it('does not let a name write control characters in the terminal', async () => {
    const { rows } = await ctx.pool.query(
      `INSERT INTO institution (name, type, join_code, created_by) VALUES (E'Trampa\\u001b[2J\\nfalsa', 'course', 'TRAMPA22', 1) RETURNING institution_id`,
    );
    const { output } = await run(['instituciones', 'trampa']);
    expect(output).toContain('Trampa [2J falsa');
    await ctx.pool.query('DELETE FROM institution WHERE institution_id = $1', [rows[0].institution_id]);
  });
});

describe('suspender y reactivar', () => {
  it('names the support address, and the longest one fits next to a long name', async () => {
    const support = `${'s'.repeat(48)}@example.com`;
    const { rows } = await ctx.pool.query('SELECT name FROM institution WHERE institution_id = 1');
    await ctx.pool.query(`UPDATE institution SET name = repeat('Instituto ', 11) WHERE institution_id = 1`);
    expect((await run(['suspender', '1', '--motivo', 'x', '--por', TEAM, '--confirmar'], undefined, support)).code).toBe(0);
    const [{ body }] = await notices();
    expect(body).toMatch(new RegExp(`^«Instituto .*…» quedó en solo lectura .* Escribe a ${support} para revisar el caso\\.$`));
    await ctx.pool.query('UPDATE institution SET name = $1 WHERE institution_id = 1', [rows[0].name]);
  });

  it('leaves it read-only, tells its administrators and records who and why, only once', async () => {
    const admin = await signUpComplete(ctx);
    const { rows } = await ctx.pool.query(
      `INSERT INTO membership (user_id, institution_id, role, status) VALUES ($1, 1, 'institution_admin', 'active') RETURNING membership_id`,
      [admin.id],
    );
    const api = () => request(ctx.app).post('/admin/institutions/1/areas').set('Authorization', `Bearer ${admin.accessToken}`).send({ name: `Área ${startId}` });

    expect(await order('suspender', '1')).toMatchObject({ code: 0, output: expect.stringMatching(/UNERG[^]*Hecho/) });
    const refused = await api();
    expect([refused.status, refused.body.error.code]).toEqual([403, 'INSTITUTION_SUSPENDED']);
    const read = await request(ctx.app).get('/admin/institutions/1/overview').set('Authorization', `Bearer ${admin.accessToken}`);
    expect(read.status).toBe(200);
    const sent = await notices();
    expect(sent.map((n) => n.email)).toEqual(['pedro.gomez@gmail.com', admin.email]);
    expect(sent[0]).toMatchObject({ title: 'Institución suspendida', link: 'instituciones' });
    expect(sent[0].body).toMatch(/^«Universidad .*» quedó en solo lectura .*Comunícate con el equipo para revisar el caso\.$/);
    expect(sent[0].body).not.toContain('@');
    expect(sent[0].body).not.toContain('Denuncia');
    const entry = {
      by: TEAM, institution_id: null, action: 'institution_suspended', table_name: 'institution', record_id: '1',
      old: { status: 'active' }, new: { status: 'suspended', reason: 'Denuncia de abuso' },
    };
    expect(await logged()).toEqual([entry]);

    expect((await order('suspender', '1')).output).toContain('Ya estaba así');
    expect(await notices()).toHaveLength(2);
    expect(await logged()).toEqual([entry]);

    expect((await order('reactivar', '1')).code).toBe(0);
    expect((await api()).status).toBe(201);
    expect((await notices()).slice(2).map((n) => n.title)).toEqual(['Institución reactivada', 'Institución reactivada']);
    expect((await logged()).map((l) => l.action)).toContain('institution_reactivated');
    await ctx.pool.query('DELETE FROM membership WHERE membership_id = $1', [rows[0].membership_id]);
  });

  it('two equal orders at once make one change', async () => {
    const both = await Promise.all([order('suspender', '2'), order('suspender', '2')]);
    expect(both.filter((r) => r.output.includes('Hecho'))).toHaveLength(1);
    expect(await notices()).toHaveLength(1);
    expect(await logged()).toHaveLength(1);
  });

  it('asks before changing, and without anybody to ask needs --confirmar', async () => {
    const args = ['suspender', '2', '--motivo', 'Abuso', '--por', TEAM];
    const no = await run(args, 'no');
    expect(no).toMatchObject({ code: 0, output: expect.stringContaining('Cancelado'), questions: [expect.stringContaining('suspender')] });
    expect(await run(args)).toMatchObject({ code: 1, output: expect.stringContaining('--confirmar') });
    expect(await statusOf(2)).toBe('active');
    expect((await run(args, 'Sí')).output).toContain('Hecho');
    expect(await statusOf(2)).toBe('suspended');
  });

  it('is only for an active account of the team, with a reason and an institution that exists', async () => {
    const former = await signUpComplete(ctx);
    await ctx.pool.query('UPDATE app_user SET is_platform_admin = TRUE, is_active = FALSE WHERE user_id = $1', [former.id]);
    const wrong = [
      ...['pedro.gomez@gmail.com', former.email, 'nadie@ejemplo.com'].map((by) => ['suspender', '1', '--motivo', 'x', '--por', by]),
      ['suspender', '1', '--motivo', 'x'],
      ['suspender', '1', '--por', TEAM],
      ['suspender', '1', '--motivo', '  ', '--por', TEAM],
      ['suspender', '1', '--motivo', 'x'.repeat(501), '--por', TEAM],
      ['suspender', '999', '--motivo', 'x', '--por', TEAM],
      ['suspender', '9999999999', '--motivo', 'x', '--por', TEAM],
      ['suspender', 'UNERG', '--motivo', 'x', '--por', TEAM],
      ['suspender', '1', '2', '--motivo', 'x', '--por', TEAM],
      ['suspender', '1', '--motivo', 'x', '--por', TEAM, '--otra'],
      ['borrar', '1'],
    ];
    for (const args of wrong) expect([args, (await run([...args, '--confirmar'])).code]).toEqual([args, 1]);
    expect(await statusOf(1)).toBe('active');
    expect(await notices()).toEqual([]);
    expect(await logged()).toEqual([]);
  });
});

describe('bloquear y desbloquear', () => {
  it('cuts the open session at once, records it only once and gives the access back', async () => {
    const person = await signUpComplete(ctx);
    const me = () => request(ctx.app).get('/me').set('Authorization', `Bearer ${person.accessToken}`);
    const pull = () => request(ctx.app).get('/sync/pull').set('Authorization', `Bearer ${person.accessToken}`);
    expect((await me()).status).toBe(200);

    const blocked = await order('bloquear', ` ${person.email.toUpperCase()} `);
    expect(blocked.output).toContain('Hecho');
    expect(blocked.output).not.toContain('Torres'); // the email is enough to know which account it is
    for (const res of [await me(), await pull()]) expect([res.status, res.body.error.code]).toEqual([403, 'ACCOUNT_DISABLED']);
    expect((await order('bloquear', person.email)).output).toContain('Ya estaba así');
    const entry = { by: TEAM, institution_id: null, table_name: 'app_user', record_id: String(person.id) };
    const first = { ...entry, action: 'account_blocked', old: { isActive: true }, new: { isActive: false, reason: 'Denuncia de abuso' } };
    expect(await logged()).toEqual([first]);

    expect((await order('desbloquear', person.email)).output).toContain('Hecho');
    expect((await me()).status).toBe(200);
    expect(await logged()).toEqual([
      first,
      { ...entry, action: 'account_unblocked', old: { isActive: false }, new: { isActive: true, reason: 'Denuncia de abuso' } },
    ]);
  });

  it('refuses the own account, an unknown one and whoever is not of the team', async () => {
    const person = await signUpComplete(ctx);
    expect(await order('bloquear', TEAM)).toMatchObject({ code: 1, output: expect.stringContaining('tu propia cuenta') });
    expect((await order('bloquear', 'nadie@ejemplo.com')).code).toBe(1);
    const other = await run(['bloquear', person.email, '--motivo', 'x', '--por', person.email, '--confirmar']);
    expect(other.code).toBe(1);
    expect(other.output).not.toContain('Cuenta '); // nothing about the account is shown
    expect(await isActive(person.id)).toBe(true);
    expect(await logged()).toEqual([]);
  });
});
