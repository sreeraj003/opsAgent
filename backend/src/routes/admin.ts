import { Router } from 'express';
import { requireAuth } from '../auth/session.js';
import type { Config } from '../config.js';
import type { Metrics } from '../observability/metrics.js';

/**
 * Operator views. Only signed-in users listed in ADMIN_EMAILS get in; the
 * metrics hold counts and timings, never questions, SQL or rows.
 */
export function adminRouter(config: Config, metrics: Metrics): Router {
  const router = Router();
  router.use(requireAuth);
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (!config.adminEmails.includes(req.user!.email.toLowerCase())) {
      res.status(403).json({ error: 'Only administrators can see this' });
      return;
    }
    next();
  });

  router.get('/metrics', (_req, res) => {
    res.json(metrics.snapshot());
  });

  return router;
}
