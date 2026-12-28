import { loadMailConfig, type MailConfig } from './auth/mail-config.js';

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
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const jwtSecret = env.JWT_SECRET ?? '';
  if (jwtSecret.length < 32) {
    throw new Error('JWT_SECRET must be set and at least 32 characters long (see .env.example).');
  }
  if (!env.DATABASE_URL) throw new Error('DATABASE_URL must be set (see .env.example).');
  return {
    port: Number(env.PORT ?? 3000),
    databaseUrl: env.DATABASE_URL,
    jwtSecret,
    corsOrigins: (env.CORS_ORIGINS ?? '').split(',').map((o) => o.trim()).filter(Boolean),
    accessTokenTtl: '15m',
    refreshTokenTtl: '30d',
    trustProxy: parseTrustProxy(env.TRUST_PROXY),
    mail: loadMailConfig(env),
  };
}

/** TRUST_PROXY must be a whole number of proxy hops (0 = none); anything else is a configuration error. */
function parseTrustProxy(raw: string | undefined): number {
  const value = (raw ?? '0').trim() || '0';
  if (!/^\d+$/.test(value)) throw new Error('TRUST_PROXY must be a whole number of proxies (0 = none).');
  return Number(value);
}
