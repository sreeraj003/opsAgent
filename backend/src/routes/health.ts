import { Router } from 'express';

export const healthRouter = Router();

/** Liveness probe. Deliberately exposes no version or host details. */
healthRouter.get('/', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ status: 'ok', uptimeSeconds: Math.round(process.uptime()) });
});
