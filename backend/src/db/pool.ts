import { Pool } from 'pg';
import type { Logger } from 'pino';

export type { Pool };

/**
 * Creates the shared connection pool. Connections are opened lazily, so
 * creating a pool never blocks startup or fails on its own.
 */
export function createPool(
  options: { databaseUrl: string; max: number },
  logger: Logger,
): Pool {
  const pool = new Pool({
    connectionString: options.databaseUrl,
    max: options.max,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
    // Server-side guard so a slow query cannot hold a request open forever.
    statement_timeout: 10_000,
    application_name: 'opsagent-backend',
  });
  // Errors on idle clients (e.g. the database restarted) must not crash the
  // process; the pool discards the client and reconnects on next use.
  pool.on('error', (err) => logger.error({ err }, 'Idle database client error'));
  return pool;
}
