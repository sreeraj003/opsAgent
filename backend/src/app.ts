import cookieParser from 'cookie-parser';
import cors from 'cors';
import express, { type Express } from 'express';
import { rateLimit } from 'express-rate-limit';
import helmet from 'helmet';
import type { Logger } from 'pino';
import { pinoHttp } from 'pino-http';
import type { AiClient } from './ai/client.js';
import { createAiClient } from './ai/nvidia.js';
import { loadSession } from './auth/session.js';
import type { Config } from './config.js';
import type { Pool } from './db/pool.js';
import { errorHandler, notFound } from './middleware/errors.js';
import { requireTrustedOrigin } from './middleware/originCheck.js';
import { createDataSourceLoader } from './dataSources/service.js';
import { aiRouter } from './routes/ai.js';
import { authRouter } from './routes/auth.js';
import { dataSourcesRouter } from './routes/dataSources.js';
import { healthRouter } from './routes/health.js';

export function createApp(
  config: Config,
  logger: Logger,
  pool: Pool,
  // Injectable so tests can use a fake; undefined when no API key is set.
  aiClient: AiClient | undefined = createAiClient(config.ai),
): Express {
  const app = express();

  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);

  app.use(pinoHttp({ logger }));

  // JSON API only: lock the CSP down completely.
  app.use(
    helmet({
      contentSecurityPolicy: {
        useDefaults: false,
        directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] },
      },
      referrerPolicy: { policy: 'no-referrer' },
    }),
  );

  // Only listed origins get CORS headers; requests without Origin (curl,
  // same-origin, server-to-server) are not affected by CORS at all.
  const allowedOrigins = new Set(config.corsOrigins);
  app.use(
    cors({
      origin: (origin, callback) => callback(null, !!origin && allowedOrigins.has(origin)),
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
      // Lets a separately hosted frontend in CORS_ORIGINS send the session
      // cookie. Only exact listed origins ever get this.
      credentials: true,
      maxAge: 600,
    }),
  );

  app.use(express.json({ limit: config.bodyLimit }));
  app.use(cookieParser());

  const api = express.Router();
  api.use(
    rateLimit({
      windowMs: config.rateLimit.windowMs,
      limit: config.rateLimit.max,
      standardHeaders: 'draft-8',
      legacyHeaders: false,
      message: { error: 'Too many requests' },
    }),
  );
  api.use(requireTrustedOrigin(config.corsOrigins));
  api.use('/health', healthRouter);
  api.use(loadSession(pool, config.session));
  api.use('/auth', authRouter(pool, config));
  api.use('/ai', aiRouter(aiClient, config, createDataSourceLoader(pool, config.dataSources)));
  api.use('/data-sources', dataSourcesRouter(pool, config));
  app.use('/api', api);

  app.use(notFound);
  app.use(errorHandler);

  return app;
}
