import type { Pool } from '../db/pool.js';

/** What the API returns: never includes the auth header value. */
export type DataSourceSummary = {
  id: string;
  name: string;
  description: string;
  tableSchema: string;
  endpointUrl: string;
  authHeaderName: string | null;
  createdAt: Date;
  updatedAt: Date;
};

/** Server-side record, including the encrypted header value. */
export type DataSourceRecord = DataSourceSummary & {
  userId: string;
  authHeaderValue: Buffer | null;
};

type Row = {
  id: string;
  name: string;
  description: string;
  table_schema: string;
  endpoint_url: string;
  auth_header_name: string | null;
  auth_header_value?: Buffer | null;
  user_id?: string;
  created_at: Date;
  updated_at: Date;
};

const PUBLIC_COLUMNS =
  'id, name, description, table_schema, endpoint_url, auth_header_name, created_at, updated_at';

function toSummary(row: Row): DataSourceSummary {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    tableSchema: row.table_schema,
    endpointUrl: row.endpoint_url,
    authHeaderName: row.auth_header_name,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export type StoredFields = {
  name: string;
  description: string;
  tableSchema: string;
  endpointUrl: string;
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

export async function listDataSources(pool: Pool, userId: string): Promise<DataSourceSummary[]> {
  const { rows } = await pool.query<Row>(
    `SELECT ${PUBLIC_COLUMNS} FROM data_sources WHERE user_id = $1 ORDER BY lower(name)`,
    [userId],
  );
  return rows.map(toSummary);
}

export async function getDataSource(
  pool: Pool,
  userId: string,
  id: string,
): Promise<DataSourceRecord | null> {
  const { rows } = await pool.query<Row>(
    `SELECT ${PUBLIC_COLUMNS}, user_id, auth_header_value
       FROM data_sources WHERE id = $1 AND user_id = $2`,
    [id, userId],
  );
  const row = rows[0];
  return row
    ? { ...toSummary(row), userId: row.user_id!, authHeaderValue: row.auth_header_value ?? null }
    : null;
}

/**
 * Inserts a data source unless the user already has `maxPerUser`. The count
 * and insert run under a per-user advisory lock so parallel requests cannot
 * both pass the limit. Returns null when the limit is reached.
 */
export async function createDataSource(
  pool: Pool,
  userId: string,
  id: string,
  fields: StoredFields,
  authHeader: { name: string; value: Buffer } | null,
  maxPerUser: number,
): Promise<DataSourceSummary | null> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtext('data_sources:' || $1))", [userId]);
    const count = await client.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM data_sources WHERE user_id = $1',
      [userId],
    );
    if ((count.rows[0]?.n ?? 0) >= maxPerUser) {
      await client.query('ROLLBACK');
      return null;
    }
    const { rows } = await client.query<Row>(
      `INSERT INTO data_sources
         (id, user_id, name, description, table_schema, endpoint_url, auth_header_name, auth_header_value)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING ${PUBLIC_COLUMNS}`,
      [
        id,
        userId,
        fields.name,
        fields.description,
        fields.tableSchema,
        fields.endpointUrl,
        authHeader?.name ?? null,
        authHeader?.value ?? null,
      ],
    );
    await client.query('COMMIT');
    return toSummary(rows[0]!);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    if (isUniqueViolation(err)) throw new DuplicateNameError();
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Updates the user's data source. `authHeader` undefined keeps the stored
 * header; null clears it. Returns null when no such source belongs to the user.
 */
export async function updateDataSource(
  pool: Pool,
  userId: string,
  id: string,
  fields: StoredFields,
  authHeader: { name: string; value: Buffer } | null | undefined,
): Promise<DataSourceSummary | null> {
  const keepAuth = authHeader === undefined;
  try {
    const { rows } = await pool.query<Row>(
      `UPDATE data_sources
          SET name = $3, description = $4, table_schema = $5, endpoint_url = $6,
              auth_header_name  = CASE WHEN $7 THEN auth_header_name  ELSE $8 END,
              auth_header_value = CASE WHEN $7 THEN auth_header_value ELSE $9 END,
              updated_at = now()
        WHERE id = $1 AND user_id = $2
        RETURNING ${PUBLIC_COLUMNS}`,
      [
        id,
        userId,
        fields.name,
        fields.description,
        fields.tableSchema,
        fields.endpointUrl,
        keepAuth,
        authHeader?.name ?? null,
        authHeader?.value ?? null,
      ],
    );
    const row = rows[0];
    return row ? toSummary(row) : null;
  } catch (err) {
    if (isUniqueViolation(err)) throw new DuplicateNameError();
    throw err;
  }
}

export async function deleteDataSource(pool: Pool, userId: string, id: string): Promise<boolean> {
  const { rowCount } = await pool.query('DELETE FROM data_sources WHERE id = $1 AND user_id = $2', [
    id,
    userId,
  ]);
  return (rowCount ?? 0) > 0;
}
