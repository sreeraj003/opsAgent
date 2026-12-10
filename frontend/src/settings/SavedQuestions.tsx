import { useCallback, useEffect, useRef, useState } from 'react'
import {
  deleteSavedQuestion,
  describeError,
  listSavedQuestions,
  setQuestionVerified,
  type SavedQuestion,
} from '../api/dataSources'

type Load = { kind: 'idle' | 'loading' } | { kind: 'ready'; items: SavedQuestion[] } | { kind: 'error'; message: string }

/**
 * Questions this source answered, with the SQL that worked. A verified
 * question is answered with its saved query; the others are shown to the AI
 * as examples for similar questions.
 */
function SavedQuestions({ sourceId, sourceName }: { sourceId: string; sourceName: string }) {
  const [load, setLoad] = useState<Load>({ kind: 'idle' })
  const [busy, setBusy] = useState<string | null>(null)
  const [confirming, setConfirming] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const controller = useRef<AbortController | null>(null)

  const fetchList = useCallback(async () => {
    controller.current?.abort()
    const current = new AbortController()
    controller.current = current
    setLoad({ kind: 'loading' })
    try {
      const items = await listSavedQuestions(sourceId, current.signal)
      if (!current.signal.aborted) setLoad({ kind: 'ready', items })
    } catch (err) {
      if (!current.signal.aborted) setLoad({ kind: 'error', message: describeError(err, 'Could not load saved questions.') })
    }
  }, [sourceId])

  useEffect(() => () => controller.current?.abort(), [])

  async function run(id: string, action: () => Promise<void>, failure: string) {
    setBusy(id)
    setError(null)
    try {
      await action()
    } catch (err) {
      setError(describeError(err, failure))
    } finally {
      setBusy(null)
    }
  }

  const items = load.kind === 'ready' ? load.items : []
  const replace = (updated: SavedQuestion) =>
    setLoad({ kind: 'ready', items: items.map((item) => (item.id === updated.id ? updated : item)) })

  return (
    <details
      className="ds-saved"
      onToggle={(event) => {
        if (event.currentTarget.open && load.kind === 'idle') void fetchList()
      }}
    >
      <summary>Saved questions</summary>
      <p className="field-hint">
        Questions {sourceName} answered, with the query that worked. A verified question always uses its saved query;
        the others help the assistant with similar questions.
      </p>
      {load.kind === 'loading' && <p role="status">Loading…</p>}
      {load.kind === 'error' && (
        <p role="alert" className="form-error">
          {load.message}{' '}
          <button type="button" className="button-small" onClick={() => void fetchList()}>
            Try again
          </button>
        </p>
      )}
      {error && (
        <p role="alert" className="form-error">
          {error}
        </p>
      )}
      {load.kind === 'ready' && items.length === 0 && <p>No saved questions yet. Ask this source something in the chat.</p>}
      {items.length > 0 && (
        <ul className="ds-saved-list">
          {items.map((item) => (
            <li key={item.id}>
              <p>
                <strong>{item.question}</strong>{' '}
                {item.verified && <span className="badge badge-ok">Verified</span>}{' '}
                <span className="field-hint">
                  asked {item.useCount} {item.useCount === 1 ? 'time' : 'times'}
                </span>
              </p>
              <details>
                <summary>Show query</summary>
                <pre className="chat-sql">{item.sql}</pre>
              </details>
              <div className="ds-item-actions">
                <button
                  type="button"
                  className="button-small"
                  disabled={busy === item.id}
                  onClick={() =>
                    void run(
                      item.id,
                      async () => replace(await setQuestionVerified(sourceId, item.id, !item.verified)),
                      'Could not update the question. Try again.',
                    )
                  }
                  aria-label={`${item.verified ? 'Unverify' : 'Verify'} "${item.question}"`}
                >
                  {item.verified ? 'Unverify' : 'Verify'}
                </button>
                {confirming === item.id ? (
                  <span role="group" aria-label={`Remove "${item.question}"`}>
                    <button
                      type="button"
                      className="button-small button-danger"
                      disabled={busy === item.id}
                      onClick={() =>
                        void run(
                          item.id,
                          async () => {
                            await deleteSavedQuestion(sourceId, item.id)
                            setConfirming(null)
                            setLoad({ kind: 'ready', items: items.filter((other) => other.id !== item.id) })
                          },
                          'Could not remove the question. Try again.',
                        )
                      }
                    >
                      Yes, remove
                    </button>{' '}
                    <button type="button" className="button-small button-ghost" onClick={() => setConfirming(null)}>
                      Cancel
                    </button>
                  </span>
                ) : (
                  <button
                    type="button"
                    className="button-small button-danger"
                    onClick={() => setConfirming(item.id)}
                    aria-label={`Remove "${item.question}"`}
                  >
                    Remove
                  </button>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </details>
  )
}

export default SavedQuestions
