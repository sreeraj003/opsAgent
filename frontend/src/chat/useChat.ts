import { useCallback, useEffect, useRef, useState } from 'react'
import { sendChat, type ChatMode, type ChatTurn, type DataSourceUsage } from '../api/ai'
import { ApiError } from '../api/client'

export type ChatMessage = ChatTurn & { id: number; dataSource?: DataSourceUsage }

/**
 * Holds the conversation in memory (nothing is stored on the server) and
 * sends one turn at a time.
 */
export function useChat() {
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [pending, setPending] = useState(false)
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
    ): Promise<string | null> => {
      const controller = new AbortController()
      controllerRef.current = controller
      setPending(true)
      setError(null)
      try {
        const { reply, dataSource, query } = await sendChat(history, mode, controller.signal, dataSourceId)
        update([
          ...history,
          {
            id: nextId.current++,
            role: 'assistant',
            content: reply,
            ...(dataSource && query ? { dataSource: { name: dataSource.name, query } } : {}),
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
        }
      }
    },
    [update],
  )

  /** Adds the user's message and resolves with the reply, or null on failure. */
  const send = useCallback(
    (text: string, mode: ChatMode, dataSourceId?: string): Promise<string | null> => {
      const content = text.trim()
      if (!content || controllerRef.current) return Promise.resolve(null)
      const history = [
        ...messagesRef.current,
        { id: nextId.current++, role: 'user' as const, content },
      ]
      update(history)
      return request(history, mode, dataSourceId)
    },
    [request, update],
  )

  /** Re-sends the conversation after a failure; the last turn is the user's. */
  const retry = useCallback(
    (mode: ChatMode, dataSourceId?: string): Promise<string | null> => {
      const history = messagesRef.current
      if (controllerRef.current || history.at(-1)?.role !== 'user') return Promise.resolve(null)
      return request(history, mode, dataSourceId)
    },
    [request],
  )

  const clear = useCallback(() => {
    controllerRef.current?.abort()
    controllerRef.current = null
    setPending(false)
    setError(null)
    update([])
  }, [update])

  // Cancel an in-flight request when the chat goes away.
  useEffect(() => () => controllerRef.current?.abort(), [])

  return { messages, pending, error, send, retry, clear }
}
