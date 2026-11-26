// Signed tokens (HS256). No session table: on every use the user row's is_active is checked and the
// token's credential version must match the current password, so replacing it revokes older tokens.
import { createHmac } from 'node:crypto';
import { SignJWT, jwtVerify } from 'jose';

export type TokenType = 'access' | 'refresh';
export type TokenPair = { accessToken: string; refreshToken: string };
export type TokenClaims = { userId: number; credentialVersion: string };

export function createTokenService(secret: string, ttl: { access: string; refresh: string }) {
  const key = new TextEncoder().encode(secret);

  /** Short fingerprint of the password hash; it changes whenever the password is replaced. */
  const credentialVersion = (passwordHash: string | null) =>
    createHmac('sha256', secret).update(passwordHash ?? '').digest('hex').slice(0, 16);

  const sign = (userId: number, typ: TokenType, cv: string) =>
    new SignJWT({ typ, cv })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(String(userId))
      .setIssuedAt()
      .setExpirationTime(typ === 'access' ? ttl.access : ttl.refresh)
      .sign(key);

  return {
    credentialVersion,
    /** Issues tokens bound to the user's current password hash. */
    async issue(userId: number, passwordHash: string | null): Promise<TokenPair> {
      const cv = credentialVersion(passwordHash);
      return { accessToken: await sign(userId, 'access', cv), refreshToken: await sign(userId, 'refresh', cv) };
    },
    /** Returns the claims, or null when the token is invalid, expired, of another type or unbound. */
    async verify(token: string, typ: TokenType): Promise<TokenClaims | null> {
      try {
        const { payload } = await jwtVerify(token, key, { algorithms: ['HS256'] });
        const id = Number(payload.sub);
        if (payload.typ !== typ || !Number.isInteger(id) || typeof payload.cv !== 'string') return null;
        return { userId: id, credentialVersion: payload.cv };
      } catch {
        return null;
      }
    },
  };
}

export type TokenService = ReturnType<typeof createTokenService>;
