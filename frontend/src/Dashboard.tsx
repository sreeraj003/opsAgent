import { useState } from 'react'
import type { User } from './api/auth'
import { ApiError } from './api/client'
import { useHealth } from './useHealth'

type Props = {
  user: User
  onSignOut: () => Promise<void>
}

function Dashboard({ user, onSignOut }: Props) {
  const { state, retry } = useHealth()
  const [signingOut, setSigningOut] = useState(false)
  const [signOutError, setSignOutError] = useState<string | null>(null)

  async function handleSignOut() {
    setSigningOut(true)
    setSignOutError(null)
    try {
      await onSignOut()
    } catch (err) {
      setSignOutError(err instanceof ApiError ? err.message : 'Could not sign out.')
      setSigningOut(false)
    }
  }

  return (
    <>
      <header className="topbar">
        <span className="topbar-title">OpsAgent</span>
        <div className="topbar-user">
          <span>
            Signed in as <strong>{user.email}</strong>
          </span>
          <button type="button" onClick={handleSignOut} disabled={signingOut}>
            {signingOut ? 'Signing out…' : 'Sign out'}
          </button>
        </div>
      </header>
      <main className="container">
        {signOutError && (
          <p role="alert" className="form-error">
            {signOutError}
          </p>
        )}
        <h1>Dashboard</h1>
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
    </>
  )
}

export default Dashboard
