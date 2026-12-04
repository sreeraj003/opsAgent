import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import SettingsPage from './SettingsPage'
import { useDataSources } from './useDataSources'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

const listMeta = {
  secretsEnabled: true,
  privateHostsAllowed: false,
  dialects: ['postgresql', 'mysql', 'mariadb', 'sqlite', 'transactsql'],
  defaults: { timeoutMs: 15000, maxRows: 200, cacheTtlSeconds: 60, maxRequestsPerMinute: 30 },
  limits: {
    maxSources: 20,
    nameChars: 80,
    descriptionChars: 500,
    urlChars: 2048,
    headerValueChars: 4096,
    maxExtraHeaders: 10,
    maxSecretQuery: 10,
    maxTables: 500,
    schemaImportBytes: 2_000_000,
  },
}

const ordersTable = {
  name: 'orders',
  description: 'One row per order',
  enabled: true,
  columns: [
    { name: 'id', type: 'integer', comment: '', hidden: false },
    { name: 'card_number', type: 'text', comment: '', hidden: true },
  ],
  foreignKeys: [],
}

const orders = {
  id: '0b9a1f0e-3c1d-4a7e-9f00-2b6f2f1a9c11',
  name: 'Orders',
  description: 'Shop orders',
  endpointUrl: 'https://api.example.com/query',
  sqlParam: 'sql',
  sqlDialect: 'postgresql',
  maxRows: 200,
  authHeaderName: 'Authorization',
  secretNames: { headers: [], query: [] },
  timeoutMs: null,
  cacheTtlSeconds: 60,
  maxRequestsPerMinute: 30,
  tableCount: 1,
  enabledTableCount: 1,
  lastTest: null,
  createdAt: '2026-12-04T00:00:00Z',
  updatedAt: '2026-12-04T00:00:00Z',
}

const testResult = {
  ok: true,
  sql: 'SELECT "id" FROM "orders" LIMIT 5',
  status: 200,
  latencyMs: 42,
  attempts: 1,
  bytes: 30,
  rowCount: 2,
  columns: ['id'],
  rows: [{ id: 1 }, { id: 2 }],
  message: 'ok',
}

function Harness() {
  const { state, reload } = useDataSources()
  return <SettingsPage state={state} reload={reload} />
}

type Call = { url: string; method: string; body: unknown }

