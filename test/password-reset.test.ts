// Password recovery (RF-36, RF-50, RNF-14, CU-01 1b): by the person and started by an institution admin.
import { randomBytes } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createMembersService } from '../src/admin/members.service.js';
import { createAuthService } from '../src/auth/auth.service.js';
import { createEmailCodes } from '../src/auth/email-codes.js';
import { createPasswordResetService } from '../src/auth/password-reset.js';
import { hashPassword } from '../src/auth/passwords.js';
import { createTokenService } from '../src/auth/tokens.js';
import { createUserRepository } from '../src/auth/user.repository.js';
import type { InstitutionScope } from '../src/scoping/index.js';
import { createTestContext, signUpComplete, validProfile } from './helpers.js';

type Context = Awaited<ReturnType<typeof createTestContext>>;
let ctx: Context;
/** Same app with the rate limits on and a clock the test moves. */
let limited: Context;
let clock = Date.now();
beforeAll(async () => {
  [ctx, limited] = await Promise.all([
    createTestContext(),
    createTestContext({}, { now: () => clock, rateLimits: 'default' }),
  ]);
});
afterAll(async () => {
  await Promise.all([ctx.close(), limited.close()]);
});

const PASSWORD = 'clave-segura-1';
const NEW_PASSWORD = 'clave-nueva-22';
const MINUTE = 60_000;
let counter = 0;
const uniqueEmail = () => {
  counter += 1;
  return `recupera${counter}@unerg.edu.ve`;
};
const wrongCode = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, '0');

const post = (c: Context, path: string, body: object, ip = '10.1.0.1') =>
  request(c.app).post(path).set('X-Forwarded-For', ip).send(body);
const forgot = (email: string, c = ctx, ip?: string) => post(c, '/auth/password/forgot', { email }, ip);
const reset = (email: string, code: string, password = NEW_PASSWORD, c = ctx, ip?: string) =>
  post(c, '/auth/password/reset', { email, code, password }, ip);
const login = (email: string, password: string, c = ctx) => post(c, '/auth/login', { email, password });
const me = (token: string) => request(ctx.app).get('/me').set('Authorization', `Bearer ${token}`);

/** Registers and verifies an account through the API; returns its session. */
async function verifiedAccount(c = ctx) {
  const email = uniqueEmail();
  const ip = `10.2.0.${counter}`;
  const { accessToken } = (await post(c, '/auth/register', { email, password: PASSWORD }, ip)).body;
  const res = await request(c.app)
    .post('/auth/email/verify')
    .set('Authorization', `Bearer ${accessToken}`)
    .send({ code: c.mail.lastCode(email) });
  expect(res.status).toBe(200);
  return { email, accessToken: res.body.accessToken as string, refreshToken: res.body.refreshToken as string };
}

const resetsTo = (email: string, c = ctx) => c.mail.resets.filter((m) => m.email === email);
/** The email goes out after the answer, so wait for it. */
async function askForCode(email: string, c = ctx, ip?: string) {
  const before = resetsTo(email, c).length;
  expect((await forgot(email, c, ip)).status).toBe(204);
  await vi.waitFor(() => expect(resetsTo(email, c)).toHaveLength(before + 1), 5000);
  return resetsTo(email, c).at(-1)!.code;
}
/** The work behind POST /auth/password/forgot, awaited: proves that nothing is sent. */
const requestAndWait = (email: string) =>
  createPasswordResetService({
    pool: ctx.pool,
    users: createUserRepository(ctx.pool),
    codes: createEmailCodes(ctx.config.jwtSecret),
    mailer: ctx.mail.mailer,
  }).request(email);

const codeRows = async (email: string, c = ctx) =>
  (
    await c.pool.query(
      `SELECT c.*, EXTRACT(EPOCH FROM (c.expires_at - c.created_at))::int AS ttl
         FROM email_code c JOIN app_user u ON u.user_id = c.user_id
        WHERE u.email = $1 AND c.purpose = 'reset_password' ORDER BY c.code_id`,
      [email],
    )
  ).rows;
