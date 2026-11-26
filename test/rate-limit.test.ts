// Rate limits of step 1, sign in and code resend (brute force and mail flooding).
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestContext } from './helpers.js';

let clock = Date.now();
let ctx: Awaited<ReturnType<typeof createTestContext>>;
beforeAll(async () => {
  ctx = await createTestContext({}, { now: () => clock, rateLimits: 'default' });
});
afterAll(async () => {
  await ctx.close();
});

const PASSWORD = 'clave-segura-1';
const MINUTE = 60_000;
let counter = 0;
const uniqueEmail = () => {
  counter += 1;
  return `limite${counter}@unerg.edu.ve`;
};
/** Each request comes from its own address unless one is given (the app trusts X-Forwarded-For in tests). */
let ipCounter = 0;
const freshIp = () => {
  ipCounter += 1;
  return `10.0.${Math.floor(ipCounter / 250)}.${(ipCounter % 250) + 1}`;
};
const register = (email: string, ip = freshIp()) =>
  request(ctx.app).post('/auth/register').set('X-Forwarded-For', ip).send({ email, password: PASSWORD });
const login = (email: string, password: string, ip = freshIp()) =>
  request(ctx.app).post('/auth/login').set('X-Forwarded-For', ip).send({ email, password });
const resend = (token: string) =>
  request(ctx.app).post('/auth/email/resend').set('Authorization', `Bearer ${token}`).send();
const backdateCodes = (email: string, seconds: number) =>
  ctx.pool.query(
    `UPDATE email_code SET created_at = created_at - make_interval(secs => $2)
     WHERE user_id = (SELECT user_id FROM app_user WHERE email = $1)`,
    [email, seconds],
  );

function expectTooMany(res: request.Response) {
  expect(res.status).toBe(429);
  expect(res.body.error.code).toBe('TOO_MANY_ATTEMPTS');
  expect(res.body.error.message).toMatch(/^Demasiados intentos\. Intenta de nuevo en \d+ minutos?\.$/);
  expect(res.body.error.retryAfter).toBeGreaterThan(0);
  expect(res.headers['retry-after']).toBe(String(res.body.error.retryAfter));
}

describe('POST /auth/login limits failed attempts', () => {
  it('blocks an email after 5 failed attempts in 15 minutes, even with the right password, and lifts it later', async () => {
    const email = uniqueEmail();
    await register(email);
    for (let i = 0; i < 5; i += 1) expect((await login(email, 'clave-mala-1')).status).toBe(401);

    expectTooMany(await login(email, PASSWORD));
    expectTooMany(await login(email.toUpperCase(), PASSWORD));

    clock += 15 * MINUTE + 1000;
    expect((await login(email, PASSWORD)).status).toBe(200);
  });

  it('checks at most 5 wrong passwords of one email even when they arrive at the same time', async () => {
    const email = uniqueEmail();
    await register(email);
    const results = await Promise.all(Array.from({ length: 20 }, () => login(email, 'clave-mala-1')));
    const statuses = results.map((r) => r.status);
    expect(statuses.filter((s) => s === 401)).toHaveLength(5);
    expect(statuses.filter((s) => s === 429)).toHaveLength(15);
  });

  it('checks at most 20 wrong passwords from one address even when they arrive at the same time', async () => {
    const ip = freshIp();
    const results = await Promise.all(
      Array.from({ length: 30 }, () => login(uniqueEmail(), 'clave-mala-1', ip)),
    );
    expect(results.filter((r) => r.status === 401)).toHaveLength(20);
    expect(results.filter((r) => r.status === 429)).toHaveLength(10);
  });

  it('does not count successful sign ins', async () => {
    const email = uniqueEmail();
    await register(email);
    for (let i = 0; i < 8; i += 1) expect((await login(email, PASSWORD)).status).toBe(200);
  });

  it('blocks an address after 20 failed attempts in 15 minutes across different emails', async () => {
    const ip = freshIp();
    for (let i = 0; i < 20; i += 1) expect((await login(uniqueEmail(), 'clave-mala-1', ip)).status).toBe(401);
    expectTooMany(await login(uniqueEmail(), 'clave-mala-1', ip));
    expect((await login(uniqueEmail(), 'clave-mala-1')).status).toBe(401);
  });
});

describe('POST /auth/register limits repetitions', () => {
  it('allows 5 registrations of one email per hour, then answers 429 without sending mail', async () => {
    const email = uniqueEmail();
    for (let i = 0; i < 5; i += 1) {
      expect((await register(email)).status).toBe(201);
      await backdateCodes(email, 61);
    }
    const sentBefore = ctx.mail.sent.length;
    expectTooMany(await register(email));
    expect(ctx.mail.sent.length).toBe(sentBefore);

    clock += 60 * MINUTE + 1000;
    expect((await register(email)).status).toBe(201);
  });

  it('allows 20 registrations per address per hour', async () => {
    const ip = freshIp();
    for (let i = 0; i < 20; i += 1) expect((await register(uniqueEmail(), ip)).status).toBe(201);
    const before = Number((await ctx.pool.query('SELECT COUNT(*) FROM app_user')).rows[0].count);
    expectTooMany(await register(uniqueEmail(), ip));
    expect(Number((await ctx.pool.query('SELECT COUNT(*) FROM app_user')).rows[0].count)).toBe(before);
  });
});

describe('POST /auth/email/resend limits codes per account', () => {
  it('sends at most 5 new codes per hour, then answers 429 TOO_MANY_ATTEMPTS', async () => {
    const email = uniqueEmail();
    const { accessToken } = (await register(email)).body;
    for (let i = 0; i < 5; i += 1) {
      await backdateCodes(email, 61);
      expect((await resend(accessToken)).status).toBe(204);
    }
    await backdateCodes(email, 61);
    const sentBefore = ctx.mail.sent.length;
    expectTooMany(await resend(accessToken));
    expect(ctx.mail.sent.length).toBe(sentBefore);
  });

  it('keeps answering RESEND_TOO_SOON inside the 60 s cooldown', async () => {
    const email = uniqueEmail();
    const { accessToken } = (await register(email)).body;
    const res = await resend(accessToken);
    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe('RESEND_TOO_SOON');
  });
});
