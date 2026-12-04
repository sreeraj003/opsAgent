import type { PoolClient } from 'pg';
import type { Pool } from '../db/pool.js';
import type { SqlDialect } from './sqlGuard.js';

export type SecretNames = { headers: string[]; query: string[] };

export type StoredColumn = { name: string; type: string; comment: string; hidden: boolean };
export type StoredForeignKey = { columns: string[]; refTable: string; refColumns: string[] };
export type StoredTable = {
  name: string;
  description: string;
  enabled: boolean;
  columns: StoredColumn[];
  foreignKeys: StoredForeignKey[];
};

/** What the API returns: never includes any secret value. */
export type DataSourceSummary = {
  id: string;
  name: string;
  description: string;
  endpointUrl: string;
  sqlParam: string;
  sqlDialect: SqlDialect;
  maxRows: number;
  authHeaderName: string | null;
  secretNames: SecretNames;
  timeoutMs: number | null;
  cacheTtlSeconds: number;
  maxRequestsPerMinute: number;
  tableCount: number;
  enabledTableCount: number;
  lastTest: { at: Date; ok: boolean; message: string } | null;
  createdAt: Date;
  updatedAt: Date;
};

export type DataSourceDetail = DataSourceSummary & { tables: StoredTable[] };

/** Server-side record, including the encrypted values. */
export type DataSourceRecord = DataSourceDetail & {
  userId: string;
  authHeaderValue: Buffer | null;
  secrets: Buffer | null;
};

type Row = {
  id: string;
  user_id: string;
  name: string;
  description: string;
  endpoint_url: string;
  sql_param: string;
  sql_dialect: SqlDialect;
  max_rows: number;
  auth_header_name: string | null;
  auth_header_value?: Buffer | null;
  secret_names: unknown;
  secrets?: Buffer | null;
  timeout_ms: number | null;
  cache_ttl_seconds: number;
  max_requests_per_minute: number;
  last_tested_at: Date | null;
  last_test_ok: boolean | null;
  last_test_message: string | null;
  created_at: Date;
  updated_at: Date;
  table_count: number;
  enabled_table_count: number;
};

const SELECT_SOURCE = `
  SELECT s.id, s.user_id, s.name, s.description, s.endpoint_url, s.sql_param, s.sql_dialect,
         s.max_rows, s.auth_header_name, s.secret_names, s.timeout_ms, s.cache_ttl_seconds,
         s.max_requests_per_minute, s.last_tested_at, s.last_test_ok, s.last_test_message,
         s.created_at, s.updated_at,
         (SELECT count(*)::int FROM data_source_tables t WHERE t.data_source_id = s.id) AS table_count,
         (SELECT count(*)::int FROM data_source_tables t
           WHERE t.data_source_id = s.id AND t.enabled) AS enabled_table_count`;

function toNames(value: unknown): SecretNames {
  const v = (value ?? {}) as { headers?: unknown; query?: unknown };
  const list = (x: unknown) => (Array.isArray(x) ? x.filter((n): n is string => typeof n === 'string') : []);
  return { headers: list(v.headers), query: list(v.query) };
}

function toSummary(row: Row): DataSourceSummary {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    endpointUrl: row.endpoint_url,
    sqlParam: row.sql_param,
    sqlDialect: row.sql_dialect,
    maxRows: row.max_rows,
    authHeaderName: row.auth_header_name,
    secretNames: toNames(row.secret_names),
    timeoutMs: row.timeout_ms,
    cacheTtlSeconds: row.cache_ttl_seconds,
    maxRequestsPerMinute: row.max_requests_per_minute,
    tableCount: row.table_count,
    enabledTableCount: row.enabled_table_count,
    lastTest:
      row.last_tested_at && row.last_test_ok !== null
        ? { at: row.last_tested_at, ok: row.last_test_ok, message: row.last_test_message ?? '' }
        : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Everything a create or update writes. Secrets arrive already encrypted. */
export type StoredFields = {
  name: string;
  description: string;
  endpointUrl: string;
  sqlParam: string;
  sqlDialect: SqlDialect;
  maxRows: number;
  authHeader: { name: string; value: Buffer } | null;
  secretNames: SecretNames;
  secrets: Buffer | null;
  timeoutMs: number | null;
  cacheTtlSeconds: number;
  maxRequestsPerMinute: number;
  tables: StoredTable[];
};

/** A unique-name clash; the route turns it into 409. */
export class DuplicateNameError extends Error {
  constructor() {
    super('A data source with this name already exists');
    this.name = 'DuplicateNameError';
  }
}

function isUniqueViolation(err: unknown): boolean {
  return (err as { code?: string } | undefined)?.code === '23505';
}

function sourceValues(fields: StoredFields): unknown[] {
  return [
    fields.name,
    fields.description,
    fields.endpointUrl,
    fields.sqlParam,
    fields.sqlDialect,
    fields.maxRows,
    fields.authHeader?.name ?? null,
    fields.authHeader?.value ?? null,
    JSON.stringify(fields.secretNames),
    fields.secrets,
    fields.timeoutMs,
    fields.cacheTtlSeconds,
    fields.maxRequestsPerMinute,
  ];
}

async function replaceTables(client: PoolClient, sourceId: string, tables: StoredTable[]): Promise<void> {
  await client.query('DELETE FROM data_source_tables WHERE data_source_id = $1', [sourceId]);
  if (tables.length === 0) return;
  // One INSERT from JSON keeps this to a single round trip for any number of tables.
  await client.query(
    `INSERT INTO data_source_tables (data_source_id, position, name, description, enabled, columns, foreign_keys)
     SELECT $1, t.ord - 1, t.value->>'name', t.value->>'description', (t.value->>'enabled')::boolean,
            t.value->'columns', t.value->'foreignKeys'
       FROM jsonb_array_elements($2::jsonb) WITH ORDINALITY AS t(value, ord)`,
    [sourceId, JSON.stringify(tables)],
  );
}

async function withTransaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    if (isUniqueViolation(err)) throw new DuplicateNameError();
    throw err;
  } finally {
    client.release();
  }
}

