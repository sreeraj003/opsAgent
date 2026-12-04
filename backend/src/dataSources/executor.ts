import { createHash } from 'node:crypto';
import type { DataSourceConfig } from '../config.js';
import { SourceRateLimiter, TtlCache } from './cache.js';
import { extractRows } from './context.js';
import { DataFetchError, RETRYABLE_KINDS, fetchDataSource } from './fetcher.js';

/** Everything needed to call one source's SQL endpoint. Secrets already decrypted. */
export type Connection = {
  /** Source id, or a fixed key for unsaved connection tests. */
  key: string;
  /** Changes whenever the source is edited, so stale results are never served. */
  version: string;
  endpointUrl: string;
  sqlParam: string;
  headers: Record<string, string>;
  query: Record<string, string>;
  timeoutMs: number;
  cacheTtlSeconds: number;
  maxRequestsPerMinute: number;
  maxRows: number;
};

export type QueryResult = {
  columns: string[];
  rows: Record<string, unknown>[];
  /** Rows the endpoint returned, before the maxRows cut. */
  totalRows: number;
  truncated: boolean;
  bytes: number;
  status: number;
};

export type ExecStats = { cache: 'hit' | 'miss' | 'off'; attempts: number; durationMs: number };

const BASE_BACKOFF_MS = 300;
const MAX_BACKOFF_MS = 5_000;

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Turns an endpoint response into rows. Accepts an array of objects, an
 * envelope (data / rows / results / items / records), or column-oriented
 * `{ columns: [...], rows: [[...]] }`. A plain object becomes one row.
 */
export function normalizeRows(data: unknown): { columns: string[]; rows: Record<string, unknown>[] } {
  let rows = extractRows(data);
  if (!rows) {
    if (data && typeof data === 'object') rows = [data];
    else throw new DataFetchError('not_json', 'The response has no rows. Return a JSON array or { "rows": [...] }');
  }
  const envelope = data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : {};
  const declared = (envelope.columns ?? envelope.fields ?? envelope.headers) as unknown;
  const columnNames = Array.isArray(declared)
    ? declared.map((c) =>
        typeof c === 'string' ? c : c && typeof c === 'object' ? String((c as { name?: unknown }).name ?? '') : '',
      )
    : undefined;
  const objects = rows.map((row) => {
    if (Array.isArray(row)) {
      const out: Record<string, unknown> = {};
      row.forEach((value, i) => {
        out[columnNames?.[i] || `column_${i + 1}`] = value;
      });
      return out;
    }
    if (row && typeof row === 'object') return row as Record<string, unknown>;
    return { value: row };
  });
  const columns = new Set<string>(columnNames?.filter(Boolean) ?? []);
  for (const row of objects.slice(0, 50)) for (const key of Object.keys(row)) columns.add(key);
  return { columns: [...columns].slice(0, 200), rows: objects };
}

/**
 * Runs SQL through a source's GET endpoint with production safeguards:
 * per-source outbound rate limit, retries with backoff and jitter for
 * idempotent failures (honouring Retry-After), one deadline for all
 * attempts, a result cache with request coalescing, and a row cap.
 */
export class QueryExecutor {
  private readonly cache: TtlCache<QueryResult>;
  private readonly limiter = new SourceRateLimiter();

  constructor(private readonly config: DataSourceConfig) {
    this.cache = new TtlCache<QueryResult>(500, config.cacheMaxBytes);
  }

  /** Drops cached results for a source (after edit or delete). */
  invalidate(sourceId: string): void {
    this.cache.deletePrefix(`${sourceId}:`);
  }

  async run(
    connection: Connection,
    sql: string,
    options: { signal?: AbortSignal; useCache?: boolean } = {},
  ): Promise<{ result: QueryResult; stats: ExecStats }> {
    const started = Date.now();
    let attempts = 0;
    const load = async () => {
      const outcome = await this.fetchWithRetries(connection, sql, options.signal, () => attempts++);
      return { value: outcome, ttlMs: connection.cacheTtlSeconds * 1000, size: outcome.bytes };
    };
    if (options.useCache === false || connection.cacheTtlSeconds === 0) {
      const { value } = await load();
      return { result: value, stats: { cache: 'off', attempts, durationMs: Date.now() - started } };
    }
    const key = `${connection.key}:${connection.version}:${createHash('sha256').update(sql).digest('hex')}`;
    const { value, hit } = await this.cache.getOrLoad(key, load);
    return { result: value, stats: { cache: hit ? 'hit' : 'miss', attempts, durationMs: Date.now() - started } };
  }

  private buildUrl(connection: Connection, sql: string): string {
    const url = new URL(connection.endpointUrl);
    for (const [name, value] of Object.entries(connection.query)) url.searchParams.set(name, value);
    url.searchParams.set(connection.sqlParam, sql);
    return url.toString();
  }

  private async fetchWithRetries(
    connection: Connection,
    sql: string,
    signal: AbortSignal | undefined,
    onAttempt: () => void,
  ): Promise<QueryResult> {
    const timeoutMs = Math.min(connection.timeoutMs, 30_000);
    const deadline = AbortSignal.timeout(timeoutMs);
    const combined = signal ? AbortSignal.any([deadline, signal]) : deadline;
    const endsAt = Date.now() + timeoutMs;
    const url = this.buildUrl(connection, sql);

    for (let attempt = 0; ; attempt++) {
      if (!this.limiter.take(connection.key, connection.maxRequestsPerMinute)) {
        throw new DataFetchError(
          'source_rate_limited',
          `This data source is limited to ${connection.maxRequestsPerMinute} requests per minute. Wait a moment, or raise the limit in Settings`,
        );
      }
      onAttempt();
      try {
        const response = await fetchDataSource(url, {
          allowPrivateHosts: this.config.allowPrivateHosts,
          timeoutMs: Math.max(1, endsAt - Date.now()),
          maxResponseBytes: this.config.maxResponseBytes,
          headers: connection.headers,
          signal: combined,
        });
        const { columns, rows } = normalizeRows(response.data);
        return {
          columns,
          rows: rows.slice(0, connection.maxRows),
          totalRows: rows.length,
          truncated: rows.length > connection.maxRows,
          bytes: response.bytes,
          status: response.status,
        };
      } catch (err) {
        if (!(err instanceof DataFetchError)) throw err;
        if (deadline.aborted && err.kind !== 'timeout') {
          throw new DataFetchError('timeout', 'The endpoint did not answer in time');
        }
        const retryable = RETRYABLE_KINDS.has(err.kind) && attempt < this.config.maxRetries;
        if (!retryable) throw err;
        const backoff = Math.round(Math.random() * Math.min(BASE_BACKOFF_MS * 2 ** attempt, MAX_BACKOFF_MS));
        const wait = Math.min(err.retryAfterMs ?? backoff, MAX_BACKOFF_MS);
        if (Date.now() + wait >= endsAt) throw err;
        try {
          await sleep(wait, combined);
        } catch {
          if (deadline.aborted) throw new DataFetchError('timeout', 'The endpoint did not answer in time');
          throw new DataFetchError('aborted', 'The request was cancelled');
        }
      }
    }
  }
}
