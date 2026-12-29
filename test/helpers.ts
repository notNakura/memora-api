// Creates a throwaway database with db/schema.sql (schema "memora" + sample data) for each test file
// and drops it afterwards.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { createApp } from '../src/app.js';
import type { Mailer } from '../src/auth/mailer.js';
import { createTokenService } from '../src/auth/tokens.js';
import type { Config } from '../src/config.js';
import { createPool } from '../src/db.js';

const ADMIN_URL = process.env.TEST_DATABASE_ADMIN_URL ?? 'postgres://memora:memora@localhost:5434/postgres';
const schema = readFileSync(new URL('../db/schema.sql', import.meta.url), 'utf8');

/** Captures the codes instead of sending emails. */
export function createFakeMailer() {
  const sent: { email: string; code: string }[] = [];
  const resets: { email: string; code: string }[] = [];
  const mailer: Mailer = {
    async sendVerificationCode(email, code) {
      sent.push({ email, code });
    },
    async sendPasswordResetCode(email, code) {
      resets.push({ email, code });
    },
  };
  return {
    mailer,
    sent,
    /** Password reset codes. */
    resets,
    lastCode(email: string) {
      const found = sent.filter((s) => s.email === email).at(-1);
      if (!found) throw new Error(`no code sent to ${email}`);
      return found.code;
    },
  };
}

/**
 * Rate limits are off unless `deps.rateLimits` is 'default': the other suites send many requests from
 * one address. In tests the app trusts X-Forwarded-For so each request can come from its own address.
 */
export async function createTestContext(
  overrides: Partial<Config> = {},
  deps: { now?: () => number; rateLimits?: 'default' } = {},
) {
  const dbName = `memora_test_${randomBytes(6).toString('hex')}`;
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${dbName}`);
  await admin.end();

  const url = new URL(ADMIN_URL);
  url.pathname = `/${dbName}`;
  const pool = createPool(url.toString());
  const closed: Promise<void>[] = [];
  pool.on('connect', (client) => closed.push(new Promise((resolve) => client.once('end', resolve))));
  await pool.query(schema);

  const config: Config = {
    port: 0,
    databaseUrl: url.toString(),
    jwtSecret: 'test-secret-test-secret-test-secret-123',
    corsOrigins: [],
    accessTokenTtl: '15m',
    refreshTokenTtl: '30d',
    mail: null,
    publicUrl: 'https://servidor.ejemplo:10000',
    supportEmail: null,
    ...overrides,
  };
  const mail = createFakeMailer();

  return {
    app: createApp(config, pool, {
      mailer: mail.mailer,
      now: deps.now,
      rateLimits: deps.rateLimits === 'default' ? undefined : 'off',
      trustProxy: true,
    }),
    pool,
    config,
    mail,
    async close() {
      // pool.end() resolves before its connections are closed. Dropping the database without FORCE makes
      // a connection left open by a test fail here instead of being cut.
      await pool.end();
      await Promise.all(closed);
      const cleanup = new pg.Client({ connectionString: ADMIN_URL });
      await cleanup.connect();
      await cleanup.query(`DROP DATABASE IF EXISTS ${dbName}`);
      await cleanup.end();
    },
  };
}

export const validProfile = {
  nationalId: 'V-27.123.456',
  firstNames: 'Ana Sofía',
  lastNames: 'Torres Díaz',
  birthDate: '2005-02-14',
  sex: 'female',
};

type TestContext = Awaited<ReturnType<typeof createTestContext>>;

let personCounter = 0;
/** Not a real bcrypt hash: these people never sign in with a password (keeps the suites fast). */
const FIXTURE_PASSWORD_HASH = '$2b$12$fixtureHashFixtureHashFixtureHashFixtureHashFixtureHa';

/**
 * Inserts a person who finished steps 1-3 (verified email, complete profile) and issues their session
 * tokens directly, without bcrypt. Each call gets its own email and cédula unless they are given.
 */
export async function signUpComplete(
  ctx: TestContext,
  options: { email?: string; nationalId?: string; firstNames?: string; lastNames?: string } = {},
) {
  personCounter += 1;
  const email = options.email ?? `persona.completa${personCounter}.${randomBytes(3).toString('hex')}@unerg.edu.ve`;
  const nationalId = options.nationalId ?? `V-${26_000_000 + personCounter}`;
  const { rows } = await ctx.pool.query(
    `INSERT INTO app_user (email, email_verified_at, password_hash, national_id, first_names, last_names)
     VALUES ($1, LOCALTIMESTAMP, $2, $3, $4, $5) RETURNING user_id`,
    [
      email,
      FIXTURE_PASSWORD_HASH,
      nationalId,
      options.firstNames ?? validProfile.firstNames,
      options.lastNames ?? validProfile.lastNames,
    ],
  );
  const id = rows[0].user_id as number;
  const tokens = createTokenService(ctx.config.jwtSecret, {
    access: ctx.config.accessTokenTtl,
    refresh: ctx.config.refreshTokenTtl,
  });
  const { accessToken } = await tokens.issue(id, FIXTURE_PASSWORD_HASH);
  return { id, email, accessToken };
}
