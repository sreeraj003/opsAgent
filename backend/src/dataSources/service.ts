import type { DataSourceConfig } from '../config.js';
import type { Pool } from '../db/pool.js';
import { dataSourcePrompt, snapshotData, type DataSnapshot } from './context.js';
import { decryptSecret, secretContext } from './crypto.js';
import { DataFetchError, fetchDataSource, type FetchResult } from './fetcher.js';
import { getDataSource, type DataSourceRecord } from './store.js';

/** Data fetched for one chat turn, ready for the prompt. */
export type LoadedData = {
  sourceName: string;
  prompt: string;
  snapshot: DataSnapshot;
  bytes: number;
};

/** Resolves a data source for the chat; null when the user has no such source. */
export type DataSourceLoader = (
  userId: string,
  id: string,
  signal?: AbortSignal,
) => Promise<LoadedData | null>;

/**
 * True when the auth header would be sent over plain http. Allowed only
 * together with DATA_SOURCE_ALLOW_PRIVATE_HOSTS, i.e. for local development.
 */
export function isInsecureAuth(endpointUrl: string, config: DataSourceConfig): boolean {
  return !config.allowPrivateHosts && endpointUrl.toLowerCase().startsWith('http:');
}

function requestHeaders(record: DataSourceRecord, config: DataSourceConfig): Record<string, string> {
  if (!record.authHeaderName || !record.authHeaderValue) return {};
  if (!config.encryptionKey) {
    throw new DataFetchError(
      'config',
      'This data source has an auth header, but the server has no DATA_SOURCE_ENCRYPTION_KEY to read it',
    );
  }
  if (isInsecureAuth(record.endpointUrl, config)) {
    throw new DataFetchError('config', 'Auth headers are only sent to https:// endpoints');
  }
  let value: string;
  try {
    value = decryptSecret(
      config.encryptionKey,
      record.authHeaderValue,
      secretContext(record.userId, record.id),
    );
  } catch {
    throw new DataFetchError(
      'config',
      'The stored auth header could not be decrypted. Re-enter it in Settings',
    );
  }
  return { [record.authHeaderName]: value };
}

/** GETs the endpoint of a stored data source with its auth header. */
export function fetchRecord(
  record: DataSourceRecord,
  config: DataSourceConfig,
  signal?: AbortSignal,
): Promise<FetchResult> {
  return fetchDataSource(record.endpointUrl, {
    allowPrivateHosts: config.allowPrivateHosts,
    timeoutMs: config.timeoutMs,
    maxResponseBytes: config.maxResponseBytes,
    headers: requestHeaders(record, config),
    ...(signal ? { signal } : {}),
  });
}

export function createDataSourceLoader(pool: Pool, config: DataSourceConfig): DataSourceLoader {
  return async (userId, id, signal) => {
    const record = await getDataSource(pool, userId, id);
    if (!record) return null;
    const result = await fetchRecord(record, config, signal);
    const snapshot = snapshotData(result.data, config.maxPromptChars);
    return {
      sourceName: record.name,
      prompt: dataSourcePrompt(record, snapshot),
      snapshot,
      bytes: result.bytes,
    };
  };
}
