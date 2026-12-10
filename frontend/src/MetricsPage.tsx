import { useEffect, useState } from 'react'
import { fetchMetrics, type Metrics } from './api/admin'
import { describeError } from './api/dataSources'

type State = { kind: 'loading' } | { kind: 'ready'; data: Metrics; at: Date } | { kind: 'error'; message: string }

const percent = (value: number | null) => (value === null ? 'n/a' : `${Math.round(value * 100)}%`)
const seconds = (ms: number | null) => (ms === null ? 'n/a' : `${(ms / 1000).toFixed(1)} s`)
const REFRESH_MS = 30_000

/**
 * AI health for operators: answer rate, speed, cut-off and blocked rates,
 * alerts and per-step timings. Counts only; refreshes every 30 seconds.
 */
function MetricsPage() {
  const [state, setState] = useState<State>({ kind: 'loading' })
  const [tick, setTick] = useState(0)

  // Reloads on mount, on Refresh and every 30 seconds.
  useEffect(() => {
    const controller = new AbortController()
    fetchMetrics(controller.signal)
      .then((data) => setState({ kind: 'ready', data, at: new Date() }))
      .catch((err: unknown) => {
        if (!controller.signal.aborted) setState({ kind: 'error', message: describeError(err, 'Could not load the metrics.') })
      })
    return () => controller.abort()
  }, [tick])

  useEffect(() => {
    const timer = setInterval(() => setTick((n) => n + 1), REFRESH_MS)
    return () => clearInterval(timer)
  }, [])

  return (
    <section className="settings" aria-labelledby="metrics-heading">
      <h1 id="metrics-heading">AI metrics</h1>
      <p>
        <button type="button" className="button-small" onClick={() => setTick((n) => n + 1)}>
          Refresh
        </button>
      </p>
      {state.kind === 'loading' && <p role="status">Loading…</p>}
      {state.kind === 'error' && (
        <p role="alert" className="form-error">
          {state.message}
        </p>
      )}
      {state.kind === 'ready' && <MetricsView data={state.data} at={state.at} />}
    </section>
  )
}

function MetricsView({ data, at }: { data: Metrics; at: Date }) {
  const { recent, totals } = data
  const tiles: [string, string][] = [
    ['Answer rate', percent(recent.answerRate)],
    ['95% answered within', seconds(recent.p95Ms)],
    ['Median time', seconds(recent.p50Ms)],
    ['Blocked by the safety check', percent(recent.blockedRate)],
    ['AI replies cut off', percent(recent.cutOffRate)],
    ['AI calls failing', percent(recent.aiErrorRate)],
    ['AI calls per question', recent.aiCallsPerQuestion === null ? 'n/a' : String(recent.aiCallsPerQuestion)],
    ['Ratings', `${totals.feedback.up} up, ${totals.feedback.down} down`],
  ]
  return (
    <>
      <p className="field-hint">
        Last {recent.questions} questions and {recent.aiCalls} AI calls (up to {data.windowSize} each) since the server
        started {new Date(data.startedAt).toLocaleString()}. Updated {at.toLocaleTimeString()}.
      </p>
      {data.alerts.length > 0 ? (
        <div role="alert" className="chat-banner chat-banner-error">
          <ul>
            {data.alerts.map((alert) => (
              <li key={alert}>{alert}</li>
            ))}
          </ul>
        </div>
      ) : (
        <p className="badge badge-ok">No alerts</p>
      )}
      <dl className="metrics-tiles">
        {tiles.map(([label, value]) => (
          <div key={label} className="metrics-tile">
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      <table className="result-table">
        <caption>AI calls by step (recent)</caption>
        <thead>
          <tr>
            <th scope="col">Step</th>
            <th scope="col">Calls</th>
            <th scope="col">Median</th>
            <th scope="col">95%</th>
            <th scope="col">Errors</th>
          </tr>
        </thead>
        <tbody>
          {Object.entries(recent.byPurpose).map(([purpose, row]) => (
            <tr key={purpose}>
              <th scope="row">{purpose}</th>
              <td>{row.calls}</td>
              <td>{seconds(row.p50Ms)}</td>
              <td>{seconds(row.p95Ms)}</td>
              <td>{row.errors}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="field-hint">
        Since start: {totals.aiCalls} AI calls, {totals.failovers} failovers, {totals.cutOff} cut off,{' '}
        {totals.tokens.prompt + totals.tokens.completion} tokens. Answered by:{' '}
        {Object.entries(recent.byProvider)
          .map(([provider, count]) => `${provider} (${count})`)
          .join(', ') || 'none yet'}
        .
      </p>
    </>
  )
}

export default MetricsPage