function mockBackend(initial: (typeof orders)[]) {
  let sources = [...initial]
  const calls: Call[] = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    calls.push({ url, method, body })
    if (url === '/api/data-sources' && method === 'GET') {
      return jsonResponse({ dataSources: sources, ...listMeta })
    }
    if (url === '/api/data-sources/parse-schema') {
      return jsonResponse({
        tables: [
          {
            name: 'orders',
            description: '',
            columns: [
              { name: 'id', type: 'integer', comment: '' },
              { name: 'total', type: 'numeric', comment: 'USD' },
            ],
            foreignKeys: [],
          },
        ],
      })
    }
    if (url === '/api/data-sources/test') return jsonResponse(testResult)
    if (url === '/api/data-sources' && method === 'POST') {
      if (body.name === 'Orders') return jsonResponse({ error: 'A data source with this name already exists' }, 409)
      const created = {
        ...orders,
        name: body.name,
        id: 'new-id',
        authHeaderName: body.authHeader?.name ?? null,
        tableCount: body.tables.length,
      }
      sources = [...sources, created]
      return jsonResponse({ dataSource: created }, 201)
    }
    if (url === `/api/data-sources/${orders.id}` && method === 'GET') {
      return jsonResponse({ dataSource: { ...orders, tables: [ordersTable] } })
    }
    if (url === `/api/data-sources/${orders.id}` && method === 'PUT') {
      return jsonResponse({ dataSource: { ...orders, name: body.name } })
    }
    if (url === `/api/data-sources/${orders.id}/test`) return jsonResponse(testResult)
    if (url === `/api/data-sources/${orders.id}` && method === 'DELETE') {
      sources = sources.filter((s) => s.id !== orders.id)
      return jsonResponse(null, 204)
    }
    throw new Error(`Unexpected ${method} ${url}`)
  })
  return calls
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('SettingsPage', () => {
  it('lists sources without ever showing a secret, and tests a connection', async () => {
    mockBackend([orders])
    render(<Harness />)
    expect(await screen.findByRole('heading', { name: 'Orders' })).toBeInTheDocument()
    expect(screen.getByText('Authorization saved')).toBeInTheDocument()
    expect(screen.getByText('1 of 1 tables on')).toBeInTheDocument()

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Test Orders' }))
    })
    expect(await screen.findByText(/HTTP 200, 2 rows in 42 ms/)).toBeInTheDocument()
  })

  it('adds a data source through the wizard: connection, schema import, review', async () => {
    const calls = mockBackend([])
    render(<Harness />)
    fireEvent.click(await screen.findByRole('button', { name: 'Add data source' }))

    expect(screen.getByRole('heading', { name: 'Add data source: Connection' })).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Orders' } })
    fireEvent.change(screen.getByLabelText('GET endpoint URL'), {
      target: { value: 'https://api.example.com/query' },
    })
    fireEvent.change(screen.getByLabelText('Header value'), { target: { value: 'Bearer abc' } })
    expect(screen.getByText(/GET https:\/\/api\.example\.com\/query\?sql=SELECT/)).toBeInTheDocument()

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Test connection' }))
    })
    expect(await screen.findByText(/HTTP 200, 2 rows in 42 ms/)).toBeInTheDocument()
    const testCall = calls.find((c) => c.url === '/api/data-sources/test')!
    expect(testCall.body).toMatchObject({ sqlParam: 'sql', authHeader: { name: 'Authorization', value: 'Bearer abc' } })

    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    expect(screen.getByRole('heading', { name: 'Add data source: Tables' })).toBeInTheDocument()
    // Next is refused until a table is imported.
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    expect(screen.getByRole('alert')).toHaveTextContent('Import a schema')

    fireEvent.change(screen.getByLabelText('Schema text'), {
      target: { value: 'CREATE TABLE orders (id integer, total numeric);' },
    })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Read schema' }))
    })
    expect(await screen.findByText(/Found 1 table/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Show columns of orders' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Hide total' }))

    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    expect(screen.getByRole('heading', { name: 'Add data source: Review' })).toBeInTheDocument()
    expect(screen.getByText(/1 of 1, with 1 hidden columns/)).toBeInTheDocument()

    // The server's validation message is shown.
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save data source' }))
    })
    expect(await screen.findByRole('alert')).toHaveTextContent('A data source with this name already exists')

    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Invoices' } })
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save data source' }))
    })
    expect(await screen.findByRole('heading', { name: 'Invoices' })).toBeInTheDocument()

    const post = calls.filter((c) => c.method === 'POST' && c.url === '/api/data-sources').at(-1)!
    expect(post.body).toMatchObject({
      name: 'Invoices',
      endpointUrl: 'https://api.example.com/query',
      sqlParam: 'sql',
      sqlDialect: 'postgresql',
      authHeader: { name: 'Authorization', value: 'Bearer abc' },
      tables: [
        {
          name: 'orders',
          enabled: true,
          columns: [
            { name: 'id', hidden: false },
            { name: 'total', hidden: true },
          ],
        },
      ],
    })
  })

  it('edits a source without resending the saved secret', async () => {
    const calls = mockBackend([orders])
    render(<Harness />)
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Orders' }))
    expect(await screen.findByRole('heading', { name: 'Edit data source: Connection' })).toBeInTheDocument()
    expect(screen.getByLabelText('New header value')).toHaveValue('')
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Shop orders' } })
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    expect(screen.getByText('orders')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    })
    expect(await screen.findByText('Saved Shop orders.')).toBeInTheDocument()
    const put = calls.find((c) => c.method === 'PUT')!
    expect(put.body).not.toHaveProperty('authHeader')
    expect(put.body).toMatchObject({ name: 'Shop orders', tables: [ordersTable] })
  })

  it('asks for confirmation before deleting', async () => {
    const calls = mockBackend([orders])
    render(<Harness />)
    fireEvent.click(await screen.findByRole('button', { name: 'Delete Orders' }))
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Yes, delete' }))
    })
    expect(await screen.findByText('Deleted Orders.')).toBeInTheDocument()
    expect(calls.some((c) => c.method === 'DELETE')).toBe(true)
    await vi.waitFor(() => expect(screen.queryByRole('heading', { name: 'Orders' })).not.toBeInTheDocument())
  })
})
