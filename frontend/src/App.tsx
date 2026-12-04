import Dashboard from './Dashboard'
import LoginPage from './LoginPage'
import { useAuth } from './auth/useAuth'

function App() {
  const { state, retry, signedIn, signOut } = useAuth()

  if (state.kind === 'loading') {
    return (
      <main className="container">
        <p role="status">Loading…</p>
      </main>
    )
  }

  if (state.kind === 'error') {
    return (
      <main className="container">
        <h1>OpsAgent</h1>
        <p role="alert">{state.message}</p>
        <button type="button" onClick={retry}>
          Try again
        </button>
      </main>
    )
  }

  if (state.kind === 'signedOut') {
    return <LoginPage onSignedIn={signedIn} notice={state.notice} />
  }

  return <Dashboard user={state.user} onSignOut={signOut} />
}

export default App
