import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import SettingsPage from './SettingsPage'
import { useDataSources } from './useDataSources'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

const limits = {
  maxSources: 20,
  nameChars: 80,
  descriptionChars: 500,
  schemaChars: 20000,
  urlChars: 2048,
  headerValueChars: 4096,
}

const orders = {
  id: '0b9a1f0e-3c1d-4a7e-9f00-2b6f2f1a9c11',
  name: 'Orders',
  description: 'Shop orders',
  tableSchema: 'CREATE TABLE orders (id int);',
  endpointUrl: 'https://api.example.com/orders',
  authHeaderName: 'Authorization',
  createdAt: '2026-12-04T00:00:00Z',
  updatedAt: '2026-12-04T00:00:00Z',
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
      return jsonResponse({ dataSources: sources, authHeadersEnabled: true, limits })
    }
    if (url === '/api/data-sources' && method === 'POST') {
      if (body.name === 'Orders') return jsonResponse({ error: 'A data source with this name already exists' }, 409)
      const created = { ...orders, ...body, id: 'new-id', authHeaderName: body.authHeader?.name ?? null }
      delete created.authHeader
      sources = [...sources, created]
      return jsonResponse({ dataSource: created }, 201)
    }
    if (url === `/api/data-sources/${orders.id}/test`) {
      return jsonResponse({
        ok: true,
        status: 200,
        bytes: 2048,
        latencyMs: 42,
        totalRows: 3,
        includedRows: 3,
        truncatedForAi: false,
        sample: '[{"id": 1}]',
      })
    }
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
  it('lists sources without ever showing a header value, and tests a connection', async () => {
    mockBackend([orders])
    render(<Harness />)
    expect(await screen.findByRole('heading', { name: 'Orders' })).toBeInTheDocument()
    expect(screen.getByText('Authorization header saved')).toBeInTheDocument()

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Test Orders' }))
    })
    expect(
      await screen.findByText('Connected: HTTP 200, 3 rows, 2.0 KB in 42 ms'),
    ).toBeInTheDocument()
  })

  it('adds a data source and shows server validation errors', async () => {
    const calls = mockBackend([])
    render(<Harness />)
    fireEvent.click(await screen.findByRole('button', { name: 'Add data source' }))

    const form = screen.getByRole('form', { name: 'Add a data source' })
    fireEvent.change(within(form).getByLabelText('Name'), { target: { value: 'Orders' } })
    fireEvent.change(within(form).getByLabelText('GET endpoint URL'), {
      target: { value: 'https://api.example.com/orders' },
    })
    fireEvent.change(within(form).getByLabelText('Table schema'), {
      target: { value: 'CREATE TABLE orders (id int);' },
    })
    fireEvent.change(within(form).getByLabelText('Header value'), {
      target: { value: 'Bearer abc' },
    })
    await act(async () => {
      fireEvent.click(within(form).getByRole('button', { name: 'Add data source' }))
    })
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'A data source with this name already exists',
    )

    fireEvent.change(within(form).getByLabelText('Name'), { target: { value: 'Invoices' } })
    await act(async () => {
      fireEvent.click(within(form).getByRole('button', { name: 'Add data source' }))
    })
    expect(await screen.findByRole('heading', { name: 'Invoices' })).toBeInTheDocument()
    const post = calls.filter((c) => c.method === 'POST').at(-1)!
    expect(post.body).toEqual({
      name: 'Invoices',
      description: '',
      endpointUrl: 'https://api.example.com/orders',
      tableSchema: 'CREATE TABLE orders (id int);',
      authHeader: { name: 'Authorization', value: 'Bearer abc' },
    })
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
    await vi.waitFor(() =>
      expect(screen.queryByRole('heading', { name: 'Orders' })).not.toBeInTheDocument(),
    )
  })
})
