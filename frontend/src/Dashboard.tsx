import { useState } from 'react'
import type { User } from './api/auth'
import { ApiError } from './api/client'
import BrandMark from './BrandMark'
import ChatPanel from './chat/ChatPanel'
import SettingsPage from './settings/SettingsPage'
import { useDataSources } from './settings/useDataSources'
import { useHealth } from './useHealth'

type View = 'assistant' | 'settings'

type Props = {
  user: User
  onSignOut: () => Promise<void>
}

function Dashboard({ user, onSignOut }: Props) {
  const { state, retry } = useHealth()
  const [signingOut, setSigningOut] = useState(false)
  const [signOutError, setSignOutError] = useState<string | null>(null)
  const [view, setView] = useState<View>('assistant')
  const dataSources = useDataSources()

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
        <nav className="topbar-nav" aria-label="Main">
          <button
            type="button"
            className="nav-tab"
            aria-current={view === 'assistant' ? 'page' : undefined}
            onClick={() => setView('assistant')}
          >
            Assistant
          </button>
          <button
            type="button"
            className="nav-tab"
            aria-current={view === 'settings' ? 'page' : undefined}
            onClick={() => setView('settings')}
          >
            Settings
          </button>
        </nav>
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
        {/* The chat stays mounted while Settings is open, so the conversation survives. */}
        <div className="view" hidden={view !== 'assistant'}>
          <ChatPanel
            dataSources={dataSources.state.kind === 'ready' ? dataSources.state.data.dataSources : []}
            onManageDataSources={() => setView('settings')}
          />
        </div>
        {view === 'settings' && (
          <div className="view">
            <SettingsPage state={dataSources.state} reload={dataSources.reload} />
          </div>
        )}
      </main>
    </div>
  )
}

export default Dashboard