const backdateCodes = (email: string, seconds: number, c = ctx) =>
  c.pool.query(
    `UPDATE email_code SET created_at = created_at - make_interval(secs => $2),
                           expires_at = expires_at - make_interval(secs => $2)
      WHERE user_id = (SELECT user_id FROM app_user WHERE email = $1)`,
    [email, seconds],
  );
const passwordHash = async (email: string) =>
  (await ctx.pool.query('SELECT password_hash FROM app_user WHERE email = $1', [email])).rows[0].password_hash;

const INVALID = {
  code: 'CODE_INVALID',
  message: 'El código no es correcto o ya venció. Revísalo o pide uno nuevo.',
  fields: { code: 'El código no es correcto o ya venció.' },
};
function expectInvalid(res: request.Response) {
  expect(res.status).toBe(400);
  expect(res.body).toEqual({ error: INVALID });
}

describe('POST /auth/password/forgot', () => {
  it('sends a 6-digit reset_password code that expires in 15 minutes and stores only its hash', async () => {
    const { email } = await verifiedAccount();
    const code = await askForCode(email);
    expect(code).toMatch(/^\d{6}$/);
    const rows = await codeRows(email);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ attempts: 0, used_at: null, requested_by: null, ttl: 15 * 60 });
    expect(rows[0].code_hash).not.toContain(code);
  });

  it('gives the same answer whether or not the account exists', async () => {
    const { email } = await verifiedAccount();
    const known = await forgot(email);
    const unknown = await forgot(uniqueEmail());
    for (const res of [known, unknown]) {
      expect(res.status).toBe(204);
      expect(res.text).toBe('');
    }
    expect(Object.keys(known.headers).sort()).toEqual(Object.keys(unknown.headers).sort());
  });

  it('answers without waiting for the lookup or the email', async () => {
    const { email } = await verifiedAccount();
    let release = () => {};
    const slow = new Promise<void>((resolve) => (release = resolve));
    const spy = vi.spyOn(ctx.mail.mailer, 'sendPasswordResetCode').mockImplementationOnce(() => slow);
    // With the mailer still blocked the answer already arrived.
    expect((await forgot(email)).status).toBe(204);
    await vi.waitFor(() => expect(spy).toHaveBeenCalledOnce(), 5000);
    release();
    spy.mockRestore();
  });

  it('sends nothing to an unknown, unverified, preloaded or blocked account', async () => {
    const unknown = uniqueEmail();
    const unverified = uniqueEmail();
    await post(ctx, '/auth/register', { email: unverified, password: PASSWORD });
    const preloaded = uniqueEmail();
    await ctx.pool.query(
      `INSERT INTO app_user (email, national_id, first_names, last_names) VALUES ($1, 'V-19000001', 'Luis', 'Rojas')`,
      [preloaded],
    );
    const { email: blocked } = await verifiedAccount();
    await ctx.pool.query('UPDATE app_user SET is_active = FALSE WHERE email = $1', [blocked]);

    for (const email of [unknown, unverified, preloaded, blocked]) {
      await requestAndWait(email);
      expect(resetsTo(email)).toHaveLength(0);
      expect(await codeRows(email)).toHaveLength(0);
    }
  });

  it('sends at most one code every 60 s; a newer code voids the previous one', async () => {
    const { email } = await verifiedAccount();
    const first = await askForCode(email);
    await requestAndWait(email);
    expect(resetsTo(email)).toHaveLength(1);

    await backdateCodes(email, 61);
    const second = await askForCode(email);
    expect(await codeRows(email)).toHaveLength(1);
    if (first !== second) expectInvalid(await reset(email, first));
    expect((await reset(email, second)).status).toBe(204);
  });

  it('reports an invalid email', async () => {
    const res = await forgot('no-es-un-correo');
    expect(res.status).toBe(400);
    expect(res.body.error).toMatchObject({ code: 'VALIDATION', fields: { email: 'Escribe un correo válido.' } });
  });
});

