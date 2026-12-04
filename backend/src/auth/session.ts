import type { CookieOptions, Request, RequestHandler, Response } from 'express';
import type { Config } from '../config.js';
import type { Pool } from '../db/pool.js';
import { type AuthUser, findActiveSession, touchSession } from './store.js';
import { hashSessionToken } from './tokens.js';

declare global {
  namespace Express {
    interface Request {
      /** Set by loadSession when the request carries a valid session cookie. */
      user?: AuthUser;
    }
  }
}

// Avoid a write on every request: refresh last_seen_at at most once a minute.
const TOUCH_INTERVAL_MS = 60_000;

type SessionConfig = Config['session'];

export function sessionCookieOptions(session: SessionConfig): CookieOptions {
  return {
    httpOnly: true,
    secure: session.cookieSecure,
    // Strict: the cookie is never sent on cross-site requests, which blocks
    // CSRF for browsers that support SameSite.
    sameSite: 'strict',
    path: '/',
    maxAge: session.ttlMs,
  };
}

export function readSessionToken(req: Request, session: SessionConfig): string | undefined {
  const value: unknown = req.cookies?.[session.cookieName];
  // Tokens are 43-char base64url; reject anything else before hashing.
  return typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value) ? value : undefined;
}

export function clearSessionCookie(res: Response, session: SessionConfig): void {
  const { maxAge: _maxAge, ...options } = sessionCookieOptions(session);
  res.clearCookie(session.cookieName, options);
}

/** Resolves the session cookie to a user and sets req.user. Never rejects. */
export function loadSession(pool: Pool, session: SessionConfig): RequestHandler {
  return async (req, res, next) => {
    const token = readSessionToken(req, session);
    if (!token) {
      next();
      return;
    }
    try {
      const record = await findActiveSession(pool, hashSessionToken(token), session.idleMs);
      if (!record) {
        clearSessionCookie(res, session);
        next();
        return;
      }
      req.user = record.user;
      if (Date.now() - record.lastSeenAt.getTime() > TOUCH_INTERVAL_MS) {
        await touchSession(pool, record.id);
      }
      next();
    } catch (err) {
      next(err);
    }
  };
}

/** Rejects the request with 401 unless loadSession found a user. */
export const requireAuth: RequestHandler = (req, res, next) => {
  if (!req.user) {
    res.status(401).json({ error: 'Not signed in' });
    return;
  }
  next();
};
