import { useState } from 'react'
import type { User } from './api/auth'
import { ApiError } from './api/client'
import BrandMark from './BrandMark'
import ChatPanel from './chat/ChatPanel'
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
    <div className="app-shell">
      <header className="topbar">
        <span className="topbar-title">
          <BrandMark />
          OpsAgent
        </span>
        <div className="topbar-status" role="status" aria-live="polite">
          <span className="visually-hidden">Backend status: </span>
          {state.kind === 'loading' && <span className="badge">Checking…</span>}
          {state.kind === 'success' && (
            <span className="badge badge-ok" title={`Up for ${state.data.uptimeSeconds} seconds`}>
              Online
            </span>
          )}
          {state.kind === 'error' && (
            <>
              <span className="badge badge-error" title={state.message}>
                Offline
              </span>
              <button type="button" className="button-small" onClick={retry}>
                Try again
              </button>
            </>
          )}
        </div>
        <div className="topbar-user">
          <span className="topbar-email">
            <span className="visually-hidden">Signed in as </span>
            <strong>{user.email}</strong>
          </span>
          <button type="button" className="button-small" onClick={handleSignOut} disabled={signingOut}>
            {signingOut ? 'Signing out…' : 'Sign out'}
          </button>
        </div>
      </header>
      <main className="chat-container">
        {signOutError && (
          <p role="alert" className="form-error">
            {signOutError}
          </p>
        )}
        <ChatPanel />
      </main>
    </div>
  )
}

export default Dashboard
