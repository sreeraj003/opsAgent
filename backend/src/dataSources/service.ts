import type { DataSourceConfig } from '../config.js';
import { decryptSecret, encryptSecret, secretContext } from './crypto.js';
import type { Connection } from './executor.js';
import { DataFetchError } from './fetcher.js';
import type { AllowedTable, SqlDialect } from './sqlGuard.js';
import type { DataSourceRecord, SecretNames, StoredFields, StoredTable } from './store.js';
import { EndpointUrlError, parseEndpointUrl } from './urlGuard.js';
import type { ConnectionInput, DataSourceInput } from './validation.js';

/** A problem with what the user submitted; routes answer 400 with the message. */
export class InputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InputError';
  }
}

type SecretBlob = { headers: Record<string, string>; query: Record<string, string> };

/** Plain-text secrets of a source, resolved for one save or test. */
export type ResolvedSecrets = {
  authHeader: { name: string; value: string } | null;
  extras: SecretBlob;
};

const EMPTY_BLOB: SecretBlob = { headers: {}, query: {} };

function blobContext(userId: string, id: string): string {
  return `${secretContext(userId, id)}:extras`;
}

function requireKey(config: DataSourceConfig): Buffer {
  if (!config.encryptionKey) {
    throw new InputError(
      'Secret headers and parameters are turned off: the server needs DATA_SOURCE_ENCRYPTION_KEY to store them',
    );
  }
  return config.encryptionKey;
}

/** Decrypts a stored source's secrets. Throws DataFetchError('config') if impossible. */
export function decryptSecrets(record: DataSourceRecord, config: DataSourceConfig): ResolvedSecrets {
  const hasAny = record.authHeaderValue !== null || record.secrets !== null;
  if (!hasAny) return { authHeader: null, extras: EMPTY_BLOB };
  if (!config.encryptionKey) {
    throw new DataFetchError(
      'config',
      'This data source has saved secrets, but the server has no DATA_SOURCE_ENCRYPTION_KEY to read them',
    );
  }
  try {
    const authHeader =
      record.authHeaderName && record.authHeaderValue
        ? {
            name: record.authHeaderName,
            value: decryptSecret(config.encryptionKey, record.authHeaderValue, secretContext(record.userId, record.id)),
          }
        : null;
    const extras = record.secrets
      ? (JSON.parse(
          decryptSecret(config.encryptionKey, record.secrets, blobContext(record.userId, record.id)),
        ) as SecretBlob)
      : EMPTY_BLOB;
    return { authHeader, extras };
  } catch {
    throw new DataFetchError('config', 'The saved secrets could not be decrypted. Re-enter them in Settings');
  }
}

/** Validates the endpoint URL and returns it normalized. */
export function normalizeEndpoint(raw: string, config: DataSourceConfig): string {
  try {
    return parseEndpointUrl(raw, { allowPrivateHosts: config.allowPrivateHosts }).toString();
  } catch (err) {
    throw new InputError(err instanceof EndpointUrlError ? err.message : 'Invalid endpoint URL');
  }
}

/**
 * Combines submitted secrets with stored ones: omitted lists keep what is
 * stored, an item without a value keeps that item's stored value. Stored
 * secrets never follow the URL to a new host without being typed again, and
 * are only sent over https (unless private hosts are allowed for dev).
 */
export function resolveSecrets(
  input: Pick<ConnectionInput, 'authHeader' | 'extraHeaders' | 'secretQuery'>,
  endpointUrl: string,
  existing: DataSourceRecord | null,
  config: DataSourceConfig,
): ResolvedSecrets {
  const stored = existing ? decryptSecretsForEdit(existing, config) : { authHeader: null, extras: EMPTY_BLOB };
  let keptStored = false;

  let authHeader: ResolvedSecrets['authHeader'];
  if (input.authHeader === undefined) {
    authHeader = stored.authHeader;
    keptStored ||= authHeader !== null;
  } else {
    authHeader = input.authHeader;
  }

  const pickList = (
    list: { name: string; value?: string | undefined }[] | undefined,
    storedMap: Record<string, string>,
    label: string,
    caseInsensitive: boolean,
  ): Record<string, string> => {
    if (list === undefined) {
      keptStored ||= Object.keys(storedMap).length > 0;
      return storedMap;
    }
    const out: Record<string, string> = {};
    for (const item of list) {
      if (item.value !== undefined) {
        out[item.name] = item.value;
        continue;
      }
      const match = Object.keys(storedMap).find((k) =>
        caseInsensitive ? k.toLowerCase() === item.name.toLowerCase() : k === item.name,
      );
      if (!match) throw new InputError(`Enter a value for the ${label} ${item.name}`);
      out[item.name] = storedMap[match]!;
      keptStored = true;
    }
    return out;
  };
  const extras: SecretBlob = {
    headers: pickList(input.extraHeaders, stored.extras.headers, 'header', true),
    query: pickList(input.secretQuery, stored.extras.query, 'parameter', false),
  };

  const hasSecrets =
    authHeader !== null || Object.keys(extras.headers).length > 0 || Object.keys(extras.query).length > 0;
  if (hasSecrets) requireKey(config);
  if (hasSecrets && !config.allowPrivateHosts && endpointUrl.toLowerCase().startsWith('http:')) {
    throw new InputError('Secrets are only sent to https:// endpoints');
  }
  if (keptStored && existing && new URL(endpointUrl).origin !== new URL(existing.endpointUrl).origin) {
    throw new InputError('Re-enter the saved secret values when you change the endpoint host');
  }
  return { authHeader, extras };
}

