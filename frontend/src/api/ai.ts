import { API_BASE_URL, ApiError, readServerMessage, requestJson } from './client'

export type AiStatus = {
  configured: boolean
  provider: string
  model: string
}

export type ChatMode = 'voice' | 'text'

export type ChatTurn = {
  role: 'user' | 'assistant'
  content: string
}

/** How the assistant used a data source to answer one question. */
export type DataQuery = {
  /** answered: rows came back; no_query: no SQL was needed; rejected: the safety check refused the SQL; failed: the endpoint call failed. */
  status: 'answered' | 'no_query' | 'rejected' | 'failed'
  sql: string | null
  /** How the assistant read the question, e.g. "Sales reps ranked by revenue". */
  interpretation?: string | null
  tables: string[]
  result: {
    columns: string[]
    /** A preview of the rows the answer used. */
    rows: Record<string, unknown>[]
    totalRows: number
    returnedRows: number
    truncated: boolean
  } | null
  cached: boolean
  /** Where the SQL came from: written now, reused from earlier in the conversation, or a verified query. */
  queryOrigin?: 'ai' | 'cache' | 'verified'
  /** Where the reply came from: written now, reused for unchanged data, or a fixed sentence. */
  answerOrigin?: 'ai' | 'cache' | 'template'
  /** The saved question, which can be marked as verified. */
  exampleId?: string | null
}

export type DataSourceUsage = {
  name: string
  query: DataQuery
  sourceId?: string
  /** The question this answered, for feedback. */
  question?: string
}

export type ChatReply = {
  reply: string
  model: string
  /** Present when the question went to a data source. */
  dataSource?: { name: string }
  query?: DataQuery
}

/** Must match the backend's CHAT_LIMITS (backend/src/ai/chat.ts). */
export const CHAT_LIMITS = {
  maxMessages: 20,
  maxMessageChars: 4_000,
  maxTotalChars: 16_000,
} as const

// A data question can take several AI calls (write SQL, maybe repair it,
// answer) plus the endpoint call with retries; the proxy allows 120 s.
const CHAT_TIMEOUT_MS = 100_000

export function fetchAiStatus(signal?: AbortSignal): Promise<AiStatus> {
  return requestJson<AiStatus>('/api/ai/status', { signal })
}

/**
 * Keeps the newest turns that fit the backend's limits, so a long
 * conversation never turns into a rejected request.
 */
export function trimHistory(turns: readonly ChatTurn[]): ChatTurn[] {
  const kept: ChatTurn[] = []
  let total = 0
  for (let i = turns.length - 1; i >= 0 && kept.length < CHAT_LIMITS.maxMessages; i--) {
    const turn = turns[i]!
    const content = turn.content.trim().slice(0, CHAT_LIMITS.maxMessageChars)
    if (!content) continue
    if (total + content.length > CHAT_LIMITS.maxTotalChars) break
    total += content.length
    kept.unshift({ role: turn.role, content })
  }
  return kept
}

/** Maps HTTP failures to messages that tell the user what to do next. */
function chatErrorMessage(err: ApiError): string {
  switch (err.status) {
    case 400:
      return 'That message could not be sent. Try something shorter.'
    case 401:
      return 'Your session has ended. Reload the page and sign in again.'
    case 404:
      return 'That data source no longer exists. Pick another one in "Answer from".'
    case 424:
      // The backend explains what went wrong with the user's own endpoint.
      return err.serverMessage ?? 'Could not load the data source.'
    case 429:
      return 'You are sending messages too quickly. Wait a moment and try again.'
    case 503:
      return 'AI is not configured on this server yet.'
    case 504:
      return 'The AI took too long to answer. Try again.'
    default:
      return err.status
        ? 'The AI service is unavailable right now. Try again shortly.'
        : err.message
  }
}

/** Receives the answer while it is being written. */
export type ChatStreamHandlers = {
  /** A new piece of the answer. */
  onDelta: (text: string) => void
  /** The answer so far was dropped (the server is writing it again). */
  onReset: () => void
}

