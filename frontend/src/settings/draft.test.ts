import { describe, expect, it } from 'vitest'
import type { DataSourceList, Table } from '../api/dataSources'
import { connectionPayload, draftFrom, emptyDraft, mergeTables, sourcePayload } from './draft'

const list = {
  defaults: { timeoutMs: 15000, maxRows: 200, cacheTtlSeconds: 60, maxRequestsPerMinute: 30 },
} as DataSourceList

const table = (name: string, columns: string[], extra: Partial<Table> = {}): Table => ({
  name,
  description: '',
  enabled: true,
  columns: columns.map((c) => ({ name: c, type: 'text', comment: '', hidden: false })),
  foreignKeys: [],
  ...extra,
})

describe('draft helpers', () => {
  it('builds a request and refuses incomplete input with a clear message', () => {
    const draft = { ...emptyDraft(list), name: ' Sales ', endpointUrl: 'https://x.example/q' }
    expect(sourcePayload(draft)).toMatchObject({
      name: 'Sales',
      sqlParam: 'sql',
      maxRows: 200,
      timeoutMs: null,
      authHeader: null,
      extraHeaders: [],
    })
    expect(() => connectionPayload({ ...draft, endpointUrl: '' })).toThrow('Enter the GET endpoint URL.')
    expect(() => connectionPayload({ ...draft, maxRows: '0' })).toThrow('Max rows per question')
    expect(() => sourcePayload({ ...draft, name: ' ' })).toThrow('Enter a name')
  })

  it('keeps saved secrets unless they are replaced or removed', () => {
    const draft = draftFrom({
      ...emptyDraft(list),
      id: 'id',
      name: 'S',
      description: '',
      endpointUrl: 'https://x.example/q',
      sqlParam: 'sql',
      sqlDialect: 'mysql',
      maxRows: 100,
      authHeaderName: 'X-Key',
      secretNames: { headers: ['X-Tenant'], query: ['api_key'] },
      timeoutMs: 5000,
      cacheTtlSeconds: 0,
      maxRequestsPerMinute: 10,
      tableCount: 0,
      enabledTableCount: 0,
      lastTest: null,
      createdAt: '',
      updatedAt: '',
      tables: [],
    })
    const kept = connectionPayload(draft)
    expect(kept).not.toHaveProperty('authHeader')
    expect(kept.extraHeaders).toEqual([{ name: 'X-Tenant' }])
    expect(kept.secretQuery).toEqual([{ name: 'api_key' }])
    expect(kept.timeoutMs).toBe(5000)
    expect(connectionPayload({ ...draft, removeAuth: true }).authHeader).toBeNull()
    expect(() => connectionPayload({ ...draft, authName: 'X-Other' })).toThrow('again to rename')
    const renamed = { ...draft, extraHeaders: [{ ...draft.extraHeaders[0]!, name: 'X-Org' }] }
    expect(() => connectionPayload(renamed)).toThrow('Enter a value for the header X-Org.')
  })

  it('merges a re-import, keeping on/off choices and hidden columns', () => {
    const current = [
      table('orders', ['id', 'card'], { enabled: false, description: 'Orders' }),
      table('users', ['id']),
    ]
    current[0]!.columns[1]!.hidden = true
    const merged = mergeTables(current, [table('ORDERS', ['id', 'card', 'total']), table('items', ['id'])])
    expect(merged.added).toBe(1)
    expect(merged.updated).toBe(1)
    const orders = merged.tables.find((t) => t.name === 'ORDERS')!
    expect(orders.enabled).toBe(false)
    expect(orders.description).toBe('Orders')
    expect(orders.columns.map((c) => c.hidden)).toEqual([false, true, false])
    expect(merged.tables.map((t) => t.name)).toEqual(['ORDERS', 'users', 'items'])
  })
})
