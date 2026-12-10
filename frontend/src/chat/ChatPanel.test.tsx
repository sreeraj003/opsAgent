import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  Recognition,
  RecognitionErrorEvent,
  RecognitionResultEvent,
} from '../voice/speechRecognition'
import ChatPanel from './ChatPanel'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

/** Stand-in for the browser's SpeechRecognition. */
class FakeRecognition extends EventTarget implements Recognition {
  static instances: FakeRecognition[] = []
  lang = ''
  continuous = true
  interimResults = false
  maxAlternatives = 0
  onresult: ((event: RecognitionResultEvent) => void) | null = null
  onerror: ((event: RecognitionErrorEvent) => void) | null = null
  onend: (() => void) | null = null
  start = vi.fn()
  stop = vi.fn(() => this.onend?.())
  abort = vi.fn()

  constructor() {
    super()
    FakeRecognition.instances.push(this)
  }

  /** Simulates the user saying `text` and the browser ending the utterance. */
  say(text: string) {
    const event = Object.assign(new Event('result'), {
      resultIndex: 0,
      results: { length: 1, 0: { isFinal: true, length: 1, 0: { transcript: text } } },
    })
    this.onresult?.(event)
    this.onend?.()
  }

  fail(error: string) {
    this.onerror?.(Object.assign(new Event('error'), { error }))
    this.onend?.()
  }
}

class FakeUtterance {
  text: string
  lang = ''
  onend: (() => void) | null = null
  onerror: (() => void) | null = null
  constructor(text: string) {
    this.text = text
  }
}

const speechSynthesisMock = { speak: vi.fn(), cancel: vi.fn() }

type Handler = (init?: RequestInit) => Response | Promise<Response>

function mockApi(routes: Record<string, Handler | Handler[]>) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const route = routes[String(input)]
    if (!route) throw new Error(`Unexpected request to ${String(input)}`)
    const handler = Array.isArray(route) ? (route.length > 1 ? route.shift()! : route[0]!) : route
    return handler(init)
  })
}

const configured = () =>
  jsonResponse({ configured: true, provider: 'nvidia', model: 'test/model' })

function enableVoice() {
  vi.stubGlobal('webkitSpeechRecognition', FakeRecognition)
  vi.stubGlobal('speechSynthesis', speechSynthesisMock)
  vi.stubGlobal('SpeechSynthesisUtterance', FakeUtterance)
}