/** Answers longer than this are not shown while streaming (protects memory). */
const MAX_STREAM_CHARS = 200_000

type StreamEvent = { event: string; data: unknown }

/** Splits a server-sent event stream into events as chunks arrive. */
async function* readEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<StreamEvent> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) return
      buffer += decoder.decode(value, { stream: true })
      let end: number
      while ((end = buffer.indexOf('\n\n')) >= 0) {
        const block = buffer.slice(0, end)
        buffer = buffer.slice(end + 2)
        let event = 'message'
        let data = ''
        for (const line of block.split('\n')) {
          if (line.startsWith('event:')) event = line.slice(6).trim()
          else if (line.startsWith('data:')) data += line.slice(5).trim()
        }
        if (!data) continue
        try {
          yield { event, data: JSON.parse(data) as unknown }
        } catch {
          // A malformed event is skipped; the final "done" event decides.
        }
      }
      if (buffer.length > MAX_STREAM_CHARS) throw new ApiError('The answer could not be read.')
    }
  } finally {
    reader.releaseLock()
  }
}

/**
 * Sends the conversation and streams the answer as it is written. Resolves
 * with the final reply (the same shape as sendChat). Works with a server
 * that answers with plain JSON, too.
 */
export async function streamChat(
  turns: readonly ChatTurn[],
  mode: ChatMode,
  handlers: ChatStreamHandlers,
  signal?: AbortSignal,
  dataSourceId?: string,
): Promise<ChatReply> {
  const timeout = AbortSignal.timeout(CHAT_TIMEOUT_MS)
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
  let response: Response
  try {
    response = await fetch(`${API_BASE_URL}/api/ai/chat`, {
      method: 'POST',
      headers: { Accept: 'text/event-stream, application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: trimHistory(turns), mode, ...(dataSourceId ? { dataSourceId } : {}) }),
      credentials: 'include',
      signal: combined,
    })
  } catch (err) {
    if (signal?.aborted) throw err
    if (timeout.aborted) throw new ApiError(chatErrorMessage(new ApiError('', 504)), 504)
    throw new ApiError('Could not reach the server.')
  }
  if (!response.ok) {
    const serverMessage = await readServerMessage(response)
    throw new ApiError(chatErrorMessage(new ApiError('', response.status, serverMessage)), response.status, serverMessage)
  }
  if (!(response.headers.get('content-type') ?? '').includes('text/event-stream') || !response.body) {
    return (await response.json()) as ChatReply
  }
  try {
    for await (const { event, data } of readEvents(response.body)) {
      if (event === 'delta') {
        const text = (data as { text?: unknown }).text
        if (typeof text === 'string') handlers.onDelta(text)
      } else if (event === 'reset') {
        handlers.onReset()
      } else if (event === 'done') {
        return data as ChatReply
      } else if (event === 'error') {
        const { status, error } = data as { status?: unknown; error?: unknown }
        const code = typeof status === 'number' ? status : 502
        const message = typeof error === 'string' ? error.slice(0, 300) : undefined
        throw new ApiError(chatErrorMessage(new ApiError('', code, message)), code, message)
      }
    }
  } catch (err) {
    if (err instanceof ApiError || signal?.aborted) throw err
    if (timeout.aborted) throw new ApiError(chatErrorMessage(new ApiError('', 504)), 504)
    throw new ApiError('The connection dropped before the answer finished. Try again.')
  }
  throw new ApiError('The connection dropped before the answer finished. Try again.')
}

/** Thumbs up/down on a data answer; it joins the source's regression set. */
export function sendFeedback(input: {
  dataSourceId: string
  question: string
  sql: string | null
  interpretation?: string
  rating: 'up' | 'down'
}): Promise<{ feedback: { id: string; rating: 'up' | 'down' } }> {
  return requestJson('/api/ai/feedback', { method: 'POST', body: input })
}
