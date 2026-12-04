import { useEffect, useRef, useState } from 'react'
import {
  deleteDataSource,
  describeError,
  testDataSource,
  type ConnectionTest,
  type DataSource,
} from '../api/dataSources'
import DataSourceForm from './DataSourceForm'
import type { DataSourcesState } from './useDataSources'

type Props = {
  state: DataSourcesState
  reload: () => void
}

type Editing = { kind: 'none' } | { kind: 'new' } | { kind: 'edit'; source: DataSource }

type TestState =
  | { kind: 'running' }
  | { kind: 'ok'; result: ConnectionTest }
  | { kind: 'error'; message: string }

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function describeTest(result: ConnectionTest): string {
  const rows =
    result.totalRows === null
      ? 'no row list found, the whole response is used'
      : `${result.totalRows} ${result.totalRows === 1 ? 'row' : 'rows'}`
  const cut =
    result.truncatedForAi && result.includedRows !== null
      ? `. Only the first ${result.includedRows} rows fit in the assistant's context.`
      : result.truncatedForAi
        ? ". The response is cut off to fit the assistant's context."
        : ''
  return `Connected: HTTP ${result.status}, ${rows}, ${formatBytes(result.bytes)} in ${result.latencyMs} ms${cut}`
}

function SettingsPage({ state, reload }: Props) {
  const [editing, setEditing] = useState<Editing>({ kind: 'none' })
  const [tests, setTests] = useState<Record<string, TestState>>({})
  const [confirmingDelete, setConfirmingDelete] = useState<string | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const addButtonRef = useRef<HTMLButtonElement>(null)
  const mounted = useRef(true)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  function closeForm(message?: string) {
    setEditing({ kind: 'none' })
    if (message) setNotice(message)
    // Return focus to a stable control after the form disappears.
    requestAnimationFrame(() => addButtonRef.current?.focus())
  }

  async function runTest(source: DataSource) {
    setTests((t) => ({ ...t, [source.id]: { kind: 'running' } }))
    try {
      const result = await testDataSource(source.id)
      if (mounted.current) setTests((t) => ({ ...t, [source.id]: { kind: 'ok', result } }))
    } catch (err) {
      if (!mounted.current) return
      setTests((t) => ({
        ...t,
        [source.id]: { kind: 'error', message: describeError(err, 'The connection test failed.') },
      }))
    }
  }

  async function confirmDelete(source: DataSource) {
    setDeleting(true)
    setActionError(null)
    try {
      await deleteDataSource(source.id)
      setNotice(`Deleted ${source.name}.`)
      setConfirmingDelete(null)
      reload()
    } catch (err) {
      setActionError(describeError(err, `Could not delete ${source.name}. Try again.`))
    } finally {
      setDeleting(false)
    }
  }

  const ready = state.kind === 'ready' ? state.data : null
  const atLimit = ready ? ready.dataSources.length >= ready.limits.maxSources : true

  return (
    <section className="settings" aria-labelledby="settings-heading">
      <h1 id="settings-heading" className="chat-title">
        Settings
      </h1>

      <section className="card settings-card" aria-labelledby="ds-heading">
        <h2 id="ds-heading">Data sources</h2>
        <p className="settings-intro">
          Connect a table through a GET API. Paste the table's schema so the assistant knows what
          each column means, then pick the source in the chat and ask questions in plain language.
          The assistant calls the endpoint when you ask and answers only from what it returns.
        </p>

        <div aria-live="polite">
          {notice && <p className="notice">{notice}</p>}
        </div>
        {actionError && (
          <p role="alert" className="form-error">
            {actionError}
          </p>
        )}

        {state.kind === 'loading' && <p role="status">Loading data sources…</p>}
        {state.kind === 'error' && (
          <div role="alert" className="chat-banner chat-banner-error">
            <span>{state.message}</span>
            <button type="button" onClick={reload}>
              Try again
            </button>
          </div>
        )}

        {ready && ready.dataSources.length === 0 && editing.kind === 'none' && (
          <p className="ds-empty">No data sources yet.</p>
        )}

        {ready && ready.dataSources.length > 0 && (
          <ul className="ds-list">
            {ready.dataSources.map((source) => {
              const test = tests[source.id]
              const isConfirming = confirmingDelete === source.id
              return (
                <li key={source.id} className="ds-item">
                  <div className="ds-item-head">
                    <div className="ds-item-title">
                      <h3>{source.name}</h3>
                      {source.description && <p className="ds-description">{source.description}</p>}
                      <p className="ds-url">
                        <span className="badge">GET</span> <code>{source.endpointUrl}</code>
                        {source.authHeaderName && (
                          <span className="badge" title="An auth header value is stored encrypted">
                            {source.authHeaderName} header saved
                          </span>
                        )}
                      </p>
                    </div>
                    <div className="ds-item-actions">
                      <button
                        type="button"
                        className="button-small"
                        onClick={() => void runTest(source)}
                        disabled={test?.kind === 'running'}
                        aria-label={`${test?.kind === 'running' ? 'Testing' : 'Test'} ${source.name}`}
                      >
                        {test?.kind === 'running' ? 'Testing…' : 'Test'}
                      </button>
                      <button
                        type="button"
                        className="button-small"
                        onClick={() => {
                          setNotice(null)
                          setEditing({ kind: 'edit', source })
                        }}
                        aria-label={`Edit ${source.name}`}
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        className="button-small button-danger"
                        onClick={() => setConfirmingDelete(source.id)}
                        aria-expanded={isConfirming}
                        aria-label={`Delete ${source.name}`}
                      >
                        Delete
                      </button>
                    </div>
                  </div>

                  {isConfirming && (
                    <div className="ds-confirm" role="group" aria-label={`Delete ${source.name}`}>
                      <span>Delete {source.name}? The chat can no longer use it.</span>
                      <button
                        type="button"
                        className="button-small button-danger"
                        onClick={() => void confirmDelete(source)}
                        disabled={deleting}
                      >
                        {deleting ? 'Deleting…' : 'Yes, delete'}
                      </button>
                      <button
                        type="button"
                        className="button-small button-ghost"
                        onClick={() => setConfirmingDelete(null)}
                        disabled={deleting}
                      >
                        Cancel
                      </button>
                    </div>
                  )}

                  <div aria-live="polite">
                    {test?.kind === 'ok' && (
                      <div className="ds-test ds-test-ok">
                        <p>{describeTest(test.result)}</p>
                        <details>
                          <summary>Sample of the data</summary>
                          <pre>{test.result.sample}</pre>
                        </details>
                      </div>
                    )}
                    {test?.kind === 'error' && (
                      <p className="form-error">Test failed: {test.message}</p>
                    )}
                  </div>

                  {editing.kind === 'edit' && editing.source.id === source.id && (
                    <DataSourceForm
                      source={source}
                      limits={ready.limits}
                      authHeadersEnabled={ready.authHeadersEnabled}
                      onSaved={(saved) => {
                        setTests(({ [saved.id]: _old, ...rest }) => rest)
                        reload()
                        closeForm(`Saved ${saved.name}.`)
                      }}
                      onCancel={() => closeForm()}
                    />
                  )}
                </li>
              )
            })}
          </ul>
        )}

        {ready && editing.kind === 'new' && (
          <DataSourceForm
            limits={ready.limits}
            authHeadersEnabled={ready.authHeadersEnabled}
            onSaved={(saved) => {
              reload()
              closeForm(`Added ${saved.name}. Test it, then pick it in the chat.`)
            }}
            onCancel={() => closeForm()}
          />
        )}

        {ready && editing.kind === 'none' && (
          <div className="ds-add">
            <button
              ref={addButtonRef}
              type="button"
              onClick={() => {
                setNotice(null)
                setEditing({ kind: 'new' })
              }}
              disabled={atLimit}
            >
              Add data source
            </button>
            {atLimit && (
              <p className="field-hint">
                You have reached the limit of {ready.limits.maxSources} data sources.
              </p>
            )}
          </div>
        )}
      </section>
    </section>
  )
}

export default SettingsPage
