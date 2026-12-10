import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import {
  clearSessionCookie,
  readSessionToken,
  requireAuth,
  sessionCookieOptions,
} from '../auth/session.js';
import {
  PASSWORD_MAX_LENGTH,
  hashPassword,
  needsRehash,
  verifyAgainstDummy,
  verifyPassword,
} from '../auth/passwords.js';
import {
  createSession,
  deleteSessionByTokenHash,
  findUserByEmail,
  recordLogin,
  setUserPassword,
} from '../auth/store.js';
import { generateSessionToken, hashSessionToken } from '../auth/tokens.js';
import type { Config } from '../config.js';
import type { Pool } from '../db/pool.js';
import { asyncHandler } from '../middleware/asyncHandler.js';

const loginSchema = z.object({
  email: z.string().trim().max(254).pipe(z.email()),
  password: z.string().min(1).max(PASSWORD_MAX_LENGTH),
});

const INVALID_CREDENTIALS = 'Invalid email or password';

export function authRouter(pool: Pool, config: Config): Router {
  const router = Router();
  const session = config.session;

  // Auth responses are per-user and must never be cached.
  router.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  // Brute-force protection on top of the general /api limiter. Successful
  // logins do not count, so a legitimate user is not locked out.
  const loginLimiter = rateLimit({
    windowMs: config.loginRateLimit.windowMs,
    limit: config.loginRateLimit.max,
    skipSuccessfulRequests: true,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { error: 'Too many sign-in attempts. Try again later.' },
  });

  router.post(
    '/login',
    loginLimiter,
    asyncHandler(async (req, res) => {
      const parsed = loginSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Enter a valid email and password' });
        return;
      }
      const { email, password } = parsed.data;

      const user = await findUserByEmail(pool, email);
      if (!user) {
        await verifyAgainstDummy(password);
        res.status(401).json({ error: INVALID_CREDENTIALS });
        return;
      }
      if (!(await verifyPassword(user.passwordHash, password))) {
        res.status(401).json({ error: INVALID_CREDENTIALS });
        return;
      }

      if (needsRehash(user.passwordHash)) {
        await setUserPassword(pool, user.id, await hashPassword(password), {
          revokeSessions: false,
        });
      }

      // Always issue a fresh token (prevents session fixation) and drop the
      // session the browser was holding, if any.
      const previous = readSessionToken(req, session);
      if (previous) await deleteSessionByTokenHash(pool, hashSessionToken(previous));

      const token = generateSessionToken();
      await createSession(pool, user.id, hashSessionToken(token), session.ttlMs);
      await recordLogin(pool, user.id);

      req.log.info({ userId: user.id }, 'User signed in');
      res.cookie(session.cookieName, token, sessionCookieOptions(session));
      res.json({ user: { id: user.id, email: user.email } });
    }),
  );

  router.post(
    '/logout',
    asyncHandler(async (req, res) => {
      const token = readSessionToken(req, session);
      if (token) await deleteSessionByTokenHash(pool, hashSessionToken(token));
      clearSessionCookie(res, session);
      res.status(204).end();
    }),
  );

  router.get('/me', requireAuth, (req, res) => {
    res.json({ user: req.user, isAdmin: config.adminEmails.includes(req.user!.email.toLowerCase()) });
  });

  return router;
}
