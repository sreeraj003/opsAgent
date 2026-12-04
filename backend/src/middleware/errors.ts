import type { ErrorRequestHandler, RequestHandler } from 'express';

export const notFound: RequestHandler = (_req, res) => {
  res.status(404).json({ error: 'Not found' });
};

type HttpError = Error & { status?: number; statusCode?: number; expose?: boolean };

/**
 * Central error handler. Client errors raised by Express middleware (bad JSON,
 * payload too large) keep their status and safe message; everything else is
 * logged and returned as a generic 500 so internals never leak.
 */
export const errorHandler: ErrorRequestHandler = (err: HttpError, req, res, next) => {
  if (res.headersSent) {
    next(err);
    return;
  }
  const status = err.status ?? err.statusCode ?? 500;
  if (status >= 400 && status < 500 && err.expose !== false) {
    res.status(status).json({ error: err.message });
    return;
  }
  req.log.error({ err }, 'Unhandled error');
  res.status(500).json({ error: 'Internal server error' });
};
