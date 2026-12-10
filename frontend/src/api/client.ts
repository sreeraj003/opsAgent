export const API_BASE_URL = (import.meta.env.VITE_API_BASE_URL ?? '').replace(/\/$/, '')
const DEFAULT_TIMEOUT_MS = 10_000

export class ApiError extends Error {
  readonly status?: number
  /**
   * The backend's own `error` text for a 4xx or gateway (502/503/504)
   * response, when it sent one. The backend writes these for users
   * (validation problems, what the data API answered); 500 bodies are never
   * surfaced.
   */
  readonly serverMessage?: string

  constructor(message: string, status?: number, serverMessage?: string) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.serverMessage = serverMessage
  }
}

const MAX_SERVER_MESSAGE_CHARS = 300

export async function readServerMessage(response: Response): Promise<string | undefined> {
  const gateway = response.status >= 502 && response.status <= 504
  if (response.status < 400 || (response.status >= 500 && !gateway)) return undefined
  try {
    const body: unknown = await response.json()
    const error = (body as { error?: unknown } | null)?.error
    return typeof error === 'string' && error.length > 0
      ? error.slice(0, MAX_SERVER_MESSAGE_CHARS)
      : undefined
  } catch {
    return undefined
  }
}

type RequestOptions = {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  body?: unknown
  signal?: AbortSignal
  /** Defaults to 10 seconds. */
  timeoutMs?: number
}

/**
 * Calls the backend with a timeout and the session cookie. Throws ApiError
 * with a user-safe message on network failure, timeout or non-2xx status.
 * Returns undefined for 204 responses.
 */
export async function requestJson<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const { method = 'GET', body, signal, timeoutMs = DEFAULT_TIMEOUT_MS } = options
  const timeout = AbortSignal.timeout(timeoutMs)
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout

  const headers: Record<string, string> = { Accept: 'application/json' }
  if (body !== undefined) headers['Content-Type'] = 'application/json'

  let response: Response
  try {
    response = await fetch(`${API_BASE_URL}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      // Sends the HttpOnly session cookie, also when the API is on another
      // origin listed in the backend's CORS_ORIGINS.
      credentials: 'include',
      signal: combined,
    })
  } catch (err) {
    if (signal?.aborted) throw err
    if (timeout.aborted) throw new ApiError('The server took too long to respond.')
    throw new ApiError('Could not reach the server.')
  }

  if (!response.ok) {
    throw new ApiError(
      `The server responded with an error (${response.status}).`,
      response.status,
      await readServerMessage(response),
    )
  }
  if (response.status === 204) return undefined as T
  return (await response.json()) as T
}

export function getJson<T>(path: string, signal?: AbortSignal): Promise<T> {
  return requestJson<T>(path, { signal })
}