beforeEach(() => {
  FakeRecognition.instances = []
  speechSynthesisMock.speak.mockClear()
  speechSynthesisMock.cancel.mockClear()
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('ChatPanel', () => {
  it('starts in voice mode, sends what was said and reads the reply aloud', async () => {
    enableVoice()
    const fetchMock = mockApi({
      '/api/ai/status': configured,
      '/api/ai/chat': () => jsonResponse({ reply: 'Hello! How can I help?', model: 'm' }),
    })
    render(<ChatPanel />)

    expect(screen.getByRole('radio', { name: 'Voice' })).toBeChecked()
    const orb = await screen.findByRole('button', { name: 'Start talking' })
    await vi.waitFor(() => expect(orb).toBeEnabled())

    fireEvent.click(orb)
    const recognition = FakeRecognition.instances[0]!
    expect(recognition.start).toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Stop listening' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )

    await act(async () => recognition.say('hi there'))

    expect(await screen.findByText('Hello! How can I help?')).toBeInTheDocument()
    expect(screen.getByText('hi there')).toBeInTheDocument()
    const chatCall = fetchMock.mock.calls.find(([url]) => url === '/api/ai/chat')!
    expect(chatCall[1]).toMatchObject({ method: 'POST', credentials: 'include' })
    expect(JSON.parse(String(chatCall[1]!.body))).toEqual({
      mode: 'voice',
      messages: [{ role: 'user', content: 'hi there' }],
    })
    expect(speechSynthesisMock.speak).toHaveBeenCalledTimes(1)
    expect(speechSynthesisMock.speak.mock.calls[0]![0].text).toBe('Hello! How can I help?')
  })

  it('shows a streamed answer as it arrives and starts speaking before it ends', async () => {
    enableVoice()
    const encoder = new TextEncoder()
    let push: (text: string) => void = () => {}
    let close: () => void = () => {}
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        push = (text) => controller.enqueue(encoder.encode(text))
        close = () => controller.close()
      },
    })
    const event = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`
    const fetchMock = mockApi({
      '/api/ai/status': configured,
      '/api/ai/chat': () =>
        new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
    })
    render(<ChatPanel />)
    const orb = await screen.findByRole('button', { name: 'Start talking' })
    await vi.waitFor(() => expect(orb).toBeEnabled())
    fireEvent.click(orb)
    await act(async () => FakeRecognition.instances[0]!.say('who sold most'))

    const chatCall = fetchMock.mock.calls.find(([url]) => url === '/api/ai/chat')!
    expect((chatCall[1]!.headers as Record<string, string>).Accept).toMatch(/text\/event-stream/)

    await act(async () => push(event('delta', { text: 'Asha sold the most. ' }) + event('delta', { text: 'She had' })))
    expect(await screen.findByText(/Asha sold the most\. She had/)).toBeInTheDocument()
    // The first sentence is read out while the rest is still being written.
    await vi.waitFor(() => expect(speechSynthesisMock.speak).toHaveBeenCalledTimes(1))
    expect(speechSynthesisMock.speak.mock.calls[0]![0].text).toBe('Asha sold the most.')

    await act(async () => {
      push(event('delta', { text: ' 12 orders.' }))
      push(event('done', { reply: 'Asha sold the most. She had 12 orders.', model: 'm' }))
      close()
    })
    expect(await screen.findByText('Asha sold the most. She had 12 orders.')).toBeInTheDocument()
    await vi.waitFor(() => expect(speechSynthesisMock.speak).toHaveBeenCalledTimes(2))
    expect(speechSynthesisMock.speak.mock.calls[1]![0].text).toBe('She had 12 orders.')
  })

  it('shows the server message when a streamed answer fails part way', async () => {
    const encoder = new TextEncoder()
    const text =
      'event: delta\ndata: {"text":"Half"}\n\n' +
      'event: error\ndata: {"status":504,"error":"That question took too long to answer."}\n\n'
    mockApi({
      '/api/ai/status': configured,
      '/api/ai/chat': () =>
        new Response(encoder.encode(text), { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
    })
    render(<ChatPanel />)
    fireEvent.click(screen.getByRole('radio', { name: 'Text' }))
    const box = await screen.findByRole('textbox')
    await vi.waitFor(() => expect(box).toBeEnabled())
    fireEvent.change(box, { target: { value: 'slow one' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(await screen.findByRole('alert')).toHaveTextContent('The AI took too long to answer. Try again.')
    expect(screen.queryByText('Half')).not.toBeInTheDocument()
  })

  it('switches to text mode, sends on Enter and does not speak', async () => {
    enableVoice()
    const fetchMock = mockApi({
      '/api/ai/status': configured,
      '/api/ai/chat': () => jsonResponse({ reply: 'Typed reply', model: 'm' }),
    })
    render(<ChatPanel />)
    await screen.findByRole('button', { name: 'Start talking' })

    fireEvent.click(screen.getByRole('radio', { name: 'Text' }))
    const input = screen.getByLabelText('Message')
    await vi.waitFor(() => expect(input).toBeEnabled())
    fireEvent.change(input, { target: { value: 'status of the queue?' } })
    await act(async () => {
      fireEvent.keyDown(input, { key: 'Enter' })
    })

    expect(await screen.findByText('Typed reply')).toBeInTheDocument()
    expect(input).toHaveValue('')
    const body = JSON.parse(
      String(fetchMock.mock.calls.find(([url]) => url === '/api/ai/chat')![1]!.body),
    )
    expect(body.mode).toBe('text')
    expect(speechSynthesisMock.speak).not.toHaveBeenCalled()
  })

  it('answers from a chosen data source and shows where the answer came from', async () => {
    const source = {
      id: '0b9a1f0e-3c1d-4a7e-9f00-2b6f2f1a9c11',
      name: 'Orders',
      description: '',
      endpointUrl: 'https://api.example.com/query',
      sqlParam: 'sql',
      sqlDialect: 'postgresql' as const,
      maxRows: 200,
      authHeaderName: null,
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
    const fetchMock = mockApi({
      '/api/ai/status': configured,
      '/api/ai/chat': [
        () =>
          jsonResponse({
            reply: '2 orders are paid.',
            model: 'm',
            dataSource: { name: 'Orders' },
            query: {
              status: 'answered',
              sql: "SELECT count(*) AS paid FROM orders WHERE status = 'paid' LIMIT 200",
              interpretation: 'Orders with status paid, counted',
              tables: ['orders'],
              result: { columns: ['paid'], rows: [{ paid: 2 }], totalRows: 1, returnedRows: 1, truncated: false },
              cached: false,
            },
          }),
        () =>
          jsonResponse(
            { error: 'Could not load the data source: The endpoint answered HTTP 401' },
            424,
          ),
      ],
    })
    render(<ChatPanel dataSources={[source]} onManageDataSources={() => {}} />)
    fireEvent.change(screen.getByLabelText('Answer from'), { target: { value: source.id } })
    const input = screen.getByLabelText('Message')
    await vi.waitFor(() => expect(input).toBeEnabled())
    fireEvent.change(input, { target: { value: 'How many are paid?' } })
    await act(async () => {
      fireEvent.keyDown(input, { key: 'Enter' })
    })

    expect(await screen.findByText('2 orders are paid.')).toBeInTheDocument()
    expect(screen.getByText('From Orders: 1 row')).toBeInTheDocument()
    expect(screen.getByText('Read as: Orders with status paid, counted')).toBeInTheDocument()
    fireEvent.click(screen.getByText('Show query and data'))
    expect(screen.getByText(/SELECT count\(\*\) AS paid FROM orders/)).toBeInTheDocument()
    expect(screen.getByRole('columnheader', { name: 'paid' })).toBeInTheDocument()
    const body = JSON.parse(
      String(fetchMock.mock.calls.find(([url]) => url === '/api/ai/chat')![1]!.body),
    )
    expect(body.dataSourceId).toBe(source.id)

    fireEvent.change(input, { target: { value: 'And open ones?' } })
    await act(async () => {
      fireEvent.keyDown(input, { key: 'Enter' })
    })
    expect(
      await screen.findByText('Could not load the data source: The endpoint answered HTTP 401'),
    ).toBeInTheDocument()
  })

  it('falls back to text mode when the browser has no speech recognition', async () => {
    mockApi({ '/api/ai/status': configured })
    render(<ChatPanel />)
    expect(screen.getByRole('radio', { name: 'Voice' })).toBeDisabled()
    expect(screen.getByRole('radio', { name: 'Text' })).toBeChecked()
    expect(screen.getByText(/Voice chat needs speech recognition/)).toBeInTheDocument()
    expect(screen.getByLabelText('Message')).toBeInTheDocument()
  })

  it('explains when AI is not configured and keeps chat off', async () => {
    enableVoice()
    mockApi({
      '/api/ai/status': () => jsonResponse({ configured: false, provider: 'nvidia', model: 'm' }),
    })
    render(<ChatPanel />)
    expect(await screen.findByText('AI is not configured yet.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Start talking' })).toBeDisabled()
  })

  it('shows chat errors and retries the same message', async () => {
    mockApi({
      '/api/ai/status': configured,
      '/api/ai/chat': [
        () => jsonResponse({ error: 'Too many' }, 429),
        () => jsonResponse({ reply: 'Second time lucky', model: 'm' }),
      ],
    })
    render(<ChatPanel />)
    const input = screen.getByLabelText('Message')
    await vi.waitFor(() => expect(input).toBeEnabled())
    fireEvent.change(input, { target: { value: 'hello' } })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    })

    expect(await screen.findByRole('alert')).toHaveTextContent('too quickly')
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    })
    expect(await screen.findByText('Second time lucky')).toBeInTheDocument()
    expect(screen.getAllByText('hello')).toHaveLength(1)
  })

  it('tells the user when the microphone is blocked', async () => {
    enableVoice()
    mockApi({ '/api/ai/status': configured })
    render(<ChatPanel />)
    const orb = await screen.findByRole('button', { name: 'Start talking' })
    await vi.waitFor(() => expect(orb).toBeEnabled())
    fireEvent.click(orb)
    await act(async () => FakeRecognition.instances[0]!.fail('not-allowed'))
    expect(screen.getByRole('alert')).toHaveTextContent('Microphone access is blocked')
  })
})
