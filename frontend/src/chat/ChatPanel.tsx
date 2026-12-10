import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import { CHAT_LIMITS, fetchAiStatus, type AiStatus, type ChatMode } from '../api/ai'
import { ApiError } from '../api/client'
import type { DataSource } from '../api/dataSources'
import DataQueryNote from './DataQueryNote'
import { useSpeechRecognition } from '../voice/speechRecognition'
import { useSpeechSynthesis } from '../voice/speechSynthesis'
import { useChat } from './useChat'

type StatusState =
  | { kind: 'loading' }
  | { kind: 'ready'; status: AiStatus }
  | { kind: 'error'; message: string }

/** Loads whether the AI provider is configured; makes no AI call. */
function useAiStatus() {
  const [state, setState] = useState<StatusState>({ kind: 'loading' })
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    fetchAiStatus(controller.signal)
      .then((status) => setState({ kind: 'ready', status }))
      .catch((err: unknown) => {
        if (controller.signal.aborted) return
        setState({
          kind: 'error',
          message: err instanceof ApiError ? err.message : 'Could not check the AI service.',
        })
      })
    return () => controller.abort()
  }, [attempt])

  const retry = useCallback(() => {
    setState({ kind: 'loading' })
    setAttempt((n) => n + 1)
  }, [])

  return { state, retry }
}

type Props = {
  /** The user's data sources, offered under "Answer from". */
  dataSources?: readonly DataSource[]
  onManageDataSources?: () => void
}

const NO_SOURCE = ''

