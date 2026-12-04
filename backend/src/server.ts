import { createApp } from './app.js';
import { deleteStaleSessions } from './auth/store.js';
import { loadConfig } from './config.js';
import { createPool } from './db/pool.js';
import { createLogger } from './logger.js';

const config = loadConfig();
const logger = createLogger(config.logLevel);
const pool = createPool({ databaseUrl: config.databaseUrl, max: config.dbPoolMax }, logger);
const app = createApp(config, logger, pool);

if (config.dataSources.allowPrivateHosts) {
  logger.warn(
    'DATA_SOURCE_ALLOW_PRIVATE_HOSTS is on: data sources may reach private and loopback addresses. Use only in development.',
  );
}
if (!config.dataSources.encryptionKey) {
  logger.info('DATA_SOURCE_ENCRYPTION_KEY is not set: data sources cannot store auth headers');
}

const server = app.listen(config.port, () => {
  logger.info({ port: config.port, env: config.nodeEnv }, 'Server listening');
});

// Guard against slow-client resource exhaustion.
server.requestTimeout = 30_000;
server.headersTimeout = 35_000;

// Expired sessions are already rejected on lookup; this just keeps the table small.
const SESSION_CLEANUP_INTERVAL_MS = 60 * 60_000;
const cleanupTimer = setInterval(() => {
  deleteStaleSessions(pool, config.session.idleMs)
    .then((count) => {
      if (count > 0) logger.info({ count }, 'Deleted stale sessions');
    })
    .catch((err: unknown) => logger.error({ err }, 'Session cleanup failed'));
}, SESSION_CLEANUP_INTERVAL_MS);
cleanupTimer.unref();

function shutdown(signal: string): void {
  logger.info({ signal }, 'Shutting down');
  clearInterval(cleanupTimer);
  server.close((err) => {
    pool
      .end()
      .catch((poolErr: unknown) => logger.error({ err: poolErr }, 'Error closing database pool'))
      .finally(() => {
        if (err) {
          logger.error({ err }, 'Error during shutdown');
          process.exit(1);
        }
        process.exit(0);
      });
  });
  // Force exit if connections do not drain in time.
  setTimeout(() => process.exit(1), 10_000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
