// The invitation link (RF-04): the address of the server and its public page.
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { createTestContext } from './helpers.js';

describe('GET /u/:code', () => {
  let ctx: Awaited<ReturnType<typeof createTestContext>>;
  beforeAll(async () => {
    ctx = await createTestContext();
  });
  afterAll(() => ctx.close());
  const open = (path: string) => request(ctx.app).get(path);

  it('shows the code and the button that opens the application, with nothing from other sites', async () => {
    const res = await open('/u/sk3a26');
    expect([res.status, res.type]).toEqual([200, 'text/html']);
    expect(res.text).toContain('>SK3A26<');
    expect(res.text).toContain('<a class="button" href="memora://u/SK3A26">Abrir en Memora</a>');
    expect(res.text).not.toMatch(/https?:|<script|<img|<link|@import|url\(/);
    expect(res.headers['content-security-policy']).toMatch(/^default-src 'none'; style-src 'sha256-[^']+'; .*frame-ancestors 'none'$/);
    expect(res.headers).toMatchObject({ 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'cache-control': 'no-store' });
  });

  it('is the same for a code that exists and for one that does not', async () => {
    const { rows } = await ctx.pool.query('SELECT join_code FROM section LIMIT 1');
    const real = rows[0].join_code as string;
    const [exists, unknown] = [await open(`/u/${real}`), await open('/u/ZZZZZZ')];
    expect(exists.status).toBe(200);
    expect(exists.text.replaceAll(real, 'ZZZZZZ')).toBe(unknown.text);
  });

  it('never writes back what is not a code', async () => {
    const wrong = await open('/u/SK3A2');
    expect(wrong.status).toBe(404);
    for (const text of ['<script>alert(1)</script>', '"onclick="x', 'SK3A26\n', 'SK3A26"', 'ſK3A26', 'SKIO01', 'x'.repeat(2000)]) {
      const res = await open(`/u/${encodeURIComponent(text)}`);
      expect([res.status, res.text]).toEqual([404, wrong.text]);
    }
    expect((await open('/u/%E0%A4%A')).status).toBe(400);
  });
});

describe('PUBLIC_URL and SUPPORT_EMAIL', () => {
  const base = { DATABASE_URL: 'postgres://x', JWT_SECRET: 'x'.repeat(32), PORT: '3170' };
  const smtp = {
    SMTP_HOST: 'smtp.example.com', SMTP_PORT: '465', SMTP_SECURITY: 'tls', SMTP_USER: 'u', SMTP_PASSWORD: 'p', MAIL_FROM: 'memora@example.com',
  };
  const production = { ...base, ...smtp, NODE_ENV: 'production' };

  it('keeps the port and drops the final slash; in development this computer is enough', () => {
    expect(loadConfig({ ...production, PUBLIC_URL: ' https://servidor.ejemplo:10000/ ' }).publicUrl).toBe('https://servidor.ejemplo:10000');
    expect(loadConfig(base).publicUrl).toBe('http://localhost:3170');
    expect(loadConfig({ ...base, PUBLIC_URL: 'http://192.168.1.10:3000' }).publicUrl).toBe('http://192.168.1.10:3000');
  });

  it('production needs an https address', () => {
    for (const PUBLIC_URL of [undefined, ' ', 'http://servidor.ejemplo']) {
      expect(() => loadConfig({ ...production, PUBLIC_URL })).toThrow('PUBLIC_URL must be');
    }
  });

  it('refuses what is not only an address', () => {
    for (const PUBLIC_URL of [
      'servidor.ejemplo:10000', 'https://servidor.ejemplo/u', 'https://servidor.ejemplo?a=1', 'https://a:b@servidor.ejemplo', 'javascript:alert(1)',
      `https://${'a.'.repeat(100)}ejemplo`,
    ]) {
      expect(() => loadConfig({ ...base, PUBLIC_URL }), PUBLIC_URL).toThrow('PUBLIC_URL must be');
    }
  });

  it('the support address is optional and must be one', () => {
    expect(loadConfig(base).supportEmail).toBeNull();
    expect(loadConfig({ ...base, SUPPORT_EMAIL: ' ayuda@example.com ' }).supportEmail).toBe('ayuda@example.com');
    for (const SUPPORT_EMAIL of ['ayuda', `${'a'.repeat(50)}@example.com`]) {
      expect(() => loadConfig({ ...base, SUPPORT_EMAIL })).toThrow('SUPPORT_EMAIL must be');
    }
  });
});
