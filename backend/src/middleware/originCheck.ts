import type { RequestHandler } from 'express';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * CSRF defence in depth (alongside SameSite=Strict cookies): browsers send an
 * Origin header on state-changing requests, so reject any unsafe request
 * whose Origin is neither this server nor an allowed CORS origin. Requests
 * without Origin come from non-browser clients, which cannot carry a
 * victim's cookies, and are allowed.
 */
export function requireTrustedOrigin(allowedOrigins: readonly string[]): RequestHandler {
  const allowed = new Set(allowedOrigins);
  return (req, res, next) => {
    if (SAFE_METHODS.has(req.method)) {
      next();
      return;
    }
    const origin = req.get('origin');
    if (!origin) {
      next();
      return;
    }
    const ownOrigin = `${req.protocol}://${req.get('host') ?? ''}`;
    if (origin === ownOrigin || allowed.has(origin)) {
      next();
      return;
    }
    res.status(403).json({ error: 'Forbidden' });
  };
}
