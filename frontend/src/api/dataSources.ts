import { ApiError, requestJson } from './client'

export type SqlDialect = 'postgresql' | 'mysql' | 'mariadb' | 'sqlite' | 'transactsql'

export const DIALECT_LABELS: Record<SqlDialect, string> = {
  postgresql: 'PostgreSQL',
  mysql: 'MySQL',
  mariadb: 'MariaDB',
  sqlite: 'SQLite',
  transactsql: 'SQL Server',
}

export type Column = { name: string; type: string; comment: string; hidden: boolean }
export type ForeignKey = { columns: string[]; refTable: string; refColumns: string[] }
export type Table = {
  name: string
  description: string
  enabled: boolean
  columns: Column[]
  foreignKeys: ForeignKey[]
}

export type DataSource = {
  id: string
  name: string
  description: string
  endpointUrl: string
  sqlParam: string
  sqlDialect: SqlDialect
  maxRows: number
  /** Only names are ever sent to the browser, never secret values. */
  authHeaderName: string | null
  secretNames: { headers: string[]; query: string[] }
  timeoutMs: number | null
  cacheTtlSeconds: number
  maxRequestsPerMinute: number
  tableCount: number
  enabledTableCount: number
  lastTest: { at: string; ok: boolean; message: string } | null
  createdAt: string
  updatedAt: string
}

export type DataSourceDetail = DataSource & { tables: Table[] }

export type DataSourceList = {
  dataSources: DataSource[]
  secretsEnabled: boolean
  privateHostsAllowed: boolean
  dialects: SqlDialect[]
  defaults: { timeoutMs: number; maxRows: number; cacheTtlSeconds: number; maxRequestsPerMinute: number }
  limits: {
    maxSources: number
    nameChars: number
    descriptionChars: number
    urlChars: number
    headerValueChars: number
    maxExtraHeaders: number
    maxSecretQuery: number
    maxTables: number
    schemaImportBytes: number
  }
}

/** A secret name with an optional new value; no value keeps the saved one. */
export type SecretInput = { name: string; value?: string }

export type ConnectionInput = {
  endpointUrl: string
  sqlParam: string
  sqlDialect: SqlDialect
  maxRows: number
  /** Omit to keep the saved header, null to remove it. */
  authHeader?: { name: string; value: string } | null
  extraHeaders?: SecretInput[]
  secretQuery?: SecretInput[]
  timeoutMs: number | null
  cacheTtlSeconds: number
  maxRequestsPerMinute: number
}

export type DataSourceInput = ConnectionInput & {
  name: string
  description: string
  tables: Table[]
}

export type ConnectionTest = {
  ok: true
  sql: string
  status: number
  latencyMs: number
  attempts: number
  bytes: number
  rowCount: number
  columns: string[]
  rows: Record<string, unknown>[]
  message: string
}

const SLOW_TIMEOUT_MS = 45_000

/** Prefers the backend's explanation (e.g. which field is invalid). */
export function describeError(err: unknown, fallback: string): string {
  if (err instanceof ApiError) {
    if (err.serverMessage) return err.serverMessage
    if (err.status === 401) return 'Your session has ended. Reload the page and sign in again.'
    if (err.status === 413) return 'That is too large to send. Import a smaller schema export.'
    if (err.status === 429) return 'Too many requests. Wait a moment and try again.'
    return err.status ? fallback : err.message
  }
  return fallback
}

const path = (id: string) => `/api/data-sources/${encodeURIComponent(id)}`

export function listDataSources(signal?: AbortSignal): Promise<DataSourceList> {
  return requestJson<DataSourceList>('/api/data-sources', { signal })
}

export async function getDataSource(id: string, signal?: AbortSignal): Promise<DataSourceDetail> {
  const { dataSource } = await requestJson<{ dataSource: DataSourceDetail }>(path(id), { signal })
  return dataSource
}

export async function createDataSource(input: DataSourceInput): Promise<DataSource> {
  const { dataSource } = await requestJson<{ dataSource: DataSource }>('/api/data-sources', {
    method: 'POST',
    body: input,
    timeoutMs: SLOW_TIMEOUT_MS,
  })
  return dataSource
}

export async function updateDataSource(id: string, input: DataSourceInput): Promise<DataSource> {
  const { dataSource } = await requestJson<{ dataSource: DataSource }>(path(id), {
    method: 'PUT',
    body: input,
    timeoutMs: SLOW_TIMEOUT_MS,
  })
  return dataSource
}

export function deleteDataSource(id: string): Promise<void> {
  return requestJson<void>(path(id), { method: 'DELETE' })
}

export function testSavedDataSource(id: string): Promise<ConnectionTest> {
  return requestJson<ConnectionTest>(`${path(id)}/test`, { method: 'POST', timeoutMs: SLOW_TIMEOUT_MS })
}

export function testConnection(
  input: ConnectionInput & { id?: string; probeTable?: Table },
): Promise<ConnectionTest> {
  return requestJson<ConnectionTest>('/api/data-sources/test', {
    method: 'POST',
    body: input,
    timeoutMs: SLOW_TIMEOUT_MS,
  })
}

export async function parseSchema(text: string, fileName: string): Promise<Table[]> {
  const { tables } = await requestJson<{ tables: Omit<Table, 'enabled'>[] }>(
    '/api/data-sources/parse-schema',
    { method: 'POST', body: { text, fileName }, timeoutMs: SLOW_TIMEOUT_MS },
  )
  return tables.map((t) => ({
    ...t,
    enabled: true,
    columns: t.columns.map((c) => ({ ...c, hidden: false })),
  }))
}

/** A question the source answered, with the approved SQL. Verified ones are reused as they are. */
export type SavedQuestion = {
  id: string
  question: string
  sql: string
  explanation: string
  verified: boolean
  useCount: number
  createdAt: string
  lastUsedAt: string
}

export async function listSavedQuestions(id: string, signal?: AbortSignal): Promise<SavedQuestion[]> {
  const { examples } = await requestJson<{ examples: SavedQuestion[] }>(`${path(id)}/examples`, { signal })
  return examples
}

export async function setQuestionVerified(id: string, questionId: string, verified: boolean): Promise<SavedQuestion> {
  const { example } = await requestJson<{ example: SavedQuestion }>(
    `${path(id)}/examples/${encodeURIComponent(questionId)}`,
    { method: 'PATCH', body: { verified } },
  )
  return example
}

export function deleteSavedQuestion(id: string, questionId: string): Promise<void> {
  return requestJson<void>(`${path(id)}/examples/${encodeURIComponent(questionId)}`, { method: 'DELETE' })
}