function ChatPanel({ dataSources = [], onManageDataSources }: Props) {
  const { state: statusState, retry: retryStatus } = useAiStatus()
  const [sourceChoice, setSourceChoice] = useState(NO_SOURCE)
  // A deleted source falls back to the general assistant.
  const dataSourceId = dataSources.some((s) => s.id === sourceChoice) ? sourceChoice : undefined
  const sourceSelectId = useId()
  const chat = useChat()
  const synthesis = useSpeechSynthesis()
  const [draft, setDraft] = useState('')
  const logRef = useRef<HTMLDivElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const modeName = useId()
  const hintId = useId()

  const configured = statusState.kind === 'ready' && statusState.status.configured

  /**
   * Speaks the answer while it streams in. Returns the listener for the
   * request and a callback for when it settles.
   */
  const startSpeaking = useCallback(() => {
    if (!synthesis.supported) return { listener: undefined, settle: () => {} }
    const speech = synthesis.speakStream()
    return {
      listener: { onDelta: (text: string) => speech.push(text), onReset: () => speech.reset() },
      settle: (reply: string | null) => (reply ? speech.finish(reply) : speech.stop()),
    }
  }, [synthesis])

  const sendVoice = useCallback(
    (text: string) => {
      const { listener, settle } = startSpeaking()
      void chat.send(text, 'voice', dataSourceId, listener).then(settle)
    },
    [chat, startSpeaking, dataSourceId],
  )

  const recognition = useSpeechRecognition({ onFinalTranscript: sendVoice })
  // The person asked for voice first; browsers without speech recognition
  // (e.g. Firefox) start in text mode instead.
  const [mode, setMode] = useState<ChatMode>(() => (recognition.supported ? 'voice' : 'text'))

  function changeMode(next: ChatMode) {
    if (next === mode) return
    recognition.abort()
    recognition.clearError()
    synthesis.cancel()
    setMode(next)
  }

  // Keep the newest message in view.
  useEffect(() => {
    const log = logRef.current
    if (log) log.scrollTop = log.scrollHeight
  }, [chat.messages, chat.pending, chat.draft])

  useEffect(() => {
    if (mode === 'text') textareaRef.current?.focus()
  }, [mode])

  function handleTextSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const text = draft.trim()
    if (!text || chat.pending || !configured) return
    setDraft('')
    void chat.send(text, 'text', dataSourceId)
  }

  function handleTextKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    // Enter sends; Shift+Enter adds a new line. Ignore Enter while composing
    // with an input method editor.
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault()
      event.currentTarget.form?.requestSubmit()
    }
  }

  function handleOrbClick() {
    if (synthesis.speaking) {
      synthesis.cancel()
      return
    }
    if (recognition.listening) {
      recognition.stop()
      return
    }
    synthesis.cancel()
    recognition.start()
  }

  function handleClear() {
    recognition.abort()
    synthesis.cancel()
    chat.clear()
    setDraft('')
  }

  // Speech starts while the answer is still arriving, so "speaking" wins
  // over "thinking".
  const voiceState = recognition.listening
    ? 'listening'
    : synthesis.speaking
      ? 'speaking'
      : chat.pending
        ? 'thinking'
        : 'idle'

  const orbLabel = {
    listening: 'Stop listening',
    thinking: 'Thinking',
    speaking: 'Stop speaking',
    idle: 'Start talking',
  }[voiceState]

  const voiceCaption = {
    listening: recognition.interim || 'Listening…',
    thinking: 'Thinking…',
    speaking: 'Speaking… tap to stop',
    idle: 'Tap the orb and start talking',
  }[voiceState]

  return (
    <section className="chat" aria-labelledby="chat-heading">
      <div className="chat-header">
        <h1 id="chat-heading" className="chat-title">
          Assistant
        </h1>
        <fieldset className="mode-switch">
          <legend className="visually-hidden">Chat mode</legend>
          <label className="mode-option">
            <input
              type="radio"
              name={modeName}
              value="voice"
              checked={mode === 'voice'}
              onChange={() => changeMode('voice')}
              disabled={!recognition.supported}
            />
            <span>Voice</span>
          </label>
          <label className="mode-option">
            <input
              type="radio"
              name={modeName}
              value="text"
              checked={mode === 'text'}
              onChange={() => changeMode('text')}
            />
            <span>Text</span>
          </label>
        </fieldset>
        <button
          type="button"
          className="button-ghost"
          onClick={handleClear}
          disabled={chat.messages.length === 0 && !chat.pending}
        >
          New chat
        </button>
      </div>

      {(dataSources.length > 0 || onManageDataSources) && (
        <div className="source-picker">
          <label htmlFor={sourceSelectId}>Answer from</label>
          {dataSources.length > 0 ? (
            <select
              id={sourceSelectId}
              value={dataSourceId ?? NO_SOURCE}
              onChange={(e) => setSourceChoice(e.target.value)}
            >
              <option value={NO_SOURCE}>General assistant (no data source)</option>
              {dataSources.map((source) => (
                <option key={source.id} value={source.id}>
                  {source.name}
                </option>
              ))}
            </select>
          ) : (
            <span className="source-picker-empty" id={sourceSelectId}>
              General assistant. No data sources yet.
            </span>
          )}
          {onManageDataSources && (
            <button type="button" className="button-small button-ghost" onClick={onManageDataSources}>
              {dataSources.length > 0 ? 'Manage' : 'Connect a table'}
            </button>
          )}
        </div>
      )}

      {statusState.kind === 'loading' && (
        <p role="status" className="chat-banner">
          Connecting to the AI service…
        </p>
      )}
      {statusState.kind === 'error' && (
        <div role="alert" className="chat-banner chat-banner-error">
          <span>{statusState.message}</span>
          <button type="button" onClick={retryStatus}>
            Check again
          </button>
        </div>
      )}
      {statusState.kind === 'ready' && !statusState.status.configured && (
        <div role="status" className="chat-banner chat-banner-warn">
          <strong>AI is not configured yet.</strong> An administrator needs to set{' '}
          <code>NVIDIA_API_KEY</code> on the server and restart it. Chat is turned off until then.
        </div>
      )}
      {!recognition.supported && (
        <p className="chat-banner">
          Voice chat needs speech recognition, which this browser does not offer. Try Chrome,
          Edge or Safari, or keep chatting in text mode.
        </p>
      )}

      <div
        ref={logRef}
        className="chat-log"
        role="log"
        aria-label="Conversation"
        aria-live="polite"
        tabIndex={0}
      >
        {chat.messages.length === 0 && !chat.pending && (
          <p className="chat-empty">
            {dataSourceId
              ? `Ask a question about ${dataSources.find((d) => d.id === dataSourceId)?.name ?? 'your data'}. I write a read-only query and fetch the latest rows each time you ask.`
              : mode === 'voice'
                ? 'Ask me anything out loud. Your words and my replies appear here.'
                : 'Type a message to start the conversation.'}
          </p>
        )}
        {chat.messages.map((message) => (
          <div key={message.id} className={`chat-message chat-message-${message.role}`}>
            <span className="visually-hidden">
              {message.role === 'user' ? 'You said:' : 'Assistant said:'}
            </span>
            <p>{message.content}</p>
            {message.dataSource && <DataQueryNote usage={message.dataSource} />}
          </div>
        ))}
        {chat.pending && chat.draft !== null && (
          // The answer as it arrives. Hidden from screen readers, which hear
          // the finished message once instead of every fragment.
          <div className="chat-message chat-message-assistant chat-streaming">
            <span className="visually-hidden" role="status">
              Assistant is answering
            </span>
            <p aria-hidden="true">{chat.draft}</p>
          </div>
        )}
        {chat.pending && chat.draft === null && (
          <div className="chat-message chat-message-assistant chat-typing" role="status">
            <span className="visually-hidden">Assistant is thinking</span>
            <span aria-hidden="true" className="typing-dots">
              <span />
              <span />
              <span />
            </span>
          </div>
        )}
      </div>

      {chat.error && (
        <div role="alert" className="chat-banner chat-banner-error">
          <span>{chat.error}</span>
          <button
            type="button"
            onClick={() => {
              if (mode === 'voice') {
                const { listener, settle } = startSpeaking()
                void chat.retry(mode, dataSourceId, listener).then(settle)
              } else {
                void chat.retry(mode, dataSourceId)
              }
            }}
            disabled={chat.pending}
          >
            Try again
          </button>
        </div>
      )}

      {mode === 'voice' ? (
        <div className="voice-panel">
          <button
            type="button"
            className={`voice-orb voice-orb-${voiceState}`}
            onClick={handleOrbClick}
            disabled={!configured || voiceState === 'thinking'}
            aria-pressed={recognition.listening}
            aria-describedby={hintId}
          >
            <span className="voice-orb-core" aria-hidden="true">
              <svg viewBox="0 0 24 24" width="36" height="36" focusable="false">
                {voiceState === 'speaking' ? (
                  <rect x="7" y="7" width="10" height="10" rx="2" fill="currentColor" />
                ) : (
                  <path
                    fill="currentColor"
                    d="M12 15a3 3 0 0 0 3-3V6a3 3 0 1 0-6 0v6a3 3 0 0 0 3 3Zm5-3a1 1 0 1 1 2 0 7 7 0 0 1-6 6.93V21a1 1 0 1 1-2 0v-2.07A7 7 0 0 1 5 12a1 1 0 1 1 2 0 5 5 0 0 0 10 0Z"
                  />
                )}
              </svg>
            </span>
            <span className="visually-hidden">{orbLabel}</span>
          </button>
          <p className="voice-caption" aria-live="polite">
            {voiceCaption}
          </p>
          {recognition.error && (
            <p role="alert" className="form-error">
              {recognition.error}
            </p>
          )}
          <p id={hintId} className="voice-hint">
            Your browser turns speech into text, and some browsers use an online speech service
            to do it. {synthesis.supported ? '' : 'Replies are shown as text in this browser.'}
          </p>
        </div>
      ) : (
        <form className="text-composer" onSubmit={handleTextSubmit}>
          <label htmlFor="chat-input" className="visually-hidden">
            Message
          </label>
          <textarea
            id="chat-input"
            ref={textareaRef}
            rows={2}
            maxLength={CHAT_LIMITS.maxMessageChars}
            placeholder={configured ? 'Message OpsAgent…' : 'Chat is unavailable'}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={handleTextKeyDown}
            disabled={!configured}
            aria-describedby={hintId}
          />
          <button
            type="submit"
            className="button-primary send-button"
            disabled={!configured || chat.pending || draft.trim().length === 0}
          >
            {chat.pending ? 'Sending…' : 'Send'}
          </button>
          <p id={hintId} className="visually-hidden">
            Press Enter to send and Shift+Enter for a new line.
          </p>
        </form>
      )}
    </section>
  )
}

export default ChatPanel
