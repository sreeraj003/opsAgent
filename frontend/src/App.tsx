import { useHealth } from './useHealth'

function App() {
  const { state, retry } = useHealth()

  return (
    <main className="container">
      <h1>OpsAgent</h1>
      <section aria-labelledby="backend-status-heading" className="card">
        <h2 id="backend-status-heading">Backend status</h2>
        <div role="status" aria-live="polite">
          {state.kind === 'loading' && <p>Checking the backend…</p>}
          {state.kind === 'success' && (
            <p>
              <span className="badge badge-ok">Online</span> Up for {state.data.uptimeSeconds}{' '}
              seconds.
            </p>
          )}
          {state.kind === 'error' && (
            <p>
              <span className="badge badge-error">Offline</span> {state.message}
            </p>
          )}
        </div>
        {state.kind === 'error' && (
          <button type="button" onClick={retry}>
            Try again
          </button>
        )}
      </section>
    </main>
  )
}

export default App
