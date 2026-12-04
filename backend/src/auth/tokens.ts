import { createHash, randomBytes } from 'node:crypto';

/** 256-bit random session token, URL-safe for use in a cookie. */
export function generateSessionToken(): string {
  return randomBytes(32).toString('base64url');
}

/** Only this hash is stored; the raw token lives in the user's cookie. */
export function hashSessionToken(token: string): Buffer {
  return createHash('sha256').update(token).digest();
}
