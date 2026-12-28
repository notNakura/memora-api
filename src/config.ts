import { z } from 'zod';
import { isProduction, loadMailConfig, type MailConfig } from './auth/mail-config.js';

export type Config = {
  port: number;
  databaseUrl: string;
  jwtSecret: string;
  corsOrigins: string[];
  accessTokenTtl: string;
  refreshTokenTtl: string;
  /** Proxies in front of the API (Express "trust proxy" hops); 0 = trust none. */
  trustProxy?: number;
  /** null: the codes are written to the console (never in production). */
  mail: MailConfig | null;
  /** Where people reach this server, without a final slash (https://servidor.ejemplo:10000): the invitation links use it. */
  publicUrl: string;
  /** null: the messages name no address. */
  supportEmail: string | null;
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const jwtSecret = env.JWT_SECRET ?? '';
  if (jwtSecret.length < 32) {
    throw new Error('JWT_SECRET must be set and at least 32 characters long (see .env.example).');
  }
  if (!env.DATABASE_URL) throw new Error('DATABASE_URL must be set (see .env.example).');
  const port = Number(env.PORT ?? 3000);
  return {
    port,
    databaseUrl: env.DATABASE_URL,
    jwtSecret,
    corsOrigins: (env.CORS_ORIGINS ?? '').split(',').map((o) => o.trim()).filter(Boolean),
    accessTokenTtl: '15m',
    refreshTokenTtl: '30d',
    trustProxy: parseTrustProxy(env.TRUST_PROXY),
    mail: loadMailConfig(env),
    publicUrl: parsePublicUrl(env, port),
    supportEmail: parseSupportEmail(env),
  };
}

/** The QR of the application holds 213 characters, and the link adds "/u/" and the code. */
const MAX_PUBLIC_URL = 200;

/** Only in development it may be missing. Whatever follows the port is refused: the application builds the same link. */
function parsePublicUrl(env: NodeJS.ProcessEnv, port: number): string {
  const production = isProduction(env);
  const raw = (env.PUBLIC_URL ?? '').trim();
  if (!raw && !production) return `http://localhost:${port}`;
  const url = URL.canParse(raw) ? new URL(raw) : null;
  const isAddress = url !== null && /^https?:$/.test(url.protocol) && url.href === `${url.origin}/`;
  if (!isAddress || url.origin.length > MAX_PUBLIC_URL || (production && url.protocol !== 'https:')) {
    throw new Error('PUBLIC_URL must be the https address of this server, with its port if it has one and nothing after it (see .env.example).');
  }
  return url.origin;
}

/** Also read by the internal tool, which does not need the rest. The notices that carry it have 200 characters. */
export function parseSupportEmail(env: NodeJS.ProcessEnv): string | null {
  const email = (env.SUPPORT_EMAIL ?? '').trim();
  if (!email) return null;
  if (email.length > 60 || !z.email().safeParse(email).success) {
    throw new Error('SUPPORT_EMAIL must be an email address of up to 60 characters.');
  }
  return email;
}

/** TRUST_PROXY must be a whole number of proxy hops (0 = none); anything else is a configuration error. */
function parseTrustProxy(raw: string | undefined): number {
  const value = (raw ?? '0').trim() || '0';
  if (!/^\d+$/.test(value)) throw new Error('TRUST_PROXY must be a whole number of proxies (0 = none).');
  return Number(value);
}
