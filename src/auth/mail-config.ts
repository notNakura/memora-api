// Outgoing mail settings, read only from the environment (names in .env.example).
import { z } from 'zod';

export type MailConfig = {
  host: string;
  port: number;
  /** 'tls': encrypted from the start (port 465). 'starttls': must be upgraded before anything is sent (587). */
  security: 'tls' | 'starttls' | 'none';
  /** Missing only with security 'none' (a local test server). */
  auth?: { user: string; pass: string };
  from: { name: string; address: string };
};

const NAMES = ['SMTP_HOST', 'SMTP_PORT', 'SMTP_SECURITY', 'SMTP_USER', 'SMTP_PASSWORD', 'MAIL_FROM'] as const;

/** Capitals or spaces must not turn a published server into a development one, which writes the codes to the console. */
export const isProduction = (env: NodeJS.ProcessEnv) => env.NODE_ENV?.trim().toLowerCase() === 'production';

/**
 * null when nothing is configured: the codes go to the console, which production refuses. A half-filled
 * configuration is always an error. The messages name the variables and never show their values.
 */
export function loadMailConfig(env: NodeJS.ProcessEnv): MailConfig | null {
  const production = isProduction(env);
  const values = Object.fromEntries(NAMES.map((name) => [name, (env[name] ?? '').trim()])) as Record<
    (typeof NAMES)[number],
    string
  >;
  if (!production && NAMES.every((name) => !values[name])) return null;

  const security = values.SMTP_SECURITY;
  const noAuth = security === 'none' && !values.SMTP_USER && !values.SMTP_PASSWORD;
  const missing = NAMES.filter((name) => !values[name] && !(noAuth && (name === 'SMTP_USER' || name === 'SMTP_PASSWORD')));
  if (missing.length > 0) throw new Error(`Missing mail settings: ${missing.join(', ')} (see .env.example).`);

  if (security !== 'tls' && security !== 'starttls' && security !== 'none') {
    throw new Error('SMTP_SECURITY must be tls or starttls (none only for a local test server).');
  }
  if (production && security === 'none') throw new Error('SMTP_SECURITY=none is not allowed in production.');
  const port = Number(values.SMTP_PORT);
  if (!/^\d+$/.test(values.SMTP_PORT) || port < 1 || port > 65535) {
    throw new Error('SMTP_PORT must be a port number (465 for tls, 587 for starttls).');
  }
  return {
    host: values.SMTP_HOST,
    port,
    security,
    auth: noAuth ? undefined : { user: values.SMTP_USER, pass: env.SMTP_PASSWORD! },
    from: parseFrom(values.MAIL_FROM),
  };
}

/** "Memora <correo@dominio>" or only the address. */
function parseFrom(raw: string): MailConfig['from'] {
  const [, name, bracketed] = /^([^<>\r\n]*)<([^<>]+)>$/.exec(raw) ?? [];
  const address = (bracketed ?? raw).trim();
  if (!z.email().safeParse(address).success) {
    throw new Error('MAIL_FROM must be an email address, alone or as "Memora <address>".');
  }
  return { name: (name ?? '').trim().replace(/^"(.*)"$/, '$1'), address };
}