/** Like decryptSecrets, but reports problems as input errors for the form. */
function decryptSecretsForEdit(record: DataSourceRecord, config: DataSourceConfig): ResolvedSecrets {
  try {
    return decryptSecrets(record, config);
  } catch (err) {
    if (err instanceof DataFetchError) throw new InputError(err.message);
    throw err;
  }
}

/** Builds what the store writes, encrypting the secrets for this row. */
export function toStoredFields(
  input: DataSourceInput,
  endpointUrl: string,
  secrets: ResolvedSecrets,
  userId: string,
  id: string,
  config: DataSourceConfig,
): StoredFields {
  const hasExtras = Object.keys(secrets.extras.headers).length > 0 || Object.keys(secrets.extras.query).length > 0;
  const key = secrets.authHeader || hasExtras ? requireKey(config) : undefined;
  const secretNames: SecretNames = {
    headers: Object.keys(secrets.extras.headers),
    query: Object.keys(secrets.extras.query),
  };
  return {
    name: input.name,
    description: input.description,
    endpointUrl,
    sqlParam: input.sqlParam,
    sqlDialect: input.sqlDialect as SqlDialect,
    maxRows: input.maxRows,
    authHeader:
      secrets.authHeader && key
        ? {
            name: secrets.authHeader.name,
            value: encryptSecret(key, secrets.authHeader.value, secretContext(userId, id)),
          }
        : null,
    secretNames,
    secrets: hasExtras && key ? encryptSecret(key, JSON.stringify(secrets.extras), blobContext(userId, id)) : null,
    timeoutMs: input.timeoutMs,
    cacheTtlSeconds: input.cacheTtlSeconds,
    maxRequestsPerMinute: input.maxRequestsPerMinute,
    tables: input.tables.map((t) => ({
      name: t.name,
      description: t.description,
      enabled: t.enabled,
      columns: t.columns.map((c) => ({ name: c.name, type: c.type, comment: c.comment, hidden: c.hidden })),
      foreignKeys: t.foreignKeys,
    })),
  };
}

export function buildConnection(
  base: {
    key: string;
    version: string;
    endpointUrl: string;
    sqlParam: string;
    timeoutMs: number | null;
    cacheTtlSeconds: number;
    maxRequestsPerMinute: number;
    maxRows: number;
  },
  secrets: ResolvedSecrets,
  config: DataSourceConfig,
): Connection {
  return {
    key: base.key,
    version: base.version,
    endpointUrl: base.endpointUrl,
    sqlParam: base.sqlParam,
    headers: {
      ...secrets.extras.headers,
      ...(secrets.authHeader ? { [secrets.authHeader.name]: secrets.authHeader.value } : {}),
    },
    query: secrets.extras.query,
    timeoutMs: base.timeoutMs ?? config.timeoutMs,
    cacheTtlSeconds: base.cacheTtlSeconds,
    maxRequestsPerMinute: base.maxRequestsPerMinute,
    maxRows: base.maxRows,
  };
}

export function connectionForRecord(record: DataSourceRecord, config: DataSourceConfig): Connection {
  return buildConnection(
    { ...record, key: record.id, version: String(record.updatedAt.getTime()) },
    decryptSecrets(record, config),
    config,
  );
}

/** The guard's allowlist: enabled tables and their visible columns. */
export function allowedTables(tables: readonly StoredTable[]): AllowedTable[] {
  return tables
    .filter((t) => t.enabled)
    .map((t) => ({
      name: t.name,
      columns: new Set(t.columns.filter((c) => !c.hidden).map((c) => c.name.toLowerCase())),
      hiddenColumns: new Set(t.columns.filter((c) => c.hidden).map((c) => c.name.toLowerCase())),
    }));
}
