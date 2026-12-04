import type {
  DataSourceDetail,
  DataSourceInput,
  DataSourceList,
  SecretInput,
  SqlDialect,
  Table,
} from '../api/dataSources'

/** A secret row in the form. `stored` rows have a saved value that is never shown. */
export type SecretRow = { key: number; name: string; value: string; stored: boolean; storedName: string }

/** Everything the add/edit wizard holds while the user works. */
export type Draft = {
  name: string
  description: string
  endpointUrl: string
  sqlParam: string
  sqlDialect: SqlDialect
  maxRows: string
  timeoutSeconds: string
  cacheTtlSeconds: string
  maxRequestsPerMinute: string
  authName: string
  authValue: string
  authStored: boolean
  storedAuthName: string
  removeAuth: boolean
  extraHeaders: SecretRow[]
  secretQuery: SecretRow[]
  tables: Table[]
}

let nextKey = 1
export const newSecretRow = (name = '', stored = false): SecretRow => ({
  key: nextKey++,
  name,
  value: '',
  stored,
  storedName: stored ? name : '',
})

export function emptyDraft(list: DataSourceList): Draft {
  return {
    name: '',
    description: '',
    endpointUrl: '',
    sqlParam: 'sql',
    sqlDialect: 'postgresql',
    maxRows: String(list.defaults.maxRows),
    timeoutSeconds: '',
    cacheTtlSeconds: String(list.defaults.cacheTtlSeconds),
    maxRequestsPerMinute: String(list.defaults.maxRequestsPerMinute),
    authName: 'Authorization',
    authValue: '',
    authStored: false,
    storedAuthName: '',
    removeAuth: false,
    extraHeaders: [],
    secretQuery: [],
    tables: [],
  }
}

export function draftFrom(detail: DataSourceDetail): Draft {
  return {
    name: detail.name,
    description: detail.description,
    endpointUrl: detail.endpointUrl,
    sqlParam: detail.sqlParam,
    sqlDialect: detail.sqlDialect,
    maxRows: String(detail.maxRows),
    timeoutSeconds: detail.timeoutMs ? String(detail.timeoutMs / 1000) : '',
    cacheTtlSeconds: String(detail.cacheTtlSeconds),
    maxRequestsPerMinute: String(detail.maxRequestsPerMinute),
    authName: detail.authHeaderName ?? 'Authorization',
    authValue: '',
    authStored: detail.authHeaderName !== null,
    storedAuthName: detail.authHeaderName ?? '',
    removeAuth: false,
    extraHeaders: detail.secretNames.headers.map((n) => newSecretRow(n, true)),
    secretQuery: detail.secretNames.query.map((n) => newSecretRow(n, true)),
    tables: detail.tables,
  }
}

function intIn(value: string, min: number, max: number, label: string): number {
  const n = Number(value)
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`${label} must be a whole number from ${min} to ${max}.`)
  }
  return n
}

function secretList(rows: SecretRow[], label: string): SecretInput[] {
  const out: SecretInput[] = []
  for (const row of rows) {
    const name = row.name.trim()
    const value = row.value.trim()
    if (!name && !value) continue
    if (!name) throw new Error(`Enter a name for each ${label}.`)
    if (value) out.push({ name, value })
    else if (row.stored && name === row.storedName) out.push({ name })
    else throw new Error(`Enter a value for the ${label} ${name}.`)
  }
  return out
}

/** Builds the connection part of the request; throws Error with a user-facing message. */
export function connectionPayload(draft: Draft) {
  const endpointUrl = draft.endpointUrl.trim()
  if (!endpointUrl) throw new Error('Enter the GET endpoint URL.')
  const sqlParam = draft.sqlParam.trim()
  if (!sqlParam) throw new Error('Enter the name of the query parameter that carries the SQL.')

  let authHeader: DataSourceInput['authHeader']
  const authName = draft.authName.trim()
  const authValue = draft.authValue.trim()
  if (draft.authStored && draft.removeAuth) authHeader = null
  else if (authValue) {
    if (!authName) throw new Error('Enter the auth header name.')
    authHeader = { name: authName, value: authValue }
  } else if (draft.authStored) {
    if (authName !== draft.storedAuthName) throw new Error('Enter the auth header value again to rename it.')
    authHeader = undefined
  } else authHeader = null

  return {
    endpointUrl,
    sqlParam,
    sqlDialect: draft.sqlDialect,
    maxRows: intIn(draft.maxRows, 1, 5000, 'Max rows per question'),
    timeoutMs: draft.timeoutSeconds.trim() ? intIn(draft.timeoutSeconds, 1, 30, 'Timeout') * 1000 : null,
    cacheTtlSeconds: intIn(draft.cacheTtlSeconds, 0, 3600, 'Cache time'),
    maxRequestsPerMinute: intIn(draft.maxRequestsPerMinute, 1, 600, 'Requests per minute'),
    ...(authHeader === undefined ? {} : { authHeader }),
    extraHeaders: secretList(draft.extraHeaders, 'header'),
    secretQuery: secretList(draft.secretQuery, 'secret parameter'),
  }
}

export function sourcePayload(draft: Draft): DataSourceInput {
  const name = draft.name.trim()
  if (!name) throw new Error('Enter a name for the data source.')
  return { name, description: draft.description.trim(), ...connectionPayload(draft), tables: draft.tables }
}

/**
 * Adds imported tables. A table that already exists is replaced by the new
 * definition, keeping its on/off switch and the columns the user hid.
 */
export function mergeTables(current: Table[], imported: Table[]): { tables: Table[]; added: number; updated: number } {
  const byName = new Map(current.map((t) => [t.name.toLowerCase(), t]))
  let added = 0
  let updated = 0
  for (const table of imported) {
    const existing = byName.get(table.name.toLowerCase())
    if (existing) {
      updated++
      const hidden = new Set(existing.columns.filter((c) => c.hidden).map((c) => c.name.toLowerCase()))
      byName.set(table.name.toLowerCase(), {
        ...table,
        enabled: existing.enabled,
        description: table.description || existing.description,
        columns: table.columns.map((c) => ({ ...c, hidden: hidden.has(c.name.toLowerCase()) })),
      })
    } else {
      added++
      byName.set(table.name.toLowerCase(), table)
    }
  }
  return { tables: [...byName.values()], added, updated }
}
