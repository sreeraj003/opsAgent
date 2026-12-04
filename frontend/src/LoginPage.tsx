import { useId, useState, type FormEvent } from 'react'
import { login, type User } from './api/auth'
import { ApiError } from './api/client'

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
    <main className="container auth-page">
      <h1>OpsAgent</h1>
      <section aria-labelledby="login-heading" className="card">
        <h2 id="login-heading">Sign in</h2>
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
