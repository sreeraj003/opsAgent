import { useId, useState, type FormEvent } from 'react'
import { login, type User } from './api/auth'
import { ApiError } from './api/client'
import BrandMark from './BrandMark'

type Props = {
  onSignedIn: (user: User) => void
  notice?: string
}

function LoginPage({ onSignedIn, notice }: Props) {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const errorId = useId()

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (submitting) return
    setError(null)
    setSubmitting(true)
    try {
      const user = await login(email.trim(), password)
      onSignedIn(user)
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Something went wrong. Try again.')
      setPassword('')
      setSubmitting(false)
    }
  }

  return (
    <main className="auth-page">
      <div className="auth-backdrop" aria-hidden="true">
        <span className="auth-glow auth-glow-a" />
        <span className="auth-glow auth-glow-b" />
      </div>
      <section className="auth-hero" aria-labelledby="app-title">
        <div className="agent-core" aria-hidden="true">
          <span className="agent-ring agent-ring-outer" />
          <span className="agent-ring agent-ring-inner" />
          <span className="agent-core-dot" />
        </div>
        <h1 id="app-title" className="auth-title">
          <BrandMark size={36} />
          OpsAgent
        </h1>
        <p className="auth-tagline">Your AI operations agent. Talk to it, or type.</p>
        <ul className="auth-features">
          <li>Voice-first chat</li>
          <li>Text mode any time</li>
          <li>Private, signed-in sessions</li>
        </ul>
      </section>
      <section aria-labelledby="login-heading" className="card auth-card">
        <h2 id="login-heading">Sign in</h2>
        <p className="auth-card-intro">Sign in to start a conversation with your agent.</p>
        {notice && !error && (
          <p role="status" className="notice">
            {notice}
          </p>
        )}
        <form onSubmit={handleSubmit} aria-describedby={error ? errorId : undefined}>
          <div className="field">
            <label htmlFor="login-email">Email</label>
            <input
              id="login-email"
              name="email"
              type="email"
              autoComplete="username"
              required
              maxLength={254}
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              aria-invalid={error ? true : undefined}
              disabled={submitting}
            />
          </div>
          <div className="field">
            <label htmlFor="login-password">Password</label>
            <input
              id="login-password"
              name="password"
              type="password"
              autoComplete="current-password"
              required
              maxLength={128}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              aria-invalid={error ? true : undefined}
              disabled={submitting}
            />
          </div>
          {error && (
            <p id={errorId} role="alert" className="form-error">
              {error}
            </p>
          )}
          <button type="submit" className="button-primary" disabled={submitting}>
            {submitting ? 'Signing in…' : 'Sign in'}
          </button>
        </form>
      </section>
    </main>
  )
}

export default LoginPage
