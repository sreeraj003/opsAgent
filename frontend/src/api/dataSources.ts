import { ApiError, requestJson } from './client'

export type DataSource = {
  id: string
  name: string
  description: string
  tableSchema: string
  endpointUrl: string
  /** Name of the stored auth header; its value is never sent to the browser. */
  authHeaderName: string | null
  createdAt: string
  updatedAt: string
}

export type DataSourceLimits = {
  maxSources: number
  nameChars: number
  descriptionChars: number
  schemaChars: number
  urlChars: number
  headerValueChars: number
}

export type DataSourceList = {
  dataSources: DataSource[]
  authHeadersEnabled: boolean
  limits: DataSourceLimits
}

export type DataSourceInput = {
  name: string
  description: string
  tableSchema: string
  endpointUrl: string
  /** Omit to keep the stored header, null to remove it. */
  authHeader?: { name: string; value: string } | null
}

export type ConnectionTest = {
  ok: true
  status: number
  bytes: number
  latencyMs: number
  totalRows: number | null
  includedRows: number | null
  truncatedForAi: boolean
  sample: string
}

// The backend's endpoint timeout is at most 10 s.
const TEST_TIMEOUT_MS = 15_000

/** Prefers the backend's explanation (e.g. which field is invalid). */
export function describeError(err: unknown, fallback: string): string {
  if (err instanceof ApiError) {
    if (err.serverMessage) return err.serverMessage
    if (err.status === 401) return 'Your session has ended. Reload the page and sign in again.'
    if (err.status === 429) return 'Too many requests. Wait a moment and try again.'
    return err.status ? fallback : err.message
  }
  return fallback
}

export function listDataSources(signal?: AbortSignal): Promise<DataSourceList> {
  return requestJson<DataSourceList>('/api/data-sources', { signal })
}

export async function createDataSource(input: DataSourceInput): Promise<DataSource> {
  const { dataSource } = await requestJson<{ dataSource: DataSource }>('/api/data-sources', {
    method: 'POST',
    body: input,
  })
  return dataSource
}

export async function updateDataSource(id: string, input: DataSourceInput): Promise<DataSource> {
  const { dataSource } = await requestJson<{ dataSource: DataSource }>(
    `/api/data-sources/${encodeURIComponent(id)}`,
    { method: 'PUT', body: input },
  )
  return dataSource
}

export function deleteDataSource(id: string): Promise<void> {
  return requestJson<void>(`/api/data-sources/${encodeURIComponent(id)}`, { method: 'DELETE' })
}

export function testDataSource(id: string): Promise<ConnectionTest> {
  return requestJson<ConnectionTest>(`/api/data-sources/${encodeURIComponent(id)}/test`, {
    method: 'POST',
    timeoutMs: TEST_TIMEOUT_MS,
  })
}
