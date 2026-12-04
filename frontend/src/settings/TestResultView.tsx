import type { ConnectionTest } from '../api/dataSources'
import ResultTable from '../components/ResultTable'

export type TestState =
  | { kind: 'idle' }
  | { kind: 'running' }
  | { kind: 'ok'; result: ConnectionTest }
  | { kind: 'error'; message: string }

/** Plain-language hint for the usual causes of a failed test. */
function hintFor(message: string): string | null {
  if (/credentials|HTTP 401|HTTP 403/i.test(message)) return 'Check the auth header and secret parameters.'
  if (/not found|HTTP 404/i.test(message)) return 'Check the endpoint URL path.'
  if (/HTTP 400|rejected the request/i.test(message)) {
    return 'The server did not accept the query. Check the SQL parameter name and the SQL dialect.'
  }
  if (/private|internal address/i.test(message)) {
    return 'Local and private addresses are blocked unless DATA_SOURCE_ALLOW_PRIVATE_HOSTS=true is set on the server.'
  }
  if (/in time/i.test(message)) return 'The server is slow; raise the timeout under Advanced.'
  if (/no rows|valid JSON/i.test(message)) return 'The endpoint must answer with JSON rows, e.g. [{...}] or { "rows": [...] }.'
  return null
}

function TestResultView({ state }: { state: TestState }) {
  return (
    <div aria-live="polite">
      {state.kind === 'running' && <p role="status">Calling the endpoint…</p>}
      {state.kind === 'ok' && (
        <div className="ds-test ds-test-ok">
          <p>
            <strong>Connected.</strong> HTTP {state.result.status}, {state.result.rowCount}{' '}
            {state.result.rowCount === 1 ? 'row' : 'rows'} in {state.result.latencyMs} ms
            {state.result.attempts > 1 ? ` after ${state.result.attempts} attempts` : ''}.
          </p>
          <details>
            <summary>What was sent and received</summary>
            <p className="field-hint">Query sent:</p>
            <pre>{state.result.sql}</pre>
            <ResultTable columns={state.result.columns} rows={state.result.rows} caption="Test result rows" />
          </details>
        </div>
      )}
      {state.kind === 'error' && (
        <div className="form-error">
          <p>
            <strong>Test failed:</strong> {state.message}
          </p>
          {hintFor(state.message) && <p>{hintFor(state.message)}</p>}
        </div>
      )}
    </div>
  )
}

export default TestResultView
