import cookieParser from 'cookie-parser';
import cors from 'cors';
import express, { type Express } from 'express';
import { rateLimit } from 'express-rate-limit';
import helmet from 'helmet';
import type { Logger } from 'pino';
import { pinoHttp } from 'pino-http';
import type { AiClient } from './ai/client.js';
import { createAiClient } from './ai/providers.js';
import { loadSession } from './auth/session.js';
import type { Config } from './config.js';
import type { Pool } from './db/pool.js';
import { errorHandler, notFound } from './middleware/errors.js';
import { requireTrustedOrigin } from './middleware/originCheck.js';
import { createDataQuestionHandler } from './dataSources/ask.js';
import { QueryExecutor } from './dataSources/executor.js';
import { Metrics, observeAiClient } from './observability/metrics.js';
import { adminRouter } from './routes/admin.js';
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

  // Saving a data source carries its imported schema, so those routes get a
  // larger (still bounded) body limit than the rest of the API.
  const jsonDefault = express.json({ limit: config.bodyLimit });
  const jsonDataSources = express.json({ limit: config.dataSources.bodyLimit });
  app.use((req, res, next) =>
    (req.path.startsWith('/api/data-sources') ? jsonDataSources : jsonDefault)(req, res, next),
  );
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
  // One executor per app: it owns the result cache and per-source rate limits.
  const executor = new QueryExecutor(config.dataSources);
  // Every AI call is logged and counted (never its content).
  const metrics = new Metrics(logger);
  const observedAi = aiClient ? observeAiClient(aiClient, logger, metrics) : undefined;
  api.use(
    '/ai',
    aiRouter(observedAi, config, createDataQuestionHandler(pool, config.dataSources, executor, config.ai, logger), {
      metrics,
      pool,
    }),
  );
  api.use('/admin', adminRouter(config, metrics));
  api.use('/data-sources', dataSourcesRouter(pool, config, executor));
  app.use('/api', api);

  app.use(notFound);
  app.use(errorHandler);

  return app;
}
