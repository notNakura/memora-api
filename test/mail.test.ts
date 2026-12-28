// Real emails (RF-01, RF-36, RF-68) against a fake SMTP server on this machine: nothing leaves it.
import { createServer, type AddressInfo, type Socket } from 'node:net';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import type { MailConfig } from '../src/auth/mail-config.js';
import { SmtpMailer } from '../src/auth/mailer.js';
import { loadConfig } from '../src/config.js';
import { createTestContext } from './helpers.js';

const PASSWORD = 'clave-segura-1';
const SMTP_PASSWORD = 'clave-del-servidor';

/** 'reject' answers with an error that quotes the whole email; 'silent' accepts the connection and never greets. */
type Mode = 'accept' | 'reject' | 'silent';

async function startSmtp() {
  const state = { mode: 'accept' as Mode, commands: [] as string[], emails: [] as { to: string; raw: string; text: string }[] };
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket)).on('error', () => undefined);
    if (state.mode === 'silent') return;
    const reply = (line: string) => socket.write(`${line}\r\n`);
    let buffer = '';
    let inData = false;
    let to = '';
    reply('220 falso.local ESMTP');
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      for (;;) {
        const end = inData ? '\r\n.\r\n' : '\r\n';
        const at = buffer.indexOf(end);
        if (at < 0) return;
        const piece = buffer.slice(0, at);
        buffer = buffer.slice(at + end.length);
        if (inData) {
          inData = false;
          const text = decodeBody(piece);
          if (state.mode === 'reject') reply(`550 5.7.1 rechazado para ${to}: ${text.replace(/\s+/g, ' ')}`);
          else {
            state.emails.push({ to, raw: piece, text });
            reply('250 2.0.0 aceptado');
          }
          continue;
        }
        state.commands.push(piece);
        const verb = piece.split(' ')[0].toUpperCase();
        if (verb === 'EHLO') reply('250-falso.local\r\n250 AUTH PLAIN');
        else if (verb === 'AUTH') reply('235 2.7.0 bien');
        else if (verb === 'DATA') {
          inData = true;
          reply('354 adelante');
        } else if (verb === 'QUIT') socket.end('221 adios\r\n');
        else {
          if (verb === 'RCPT') to = /<(.*)>/.exec(piece)![1];
          reply('250 2.0.0 bien');
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    state,
    port: (server.address() as AddressInfo).port,
    connections: () => sockets.size,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

/** Text of a one-part message sent as quoted-printable or base64. */
function decodeBody(raw: string) {
  const split = raw.indexOf('\r\n\r\n');
  const [head, body] = [raw.slice(0, split), raw.slice(split + 4)];
  if (/^content-transfer-encoding: base64/im.test(head)) return Buffer.from(body, 'base64').toString('utf8');
  const bytes = body.replace(/=\r\n/g, '').replace(/=([0-9A-F]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  return Buffer.from(bytes, 'latin1').toString('utf8');
}

let ctx: Awaited<ReturnType<typeof createTestContext>>;
let smtp: Awaited<ReturnType<typeof startSmtp>>;
let mail: MailConfig;
let app: ReturnType<typeof createApp>;
beforeAll(async () => {
  [ctx, smtp] = await Promise.all([createTestContext(), startSmtp()]);
  mail = {
    host: '127.0.0.1',
    port: smtp.port,
    security: 'none',
    auth: { user: 'memora', pass: SMTP_PASSWORD },
    from: { name: 'Memora', address: 'codigos@memora.test' },
  };
  app = createApp({ ...ctx.config, mail }, ctx.pool, { rateLimits: 'off' });
});
afterAll(async () => {
  await Promise.all([ctx.close(), smtp.close()]);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  Object.assign(smtp.state, { mode: 'accept', commands: [], emails: [] });
});

let counter = 0;
const uniqueEmail = () => {
  counter += 1;
  return `correo${counter}@unerg.edu.ve`;
};
const post = (path: string, body: object, token?: string, target = app) => {
  const req = request(target).post(path);
  if (token) req.set('Authorization', `Bearer ${token}`);
  return req.send(body);
};
const register = (email: string, target = app) => post('/auth/register', { email, password: PASSWORD }, undefined, target);
const codeIn = (text: string) => /\b\d{6}\b/.exec(text)![0];
async function emailTo(email: string, count = 1) {
  await vi.waitFor(() => expect(smtp.state.emails.filter((e) => e.to === email)).toHaveLength(count), 5000);
  return smtp.state.emails.filter((e) => e.to === email).at(-1)!;
}
/** Everything written to the console during a test, in one string. */
function watchConsole() {
  const lines: string[] = [];
  for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, method).mockImplementation((...args) => void lines.push(args.map((a) => a?.stack ?? String(a)).join(' ')));
  }
  return lines;
}
const allowAnotherCode = (email: string) =>
  ctx.pool.query(
    `UPDATE email_code SET created_at = created_at - INTERVAL '61 seconds'
      WHERE user_id = (SELECT user_id FROM app_user WHERE email = $1)`,
    [email],
  );

describe('emails sent by SMTP', () => {
  it('delivers the verification and the reset codes, in Spanish, and both work', async () => {
    const lines = watchConsole();
    const email = uniqueEmail();
    const { accessToken } = (await register(email)).body;
    const verification = await emailTo(email);
    expect(verification.raw).toMatch(/^From: Memora <codigos@memora\.test>/m);
    expect(verification.text).toContain('Tu código para verificar tu correo en Memora es:');
    expect(verification.text).toContain('Vence en 15 minutos');
    expect((await post('/auth/email/verify', { code: codeIn(verification.text) }, accessToken)).status).toBe(200);

    expect((await post('/auth/password/forgot', { email })).status).toBe(204);
    const recovery = await emailTo(email, 2);
    expect(recovery.text).toContain('Tu código para elegir una contraseña nueva es:');
    const reset = await post('/auth/password/reset', { email, code: codeIn(recovery.text), password: 'clave-nueva-22' });
    expect(reset.status).toBe(204);

    expect(smtp.state.commands).toContain(`AUTH PLAIN ${Buffer.from(`\0memora\0${SMTP_PASSWORD}`).toString('base64')}`);
    expect(lines).toEqual([]);
  });

  it('sends nothing, not even the password, when the server does not offer the required encryption', async () => {
    const mailer = new SmtpMailer({ ...mail, security: 'starttls' });
    await expect(mailer.sendVerificationCode('ana@unerg.edu.ve', '123456')).rejects.toThrow(/^E[A-Z]+/);
    expect(smtp.state.commands.filter((c) => /^(AUTH|MAIL|DATA)/.test(c))).toEqual([]);
  });
});

describe('when the email fails', () => {
  it('answers as usual and logs the reason without the code, the address or the server answer', async () => {
    const lines = watchConsole();
    const failures = () => lines.filter((l) => l.startsWith('Email not sent'));
    smtp.state.mode = 'reject';
    const email = uniqueEmail();
    const registered = await register(email);
    expect(registered.status).toBe(201);
    await vi.waitFor(() => expect(failures()).toHaveLength(1), 5000);

    await allowAnotherCode(email);
    expect((await post('/auth/email/resend', {}, registered.body.accessToken)).status).toBe(204);
    await vi.waitFor(() => expect(failures()).toHaveLength(2), 5000);

    await ctx.pool.query('UPDATE app_user SET email_verified_at = LOCALTIMESTAMP WHERE email = $1', [email]);
    const known = await post('/auth/password/forgot', { email });
    const unknown = await post('/auth/password/forgot', { email: uniqueEmail() });
    expect([known.status, known.text]).toEqual([204, '']);
    expect([unknown.status, unknown.text]).toEqual([204, '']);
    await vi.waitFor(() => expect(failures()).toHaveLength(3), 5000);

    const id = registered.body.user.id;
    expect(lines).toEqual([
      `Email not sent (verification code, user ${id}): EMESSAGE 550`,
      `Email not sent (verification code, user ${id}): EMESSAGE 550`,
      `Email not sent (password reset code, user ${id}): EMESSAGE 550`,
    ]);
  });

  it('keeps the code out of the error itself', async () => {
    smtp.state.mode = 'reject';
    const err = await new SmtpMailer(mail).sendPasswordResetCode('ana@unerg.edu.ve', '482913').catch((e: unknown) => e);
    expect(err).toMatchObject({ name: 'EmailNotSentError', message: 'EMESSAGE 550' });
    const everything = JSON.stringify(Object.getOwnPropertyNames(err).map((key) => String((err as never)[key])));
    expect(everything).not.toContain('482913');
    expect(everything).not.toContain('ana@');
  });

  it('gives up on a server that does not answer', async () => {
    smtp.state.mode = 'silent';
    const slowStep = new SmtpMailer(mail, { step: 200, total: 5000 });
    await expect(slowStep.sendVerificationCode('ana@unerg.edu.ve', '123456')).rejects.toThrow('ETIMEDOUT');
    const slowTotal = new SmtpMailer(mail, { step: 5000, total: 200 });
    await expect(slowTotal.sendVerificationCode('ana@unerg.edu.ve', '123456')).rejects.toThrow('EABORT');
  });

  it('answers without waiting for the mail server and holds no transaction meanwhile', async () => {
    const lines = watchConsole();
    smtp.state.mode = 'silent';
    const mailer = new SmtpMailer(mail, { step: 3000, total: 3000 });
    const slow = createApp(ctx.config, ctx.pool, { mailer, rateLimits: 'off' });
    expect((await register(uniqueEmail(), slow)).status).toBe(201);
    // Still trying: the answer arrived first and the database connection is free.
    await vi.waitFor(() => expect(smtp.connections()).toBe(1), 2000);
    expect(lines).toEqual([]);
    const { rows } = await ctx.pool.query(
      `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND state LIKE 'idle in transaction%'`,
    );
    expect(rows).toHaveLength(0);
    await vi.waitFor(() => expect(lines).toHaveLength(1), 8000);
  });
});

describe('mail settings', () => {
  const base = { DATABASE_URL: 'postgres://x', JWT_SECRET: 'x'.repeat(32), PUBLIC_URL: 'https://servidor.ejemplo' };
  const smtpEnv = {
    SMTP_HOST: 'smtp.ejemplo.com',
    SMTP_PORT: '587',
    SMTP_SECURITY: 'starttls',
    SMTP_USER: 'memora@ejemplo.com',
    SMTP_PASSWORD: 'clave-secreta',
    MAIL_FROM: 'Memora <memora@ejemplo.com>',
  };

  it('reads them from the environment', () => {
    expect(loadConfig({ ...base, ...smtpEnv, NODE_ENV: 'production' }).mail).toEqual({
      host: 'smtp.ejemplo.com',
      port: 587,
      security: 'starttls',
      auth: { user: 'memora@ejemplo.com', pass: 'clave-secreta' },
      from: { name: 'Memora', address: 'memora@ejemplo.com' },
    });
  });

  it('does not start in production when any of them is missing', () => {
    expect(() => loadConfig({ ...base, NODE_ENV: 'production' })).toThrow(Object.keys(smtpEnv).join(', '));
    for (const name of Object.keys(smtpEnv)) {
      const env = { ...base, ...smtpEnv, NODE_ENV: 'production', [name]: ' ' };
      expect(() => loadConfig(env)).toThrow(`Missing mail settings: ${name} `);
    }
  });

  it('counts capitals and spaces around the name as production too', () => {
    for (const NODE_ENV of ['Production', ' production ']) expect(() => loadConfig({ ...base, NODE_ENV })).toThrow('Missing mail settings');
  });

  it('never writes codes to the console in production', () => {
    vi.stubEnv('NODE_ENV', 'production');
    expect(() => createApp({ ...ctx.config, mail: null }, ctx.pool)).toThrow('not allowed in production');
  });

  it('uses the console in development only when nothing is set', () => {
    expect(loadConfig(base).mail).toBeNull();
    expect(() => loadConfig({ ...base, SMTP_HOST: 'smtp.ejemplo.com' })).toThrow('Missing mail settings: SMTP_PORT');
    const local = { SMTP_HOST: 'localhost', SMTP_PORT: '1025', SMTP_SECURITY: 'none', MAIL_FROM: 'memora@ejemplo.com' };
    expect(loadConfig({ ...base, ...local }).mail).toMatchObject({ auth: undefined, from: { name: '' } });
    expect(() => loadConfig({ ...base, ...local, ...{ SMTP_USER: 'u', SMTP_PASSWORD: 'p' }, NODE_ENV: 'production' })).toThrow(
      'SMTP_SECURITY=none',
    );
  });

  it('rejects wrong values without showing them', () => {
    for (const [name, value] of [
      ['SMTP_PORT', 'clave-secreta'],
      ['SMTP_PORT', '70000'],
      ['SMTP_SECURITY', 'clave-secreta'],
      ['MAIL_FROM', 'clave-secreta'],
      ['MAIL_FROM', 'Memora <a@ejemplo.com, b@ejemplo.com>'],
    ]) {
      let message = '';
      try {
        loadConfig({ ...base, ...smtpEnv, [name]: value });
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message).toContain(name);
      expect(message).not.toContain(value);
    }
  });
});
