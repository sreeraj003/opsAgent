import { useEffect, useRef, useState } from 'react'
import {
  deleteDataSource,
  describeError,
  DIALECT_LABELS,
  testSavedDataSource,
  type DataSource,
} from '../api/dataSources'
import DataSourceWizard from './DataSourceWizard'
import SavedQuestions from './SavedQuestions'
import TestResultView, { type TestState } from './TestResultView'
import type { DataSourcesState } from './useDataSources'

type Props = {
  state: DataSourcesState
  reload: () => void
}

type Editing = { kind: 'none' } | { kind: 'new' } | { kind: 'edit'; id: string }

function formatWhen(iso: string): string {
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString()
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

  function closeWizard(message?: string) {
    setEditing({ kind: 'none' })
    if (message) setNotice(message)
    // Return focus to a stable control after the wizard disappears.
    requestAnimationFrame(() => addButtonRef.current?.focus())
  }

  async function runTest(source: DataSource) {
    setTests((t) => ({ ...t, [source.id]: { kind: 'running' } }))
    try {
      const result = await testSavedDataSource(source.id)
      if (mounted.current) setTests((t) => ({ ...t, [source.id]: { kind: 'ok', result } }))
    } catch (err) {
      if (!mounted.current) return
      setTests((t) => ({
        ...t,
        [source.id]: { kind: 'error', message: describeError(err, 'The connection test failed.') },
      }))
    }
    if (mounted.current) reload()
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
          Connect your company's existing query API so you can ask questions about your data in plain language.
        </p>
        <ol className="how-it-works">
          <li>Enter the GET endpoint that runs SQL and returns rows as JSON.</li>
          <li>Import your schema export and choose the tables and columns the assistant may use.</li>
          <li>Pick the source in the chat and ask. The assistant writes a read-only query, checks it, sends it to your API and answers from the rows.</li>
        </ol>

        <div aria-live="polite">{notice && <p className="notice">{notice}</p>}</div>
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
          <p className="ds-empty">No data sources yet. Add one to start asking questions about your data.</p>
        )}

        {ready && ready.dataSources.length > 0 && (
          <ul className="ds-list">
            {ready.dataSources.map((source) => {
              const test = tests[source.id] ?? { kind: 'idle' }
              const isConfirming = confirmingDelete === source.id
              const isEditing = editing.kind === 'edit' && editing.id === source.id
              return (
                <li key={source.id} className="ds-item">
                  <div className="ds-item-head">
                    <div className="ds-item-title">
                      <h3>{source.name}</h3>
                      {source.description && <p className="ds-description">{source.description}</p>}
                      <p className="ds-url">
                        <span className="badge">GET</span> <code>{source.endpointUrl}</code>
                      </p>
                      <p className="ds-meta">
                        <span className="badge">{DIALECT_LABELS[source.sqlDialect]}</span>
                        <span className="badge">
                          {source.enabledTableCount} of {source.tableCount} tables on
                        </span>
                        {source.authHeaderName && (
                          <span className="badge" title="Stored encrypted; never shown">
                            {source.authHeaderName} saved
                          </span>
                        )}
                        {source.lastTest ? (
                          <span className={`badge ${source.lastTest.ok ? 'badge-ok' : 'badge-error'}`}>
                            {source.lastTest.ok ? 'Test passed' : 'Test failed'} {formatWhen(source.lastTest.at)}
                          </span>
                        ) : (
                          <span className="badge">Not tested</span>
                        )}
                      </p>
                      {source.tableCount === 0 && (
                        <p className="field-hint">Edit this source and import its schema before using it in the chat.</p>
                      )}
                    </div>
                    <div className="ds-item-actions">
                      <button
                        type="button"
                        className="button-small"
                        onClick={() => void runTest(source)}
                        disabled={test.kind === 'running'}
                        aria-label={`${test.kind === 'running' ? 'Testing' : 'Test'} ${source.name}`}
                      >
                        {test.kind === 'running' ? 'Testing…' : 'Test'}
                      </button>
                      <button
                        type="button"
                        className="button-small"
                        onClick={() => {
                          setNotice(null)
                          setEditing({ kind: 'edit', id: source.id })
                        }}
                        disabled={editing.kind !== 'none'}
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
                      <span>Delete {source.name}? Its saved credentials and table list are removed.</span>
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

                  <TestResultView state={test} />

                  {source.tableCount > 0 && <SavedQuestions sourceId={source.id} sourceName={source.name} />}

                  {isEditing && (
                    <DataSourceWizard
                      list={ready}
                      sourceId={source.id}
                      onSaved={(saved) => {
                        setTests(({ [saved.id]: _old, ...rest }) => rest)
                        reload()
                        closeWizard(`Saved ${saved.name}.`)
                      }}
                      onCancel={() => closeWizard()}
                    />
                  )}
                </li>
              )
            })}
          </ul>
        )}

        {ready && editing.kind === 'new' && (
          <DataSourceWizard
            list={ready}
            onSaved={(saved) => {
              reload()
              closeWizard(`Added ${saved.name}. Pick it in the chat to ask questions.`)
            }}
            onCancel={() => closeWizard()}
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
              <p className="field-hint">You have reached the limit of {ready.limits.maxSources} data sources.</p>
            )}
          </div>
        )}
      </section>
    </section>
  )
}

export default SettingsPage
