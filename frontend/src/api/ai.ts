import { ApiError, requestJson } from './client'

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
}

export type DataSourceUsage = { name: string; query: DataQuery }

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

/** Sends the conversation and returns the assistant's reply. */
export async function sendChat(
  turns: readonly ChatTurn[],
  mode: ChatMode,
  signal?: AbortSignal,
  dataSourceId?: string,
): Promise<ChatReply> {
  try {
    return await requestJson<ChatReply>('/api/ai/chat', {
      method: 'POST',
      body: { messages: trimHistory(turns), mode, ...(dataSourceId ? { dataSourceId } : {}) },
      signal,
      timeoutMs: CHAT_TIMEOUT_MS,
    })
  } catch (err) {
    if (err instanceof ApiError) {
      throw new ApiError(chatErrorMessage(err), err.status, err.serverMessage)
    }
    throw err
  }
}
