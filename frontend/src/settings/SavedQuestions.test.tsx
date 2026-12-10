import { fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import DataQueryNote from '../chat/DataQueryNote'
import SavedQuestions from './SavedQuestions'

const SOURCE = '0b9a1f0e-3c1d-4a7e-9f00-2b6f2f1a9c11'
const QUESTION = '11111111-2222-4333-8444-555555555555'

const saved = (verified: boolean) => ({
  id: QUESTION,
  question: 'How many orders are paid?',
  sql: 'SELECT COUNT(*) AS "paid" FROM "orders" LIMIT 50',
  explanation: 'Number of paid orders',
  verified,
  useCount: 3,
  createdAt: '2026-12-10T09:00:00.000Z',
  lastUsedAt: '2026-12-10T09:00:00.000Z',
})

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

afterEach(() => vi.restoreAllMocks())

describe('SavedQuestions', () => {
  it('loads on open, verifies and removes after confirmation', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input)
      if (url.endsWith('/examples') && init?.method === 'GET') return json({ examples: [saved(false)] })
      if (init?.method === 'PATCH') return json({ example: saved(JSON.parse(String(init.body)).verified) })
      if (init?.method === 'DELETE') return new Response(null, { status: 204 })
      throw new Error(`Unexpected ${url}`)
    })
    const { container } = render(<SavedQuestions sourceId={SOURCE} sourceName="Shop" />)
    const details = container.querySelector('details')!
    details.open = true
    fireEvent(details, new Event('toggle'))

    expect(await screen.findByText('How many orders are paid?')).toBeInTheDocument()
    expect(screen.getByText('asked 3 times')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Verify "How many orders are paid?"' }))
    expect(await screen.findByText('Verified')).toBeInTheDocument()
    const patch = fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH')!
    expect(String(patch[0])).toBe(`/api/data-sources/${SOURCE}/examples/${QUESTION}`)
    expect(JSON.parse(String(patch[1]!.body))).toEqual({ verified: true })

    fireEvent.click(screen.getByRole('button', { name: 'Remove "How many orders are paid?"' }))
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false)
    const group = screen.getByRole('group', { name: 'Remove "How many orders are paid?"' })
    fireEvent.click(within(group).getByRole('button', { name: 'Yes, remove' }))
    expect(await screen.findByText(/No saved questions yet/)).toBeInTheDocument()
  })
})

describe('DataQueryNote', () => {
  const usage = (queryOrigin: 'ai' | 'verified', answerOrigin: 'ai' | 'template') => ({
    name: 'Shop',
    sourceId: SOURCE,
    query: {
      status: 'answered' as const,
      sql: 'SELECT 1',
      tables: [],
      result: null,
      cached: false,
      queryOrigin,
      answerOrigin,
      exampleId: QUESTION,
    },
  })

  it('says what was reused and lets the user mark a new query as correct', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(json({ example: saved(true) }))
    const { rerender } = render(<DataQueryNote usage={usage('ai', 'template')} />)
    expect(screen.getByText('Answered directly from the result.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Mark query as correct' }))
    expect(await screen.findByRole('status')).toHaveTextContent('Saved as verified')

    rerender(<DataQueryNote usage={usage('verified', 'ai')} />)
    expect(screen.getByText('Used your verified query for this question.')).toBeInTheDocument()
  })

  it('sends a thumbs-down rating with the question and query', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(json({ feedback: { id: 'f', rating: 'down' } }, 201))
    render(<DataQueryNote usage={{ ...usage('ai', 'ai'), question: 'Who sold most?' }} />)
    fireEvent.click(screen.getByRole('button', { name: 'Wrong answer' }))
    expect(await screen.findByText(/Marked as a wrong answer/)).toBeInTheDocument()
    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe('/api/ai/feedback')
    expect(JSON.parse(String(init!.body))).toEqual({ dataSourceId: SOURCE, question: 'Who sold most?', sql: 'SELECT 1', rating: 'down' })
  })
})
