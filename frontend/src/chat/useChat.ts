import { useCallback, useEffect, useRef, useState } from 'react'
import { streamChat, type ChatMode, type ChatStreamHandlers, type ChatTurn, type DataSourceUsage } from '../api/ai'
import { ApiError } from '../api/client'

export type ChatMessage = ChatTurn & { id: number; dataSource?: DataSourceUsage }

/** Optional listeners for the answer while it streams in (e.g. to speak it). */
export type StreamListener = Partial<ChatStreamHandlers>

/**
 * Holds the conversation in memory (nothing is stored on the server) and
 * sends one turn at a time. While an answer streams in, `draft` holds the
 * text so far; it becomes a message when the answer is complete.
 */
export function useChat() {
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [pending, setPending] = useState(false)
  const [draft, setDraft] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const nextId = useRef(1)
  const controllerRef = useRef<AbortController | null>(null)
  // Mirrors `messages` so retry() reads the latest list without re-creating.
  const messagesRef = useRef<ChatMessage[]>([])

  const update = useCallback((next: ChatMessage[]) => {
    messagesRef.current = next
    setMessages(next)
  }, [])

  const request = useCallback(
    async (
      history: ChatMessage[],
      mode: ChatMode,
      dataSourceId?: string,
      listener?: StreamListener,
    ): Promise<string | null> => {
      const controller = new AbortController()
      controllerRef.current = controller
      setPending(true)
      setError(null)
      setDraft(null)
      try {
        const { reply, dataSource, query } = await streamChat(
          history,
          mode,
          {
            onDelta: (text) => {
              if (controller.signal.aborted) return
              setDraft((current) => (current ?? '') + text)
              listener?.onDelta?.(text)
            },
            onReset: () => {
              if (controller.signal.aborted) return
              setDraft(null)
              listener?.onReset?.()
            },
          },
          controller.signal,
          dataSourceId,
        )
        update([
          ...history,
          {
            id: nextId.current++,
            role: 'assistant',
            content: reply,
            ...(dataSource && query
              ? { dataSource: { name: dataSource.name, query, sourceId: dataSourceId, question: history.at(-1)?.content } }
              : {}),
          },
        ])
        return reply
      } catch (err) {
        if (controller.signal.aborted) return null
        setError(err instanceof ApiError ? err.message : 'Something went wrong. Try again.')
        return null
      } finally {
        if (controllerRef.current === controller) {
          controllerRef.current = null
          setPending(false)
          setDraft(null)
        }
      }
    },
    [update],
  )

  /** Adds the user's message and resolves with the reply, or null on failure. */
  const send = useCallback(
    (text: string, mode: ChatMode, dataSourceId?: string, listener?: StreamListener): Promise<string | null> => {
      const content = text.trim()
      if (!content || controllerRef.current) return Promise.resolve(null)
      const history = [
        ...messagesRef.current,
        { id: nextId.current++, role: 'user' as const, content },
      ]
      update(history)
      return request(history, mode, dataSourceId, listener)
    },
    [request, update],
  )

  /** Re-sends the conversation after a failure; the last turn is the user's. */
  const retry = useCallback(
    (mode: ChatMode, dataSourceId?: string, listener?: StreamListener): Promise<string | null> => {
      const history = messagesRef.current
      if (controllerRef.current || history.at(-1)?.role !== 'user') return Promise.resolve(null)
      return request(history, mode, dataSourceId, listener)
    },
    [request],
  )

  const clear = useCallback(() => {
    controllerRef.current?.abort()
    controllerRef.current = null
    setPending(false)
    setDraft(null)
    setError(null)
    update([])
  }, [update])

  // Cancel an in-flight request when the chat goes away.
  useEffect(() => () => controllerRef.current?.abort(), [])

  return { messages, pending, draft, error, send, retry, clear }
}