export async function listDataSources(pool: Pool, userId: string): Promise<DataSourceSummary[]> {
  const { rows } = await pool.query<Row>(
    `${SELECT_SOURCE} FROM data_sources s WHERE s.user_id = $1 ORDER BY lower(s.name)`,
    [userId],
  );
  return rows.map(toSummary);
}

export async function getTables(pool: Pool | PoolClient, sourceId: string): Promise<StoredTable[]> {
  const { rows } = await pool.query<{
    name: string;
    description: string;
    enabled: boolean;
    columns: StoredColumn[];
    foreign_keys: StoredForeignKey[];
  }>(
    `SELECT name, description, enabled, columns, foreign_keys
       FROM data_source_tables WHERE data_source_id = $1 ORDER BY position`,
    [sourceId],
  );
  return rows.map((r) => ({
    name: r.name,
    description: r.description,
    enabled: r.enabled,
    columns: r.columns,
    foreignKeys: r.foreign_keys,
  }));
}

export async function getDataSource(
  pool: Pool,
  userId: string,
  id: string,
): Promise<DataSourceRecord | null> {
  const { rows } = await pool.query<Row>(
    `${SELECT_SOURCE}, s.auth_header_value, s.secrets
       FROM data_sources s WHERE s.id = $1 AND s.user_id = $2`,
    [id, userId],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    ...toSummary(row),
    tables: await getTables(pool, row.id),
    userId: row.user_id,
    authHeaderValue: row.auth_header_value ?? null,
    secrets: row.secrets ?? null,
  };
}

/**
 * Inserts a data source and its tables unless the user already has
 * `maxPerUser` sources. Runs under a per-user advisory lock so parallel
 * requests cannot both pass the limit. Returns null at the limit.
 */
export async function createDataSource(
  pool: Pool,
  userId: string,
  id: string,
  fields: StoredFields,
  maxPerUser: number,
): Promise<DataSourceSummary | null> {
  return withTransaction(pool, async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('data_sources:' || $1))", [userId]);
    const count = await client.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM data_sources WHERE user_id = $1',
      [userId],
    );
    if ((count.rows[0]?.n ?? 0) >= maxPerUser) return null;
    await client.query(
      `INSERT INTO data_sources
         (name, description, endpoint_url, sql_param, sql_dialect, max_rows, auth_header_name,
          auth_header_value, secret_names, secrets, timeout_ms, cache_ttl_seconds,
          max_requests_per_minute, id, user_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
      [...sourceValues(fields), id, userId],
    );
    await replaceTables(client, id, fields.tables);
    const { rows } = await client.query<Row>(`${SELECT_SOURCE} FROM data_sources s WHERE s.id = $1`, [id]);
    return toSummary(rows[0]!);
  });
}

/**
 * Replaces the user's data source and its tables. Returns null when no such
 * source belongs to the user. Clears the last test result.
 */
export async function updateDataSource(
  pool: Pool,
  userId: string,
  id: string,
  fields: StoredFields,
): Promise<DataSourceSummary | null> {
  return withTransaction(pool, async (client) => {
    const updated = await client.query(
      `UPDATE data_sources
          SET name = $1, description = $2, endpoint_url = $3, sql_param = $4, sql_dialect = $5,
              max_rows = $6, auth_header_name = $7, auth_header_value = $8, secret_names = $9,
              secrets = $10, timeout_ms = $11, cache_ttl_seconds = $12,
              max_requests_per_minute = $13,
              last_tested_at = NULL, last_test_ok = NULL, last_test_message = NULL,
              updated_at = now()
        WHERE id = $14 AND user_id = $15`,
      [...sourceValues(fields), id, userId],
    );
    if (updated.rowCount === 0) return null;
    await replaceTables(client, id, fields.tables);
    const { rows } = await client.query<Row>(`${SELECT_SOURCE} FROM data_sources s WHERE s.id = $1`, [id]);
    return toSummary(rows[0]!);
  });
}

export async function recordTestResult(
  pool: Pool,
  userId: string,
  id: string,
  ok: boolean,
  message: string,
): Promise<void> {
  await pool.query(
    `UPDATE data_sources
        SET last_tested_at = now(), last_test_ok = $3, last_test_message = $4
      WHERE id = $1 AND user_id = $2`,
    [id, userId, ok, message.slice(0, 300)],
  );
}

export async function deleteDataSource(pool: Pool, userId: string, id: string): Promise<boolean> {
  const { rowCount } = await pool.query('DELETE FROM data_sources WHERE id = $1 AND user_id = $2', [
    id,
    userId,
  ]);
  return (rowCount ?? 0) > 0;
}
