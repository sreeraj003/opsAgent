import { useCallback, useEffect, useState } from 'react'
import { fetchCurrentUser, logout, type User } from '../api/auth'
import { ApiError } from '../api/client'

export type AuthState =
  | { kind: 'loading' }
  | { kind: 'signedOut'; notice?: string }
  | { kind: 'signedIn'; user: User }
  | { kind: 'error'; message: string }

/** Checks the session on mount and exposes sign-in/sign-out transitions. */
export function useAuth() {
  const [state, setState] = useState<AuthState>({ kind: 'loading' })
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    fetchCurrentUser(controller.signal)
      .then((user) => setState(user ? { kind: 'signedIn', user } : { kind: 'signedOut' }))
      .catch((err: unknown) => {
        if (controller.signal.aborted) return
        const message = err instanceof ApiError ? err.message : 'Something went wrong.'
        setState({ kind: 'error', message })
      })
    return () => controller.abort()
  }, [attempt])

  const retry = useCallback(() => {
    setState({ kind: 'loading' })
    setAttempt((n) => n + 1)
  }, [])

  const signedIn = useCallback((user: User) => setState({ kind: 'signedIn', user }), [])

  const signOut = useCallback(async () => {
    try {
      await logout()
      setState({ kind: 'signedOut', notice: 'You have been signed out.' })
    } catch {
      // The server may still hold the session, so do not pretend otherwise.
      throw new ApiError('Could not sign out. Check your connection and try again.')
    }
  }, [])

  return { state, retry, signedIn, signOut }
}