describe('POST /auth/password/reset', () => {
  it('changes the password, closes every earlier session and works only once', async () => {
    const { email, accessToken, refreshToken } = await verifiedAccount();
    const code = await askForCode(email);
    const res = await reset(email, code);
    expect(res.status).toBe(204);
    expect(res.text).toBe('');

    expect((await me(accessToken)).body.error.code).toBe('SESSION_EXPIRED');
    const refreshed = await post(ctx, '/auth/refresh', { refreshToken });
    expect(refreshed.status).toBe(401);
    expect(refreshed.body.error.code).toBe('SESSION_EXPIRED');
    expect((await login(email, PASSWORD)).status).toBe(401);
    expect((await login(email, NEW_PASSWORD)).status).toBe(200);

    expectInvalid(await reset(email, code, 'otra-clave-333'));
    expect((await login(email, NEW_PASSWORD)).status).toBe(200);
  });

  it('closes earlier sessions even when the same password is chosen again', async () => {
    const { email, refreshToken } = await verifiedAccount();
    expect((await reset(email, await askForCode(email), PASSWORD)).status).toBe(204);
    expect((await post(ctx, '/auth/refresh', { refreshToken })).status).toBe(401);
  });

  it('uses a code once even when two requests arrive at the same time', async () => {
    const { email } = await verifiedAccount();
    const code = await askForCode(email);
    const results = await Promise.all([reset(email, code, 'clave-carrera-1'), reset(email, code, 'clave-carrera-2')]);
    expect(results.map((r) => r.status).sort()).toEqual([204, 400]);
  });

  it('voids the code after 5 failed attempts, even for the right code afterwards', async () => {
    const { email } = await verifiedAccount();
    const code = await askForCode(email);
    const before = await passwordHash(email);
    for (let i = 0; i < 5; i += 1) expectInvalid(await reset(email, wrongCode(code)));
    expect((await codeRows(email))[0].attempts).toBe(5);
    expectInvalid(await reset(email, code));
    expect(await passwordHash(email)).toBe(before);
  });

  it('rejects an expired code', async () => {
    const { email } = await verifiedAccount();
    const code = await askForCode(email);
    await backdateCodes(email, 15 * 60);
    expectInvalid(await reset(email, code));
  });

  it('answers a wrong code of a real account and an unknown email alike, no sooner than the same floor', async () => {
    const { email } = await verifiedAccount();
    const code = await askForCode(email);
    for (const target of [email, uniqueEmail()]) {
      const start = performance.now();
      expectInvalid(await reset(target, wrongCode(code)));
      expect(performance.now() - start).toBeGreaterThanOrEqual(290);
    }
  });

  it('does not accept a verification code, nor a reset code to verify the email', async () => {
    const email = uniqueEmail();
    const { accessToken } = (await post(ctx, '/auth/register', { email, password: PASSWORD })).body;
    const verifyCode = ctx.mail.lastCode(email);
    const { rows } = await ctx.pool.query('SELECT user_id FROM app_user WHERE email = $1', [email]);
    const userId = rows[0].user_id;
    const codes = createEmailCodes(ctx.config.jwtSecret);

    // Reset code on an unverified account (only possible by hand): it does not verify the email.
    const resetCode = wrongCode(verifyCode);
    await codes.replaceCode(ctx.pool, userId, 'reset_password', resetCode);
    const verify = (code: string) =>
      request(ctx.app).post('/auth/email/verify').set('Authorization', `Bearer ${accessToken}`).send({ code });
    expect((await verify(resetCode)).body.error.code).toBe('CODE_INVALID');
    expect((await verify(verifyCode)).status).toBe(200);

    // Verified account whose only live code is a verification one: it does not change the password.
    await ctx.pool.query('DELETE FROM email_code WHERE user_id = $1', [userId]);
    await codes.replaceCode(ctx.pool, userId, 'verify_email', verifyCode);
    expectInvalid(await reset(email, verifyCode));
    expect((await login(email, PASSWORD)).status).toBe(200);
  });

  it('gives no access to preloaded or unverified accounts, even with a stored code', async () => {
    const codes = createEmailCodes(ctx.config.jwtSecret);
    const preloaded = uniqueEmail();
    await ctx.pool.query(
      `INSERT INTO app_user (email, national_id, first_names, last_names) VALUES ($1, 'V-19000002', 'Eva', 'Mora')`,
      [preloaded],
    );
    const unverified = uniqueEmail();
    await post(ctx, '/auth/register', { email: unverified, password: PASSWORD });
    for (const email of [preloaded, unverified]) {
      const before = await passwordHash(email);
      const { rows } = await ctx.pool.query('SELECT user_id FROM app_user WHERE email = $1', [email]);
      await codes.replaceCode(ctx.pool, rows[0].user_id, 'reset_password', '123456');
      expectInvalid(await reset(email, '123456'));
      expect(await passwordHash(email)).toBe(before);
      expect((await login(email, NEW_PASSWORD)).status).toBe(401);
    }
  });

  it('applies the password rules of the registration without spending the code', async () => {
    const { email } = await verifiedAccount();
    const code = await askForCode(email);
    for (const [password, message] of [
      ['corta', 'La contraseña debe tener al menos 8 caracteres.'],
      ['x'.repeat(73), 'La contraseña no puede tener más de 72 caracteres.'],
    ]) {
      const res = await reset(email, code, password);
      expect(res.status).toBe(400);
      expect(res.body.error).toMatchObject({ code: 'VALIDATION', fields: { password: message } });
    }
    expect((await codeRows(email))[0]).toMatchObject({ attempts: 0, used_at: null });
    const res = await reset(email, '12');
    expect(res.body.error.fields).toEqual({ code: 'Escribe el código de 6 dígitos.' });
  });
});

