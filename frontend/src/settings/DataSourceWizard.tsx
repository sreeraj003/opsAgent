import { useEffect, useRef, useState } from 'react'
import {
  createDataSource,
  describeError,
  DIALECT_LABELS,
  getDataSource,
  testConnection,
  updateDataSource,
  type DataSource,
  type DataSourceList,
} from '../api/dataSources'
import ConnectionStep from './ConnectionStep'
import { connectionPayload, draftFrom, emptyDraft, sourcePayload, type Draft } from './draft'
import TablesStep from './TablesStep'
import type { TestState } from './TestResultView'

type Props = {
  list: DataSourceList
  /** Set to edit an existing source; omit to add a new one. */
  sourceId?: string
  onSaved: (saved: DataSource) => void
  onCancel: () => void
}

const STEPS = ['Connection', 'Tables', 'Review'] as const

type Load = { kind: 'loading' } | { kind: 'ready' } | { kind: 'error'; message: string }

/** Three-step form: connection details, schema import and table choice, review and save. */
function DataSourceWizard({ list, sourceId, onSaved, onCancel }: Props) {
  const [draft, setDraft] = useState<Draft>(() => emptyDraft(list))
  const [load, setLoad] = useState<Load>(sourceId ? { kind: 'loading' } : { kind: 'ready' })
  const [step, setStep] = useState(0)
  const [test, setTest] = useState<TestState>({ kind: 'idle' })
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const headingRef = useRef<HTMLHeadingElement>(null)
  const mounted = useRef(true)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  useEffect(() => {
    if (!sourceId) return
    const controller = new AbortController()
    getDataSource(sourceId, controller.signal)
      .then((detail) => {
        setDraft(draftFrom(detail))
        setLoad({ kind: 'ready' })
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return
        setLoad({ kind: 'error', message: describeError(err, 'Could not load this data source.') })
      })
    return () => controller.abort()
  }, [sourceId])

  // Move focus to the step heading so keyboard and screen reader users follow along.
  useEffect(() => {
    headingRef.current?.focus()
  }, [step])

  const change = (patch: Partial<Draft>) => {
    setDraft((d) => ({ ...d, ...patch }))
    setError(null)
    // Any connection change makes an earlier test result stale.
    if (!('tables' in patch) && !('name' in patch) && !('description' in patch)) setTest({ kind: 'idle' })
  }

  async function runTest() {
    let payload
    try {
      payload = connectionPayload(draft)
    } catch (err) {
      setTest({ kind: 'error', message: (err as Error).message })
      return
    }
    setTest({ kind: 'running' })
    try {
      const probeTable = draft.tables.find((t) => t.enabled)
      const result = await testConnection({ ...payload, ...(sourceId ? { id: sourceId } : {}), probeTable })
      if (mounted.current) setTest({ kind: 'ok', result })
    } catch (err) {
      if (mounted.current) setTest({ kind: 'error', message: describeError(err, 'The connection test failed.') })
    }
  }

  function next() {
    try {
      if (step === 0) sourcePayload(draft)
      if (step === 1 && !draft.tables.some((t) => t.enabled)) {
        throw new Error('Import a schema and turn on at least one table.')
      }
      setError(null)
      setStep((s) => s + 1)
    } catch (err) {
      setError((err as Error).message)
    }
  }

  async function save() {
    setError(null)
    let payload
    try {
      payload = sourcePayload(draft)
      if (!payload.tables.some((t) => t.enabled)) throw new Error('Turn on at least one table.')
    } catch (err) {
      setError((err as Error).message)
      return
    }
    setSaving(true)
    try {
      const saved = sourceId ? await updateDataSource(sourceId, payload) : await createDataSource(payload)
      if (mounted.current) onSaved(saved)
    } catch (err) {
      if (mounted.current) setError(describeError(err, 'Could not save the data source. Try again.'))
    } finally {
      if (mounted.current) setSaving(false)
    }
  }

  const title = sourceId ? 'Edit data source' : 'Add data source'

  if (load.kind !== 'ready') {
    return (
      <section className="ds-form" aria-label={title}>
        {load.kind === 'loading' ? (
          <p role="status">Loading…</p>
        ) : (
          <>
            <p role="alert" className="form-error">
              {load.message}
            </p>
            <button type="button" className="button-small button-ghost" onClick={onCancel}>
              Close
            </button>
          </>
        )}
      </section>
    )
  }

  const enabled = draft.tables.filter((t) => t.enabled)
  const hiddenColumns = enabled.reduce((n, t) => n + t.columns.filter((c) => c.hidden).length, 0)

  return (
    <section className="ds-form" aria-labelledby="wizard-heading">
      <ol className="wizard-steps" aria-label="Steps">
        {STEPS.map((label, i) => (
          <li key={label} aria-current={i === step ? 'step' : undefined} className={i < step ? 'done' : undefined}>
            <span className="wizard-step-number" aria-hidden="true">
              {i + 1}
            </span>
            {label}
          </li>
        ))}
      </ol>
      <h3 id="wizard-heading" ref={headingRef} tabIndex={-1}>
        {title}: {STEPS[step]}
      </h3>

      {step === 0 && <ConnectionStep draft={draft} list={list} onChange={change} test={test} onTest={() => void runTest()} />}
      {step === 1 && (
        <TablesStep
          tables={draft.tables}
          maxImportBytes={list.limits.schemaImportBytes}
          onChange={(tables) => change({ tables })}
        />
      )}
      {step === 2 && (
        <div className="wizard-step">
          <dl className="review-list">
            <dt>Name</dt>
            <dd>{draft.name.trim()}</dd>
            <dt>Endpoint</dt>
            <dd>
              <code>GET {draft.endpointUrl.trim()}</code> with the SQL in <code>{draft.sqlParam.trim()}</code>
            </dd>
            <dt>Dialect</dt>
            <dd>{DIALECT_LABELS[draft.sqlDialect]}</dd>
            <dt>Authentication</dt>
            <dd>
              {draft.removeAuth || (!draft.authStored && !draft.authValue.trim())
                ? 'None'
                : `${draft.authName.trim()} header (stored encrypted)`}
              {draft.extraHeaders.length + draft.secretQuery.length > 0 &&
                `, plus ${draft.extraHeaders.length + draft.secretQuery.length} more secret values`}
            </dd>
            <dt>Tables the assistant may use</dt>
            <dd>
              {enabled.length} of {draft.tables.length}
              {hiddenColumns ? `, with ${hiddenColumns} hidden columns` : ''}
              <span className="review-tables">{enabled.map((t) => t.name).join(', ')}</span>
            </dd>
            <dt>Safety limits</dt>
            <dd>
              Read-only SELECT only, at most {draft.maxRows} rows, {draft.maxRequestsPerMinute} requests a minute,
              results cached for {draft.cacheTtlSeconds} seconds.
            </dd>
          </dl>
          <p className="field-hint">
            Every query the assistant writes is checked before it is sent: one SELECT statement, only the tables
            and columns above, and a row limit. Anything else is refused.
          </p>
        </div>
      )}

      {error && (
        <p role="alert" className="form-error">
          {error}
        </p>
      )}

      <div className="ds-actions wizard-nav">
        <button type="button" className="button-ghost" onClick={onCancel} disabled={saving}>
          Cancel
        </button>
        {step > 0 && (
          <button
            type="button"
            className="button-ghost"
            onClick={() => {
              setError(null)
              setStep((s) => s - 1)
            }}
            disabled={saving}
          >
            Back
          </button>
        )}
        {step < STEPS.length - 1 ? (
          <button type="button" onClick={next}>
            Next
          </button>
        ) : (
          <button type="button" onClick={() => void save()} disabled={saving}>
            {saving ? 'Saving…' : sourceId ? 'Save changes' : 'Save data source'}
          </button>
        )}
      </div>
    </section>
  )
}

export default DataSourceWizard