describe('a reset that commits while an old credential is being used', () => {
  const expired = { status: 401, code: 'SESSION_EXPIRED' };
  const replacePassword = async (email: string) =>
    ctx.pool.query('UPDATE app_user SET password_hash = $2 WHERE email = $1', [email, await hashPassword(NEW_PASSWORD)]);
  const tokens = () =>
    createTokenService(ctx.config.jwtSecret, { access: ctx.config.accessTokenTtl, refresh: ctx.config.refreshTokenTtl });
  /** Auth service where the password is replaced right after the first read of the user. */
  function racingAuth(email: string) {
    const users = createUserRepository(ctx.pool);
    let raced = false;
    const thenReplace =
      <A extends unknown[], R>(read: (...args: A) => Promise<R>) =>
      async (...args: A) => {
        const row = await read(...args);
        if (!raced) {
          raced = true;
          await replacePassword(email);
        }
        return row;
      };
    return createAuthService({
      pool: ctx.pool,
      users: { ...users, findByEmail: thenReplace(users.findByEmail), findById: thenReplace(users.findById) },
      codes: createEmailCodes(ctx.config.jwtSecret),
      tokens: tokens(),
      mailer: ctx.mail.mailer,
    });
  }

  it('gives no session to a sign in with the old password', async () => {
    const { email } = await verifiedAccount();
    await expect(racingAuth(email).login(email, PASSWORD)).rejects.toMatchObject(expired);
  });

  it('gives no session to an old refresh token', async () => {
    const { email, refreshToken } = await verifiedAccount();
    await expect(racingAuth(email).refresh(refreshToken)).rejects.toMatchObject(expired);
  });

  it('gives no session to an old access token on the email verification', async () => {
    const { email, accessToken } = await verifiedAccount();
    const claims = (await tokens().verify(accessToken, 'access'))!;
    await expect(racingAuth(email).verifyEmail(claims, '000000')).rejects.toMatchObject(expired);
  });

  it('neither saves the profile nor gives a session to a request that was waiting for the reset', async () => {
    const { email, accessToken } = await verifiedAccount();
    const client = await ctx.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT 1 FROM app_user WHERE email = $1 FOR UPDATE', [email]);
      const pending = request(ctx.app)
        .put('/me/profile')
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ ...validProfile, nationalId: 'V-19000003' })
        .then((res) => res);
      await vi.waitFor(async () => {
        const { rows } = await ctx.pool.query(
          `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
        );
        expect(rows).toHaveLength(1);
      }, 5000);
      await client.query('UPDATE app_user SET password_hash = $2 WHERE email = $1', [
        email,
        await hashPassword(NEW_PASSWORD),
      ]);
      await client.query('COMMIT');
      const res = await pending;
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('SESSION_EXPIRED');
    } finally {
      client.release();
    }
    const { rows } = await ctx.pool.query('SELECT national_id FROM app_user WHERE email = $1', [email]);
    expect(rows[0].national_id).toBeNull();
  });
});

describe('rate limits of the password recovery (RNF-14)', () => {
  const expectTooMany = (res: request.Response) => {
    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe('TOO_MANY_ATTEMPTS');
    expect(res.headers['retry-after']).toBe(String(res.body.error.retryAfter));
  };

  it('allows 5 requests per email per hour, the same for an unknown email', async () => {
    const { email } = await verifiedAccount(limited);
    for (const [i, target] of [email, uniqueEmail()].entries()) {
      for (let n = 0; n < 5; n += 1) expect((await forgot(target, limited, `10.3.${i}.${n}`)).status).toBe(204);
      expectTooMany(await forgot(target, limited, `10.3.${i}.9`));
    }
  });

  it('allows 20 requests per address per hour', async () => {
    const ip = '10.4.0.1';
    for (let n = 0; n < 20; n += 1) expect((await forgot(uniqueEmail(), limited, ip)).status).toBe(204);
    expectTooMany(await forgot(uniqueEmail(), limited, ip));
  });

  it('blocks an email after 5 wrong codes in 15 minutes, even with the right one, and lifts it later', async () => {
    const { email } = await verifiedAccount(limited);
    const code = await askForCode(email, limited, '10.5.0.100');
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, n) => reset(email, wrongCode(code), NEW_PASSWORD, limited, `10.5.0.${n}`)),
    );
    expect(results.filter((r) => r.status === 400)).toHaveLength(5);
    expect(results.filter((r) => r.status === 429)).toHaveLength(5);
    expectTooMany(await reset(email, code, NEW_PASSWORD, limited, '10.5.0.50'));

    clock += 15 * MINUTE + 1000;
    await backdateCodes(email, 61, limited);
    const next = await askForCode(email, limited, '10.5.0.101');
    expect((await reset(email, next, NEW_PASSWORD, limited, '10.5.0.51')).status).toBe(204);
  });

  it('blocks an address after 20 wrong codes across different emails', async () => {
    const ip = '10.6.0.1';
    const results = await Promise.all(
      Array.from({ length: 21 }, () => reset(uniqueEmail(), '000000', NEW_PASSWORD, limited, ip)),
    );
    expect(results.filter((r) => r.status === 400)).toHaveLength(20);
    expect(results.filter((r) => r.status === 429)).toHaveLength(1);
  });

  it('lets the owner sign in right after the reset although the sign in was blocked', async () => {
    const { email } = await verifiedAccount(limited);
    for (let i = 0; i < 5; i += 1) expect((await login(email, 'clave-mala-1', limited)).status).toBe(401);
    expectTooMany(await login(email, PASSWORD, limited));
    const code = await askForCode(email, limited, '10.7.0.1');
    expect((await reset(email, code, NEW_PASSWORD, limited, '10.7.0.1')).status).toBe(204);
    expect((await login(email, NEW_PASSWORD, limited)).status).toBe(200);
  });
});

describe('POST /admin/institutions/:institutionId/members/:membershipId/password-reset (RF-50)', () => {
  async function addMembership(c: Context, userId: number, institutionId: number, role: string, status = 'active') {
    const { rows } = await c.pool.query(
      `INSERT INTO membership (user_id, institution_id, role, status) VALUES ($1, $2, $3, $4) RETURNING membership_id`,
      [userId, institutionId, role, status],
    );
    return rows[0].membership_id as number;
  }
  async function institution(c = ctx) {
    const admin = await signUpComplete(c);
    // Join codes use only 2-9 and letters without I and O.
    const joinCode = randomBytes(8).reduce((s, b) => s + '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'[b % 32], '');
    const { rows } = await c.pool.query(
      `INSERT INTO institution (name, type, join_code, created_by) VALUES ($1, 'university', $2, $3)
       RETURNING institution_id`,
      [`Universidad ${joinCode}`, joinCode, admin.id],
    );
    const id = rows[0].institution_id as number;
    await addMembership(c, admin.id, id, 'institution_admin');
    return { id, admin };
  }
  const start = (token: string, institutionId: number, membershipId: number, c = ctx) =>
    request(c.app)
      .post(`/admin/institutions/${institutionId}/members/${membershipId}/password-reset`)
      .set('Authorization', `Bearer ${token}`)
      .send();
  const auditRows = async (institutionId: number) =>
    (await ctx.pool.query('SELECT * FROM audit_log WHERE institution_id = $1', [institutionId])).rows;

  it('emails the code to the member, audits it and never shows the code to the admin', async () => {
    const inst = await institution();
    const account = await verifiedAccount();
    const { rows } = await ctx.pool.query('SELECT user_id FROM app_user WHERE email = $1', [account.email]);
    const membershipId = await addMembership(ctx, rows[0].user_id, inst.id, 'student');

    const res = await start(inst.admin.accessToken, inst.id, membershipId);
    expect(res.status).toBe(204);
    expect(res.text).toBe('');
    expect(resetsTo(inst.admin.email)).toHaveLength(0);
    const [{ code }] = resetsTo(account.email);
    expect((await codeRows(account.email))[0].requested_by).toBe(inst.admin.id);

    const audit = await auditRows(inst.id);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      user_id: inst.admin.id,
      action: 'password_reset_requested',
      table_name: 'app_user',
      record_id: String(rows[0].user_id),
    });
    expect(JSON.stringify(audit[0])).not.toContain(code);

    // Starting it changes nothing yet: the member decides with the code.
    expect((await me(account.accessToken)).status).toBe(200);
    expect((await reset(account.email, code)).status).toBe(204);
    expect((await me(account.accessToken)).status).toBe(401);
  });

  it('is only for institution admins and only for members of that institution', async () => {
    const inst = await institution();
    const other = await institution();
    const member = await signUpComplete(ctx);
    const membershipId = await addMembership(ctx, member.id, inst.id, 'student');
    const teacher = await signUpComplete(ctx);
    await addMembership(ctx, teacher.id, inst.id, 'teacher');

    expect((await start(teacher.accessToken, inst.id, membershipId)).body.error.code).toBe('ROLE_REQUIRED');
    expect((await start(other.admin.accessToken, inst.id, membershipId)).body.error.code).toBe('NOT_A_MEMBER');
    expect((await start(other.admin.accessToken, other.id, membershipId)).body.error.code).toBe('MEMBER_NOT_FOUND');
    expect(resetsTo(member.email)).toHaveLength(0);
    expect(await auditRows(inst.id)).toHaveLength(0);
  });

  it('refuses inactive memberships and accounts not activated or blocked, without code or audit row', async () => {
    const inst = await institution();
    const cases: [string, number, string][] = [];
    for (const status of ['invited', 'pending', 'rejected', 'removed']) {
      const person = await signUpComplete(ctx);
      cases.push([person.email, await addMembership(ctx, person.id, inst.id, 'student', status), 'NOT_ACTIVE']);
    }
    const preloaded = uniqueEmail();
    const { rows } = await ctx.pool.query('INSERT INTO app_user (email) VALUES ($1) RETURNING user_id', [preloaded]);
    cases.push([preloaded, await addMembership(ctx, rows[0].user_id, inst.id, 'student'), 'ACCOUNT_NOT_ACTIVATED']);
    const blocked = await signUpComplete(ctx);
    await ctx.pool.query('UPDATE app_user SET is_active = FALSE WHERE user_id = $1', [blocked.id]);
    cases.push([blocked.email, await addMembership(ctx, blocked.id, inst.id, 'student'), 'ACCOUNT_DISABLED']);

    for (const [email, membershipId, code] of cases) {
      const res = await start(inst.admin.accessToken, inst.id, membershipId);
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe(code);
      expect(await codeRows(email)).toHaveLength(0);
      expect(resetsTo(email)).toHaveLength(0);
    }
    expect(await auditRows(inst.id)).toHaveLength(0);
  });

  it('sends one code per minute and at most 5 per hour to the same member', async () => {
    const inst = await institution(limited);
    const member = await signUpComplete(limited);
    const membershipId = await addMembership(limited, member.id, inst.id, 'student');
    const again = () => start(inst.admin.accessToken, inst.id, membershipId, limited);
    for (let n = 0; n < 5; n += 1) {
      expect((await again()).status).toBe(204);
      if (n === 0) expect((await again()).body.error.code).toBe('RESEND_TOO_SOON');
      await backdateCodes(member.email, 61, limited);
    }
    const res = await again();
    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe('TOO_MANY_ATTEMPTS');
    expect(resetsTo(member.email, limited)).toHaveLength(5);

    // An admin of another institution still gets the 404 of a stranger, not the 429 of this member.
    const other = await institution(limited);
    const stranger = await start(other.admin.accessToken, other.id, membershipId, limited);
    expect(stranger.status).toBe(404);
    expect(stranger.body.error.code).toBe('MEMBER_NOT_FOUND');
  });

  it('lets two admins reset each other at the same time', async () => {
    const inst = await institution();
    const second = await signUpComplete(ctx);
    const secondMembership = await addMembership(ctx, second.id, inst.id, 'institution_admin');
    const { rows } = await ctx.pool.query('SELECT membership_id FROM membership WHERE user_id = $1', [inst.admin.id]);

    // Each transaction waits until the other one also holds its user row.
    const users = createUserRepository(ctx.pool);
    let holding = 0;
    let bothHold = () => {};
    const barrier = new Promise<void>((resolve) => (bothHold = resolve));
    const resets = createPasswordResetService({
      pool: ctx.pool,
      users: {
        ...users,
        async lockForCode(client, id) {
          await users.lockForCode(client, id);
          holding += 1;
          if (holding === 2) bothHold();
          await barrier;
        },
      },
      codes: createEmailCodes(ctx.config.jwtSecret),
      mailer: ctx.mail.mailer,
    });
    const members = createMembersService(ctx.pool, resets);
    const scope = { institutionId: inst.id } as InstitutionScope;
    await Promise.all([
      members.startPasswordReset({ userId: inst.admin.id, scope }, secondMembership),
      members.startPasswordReset({ userId: second.id, scope }, rows[0].membership_id),
    ]);
    expect(resetsTo(inst.admin.email)).toHaveLength(1);
    expect(resetsTo(second.email)).toHaveLength(1);
    expect(await auditRows(inst.id)).toHaveLength(2);
  });
});
