import { ApiError, requestJson } from './client'

export type User = {
  id: string
  email: string
}

/** Returns the signed-in user, or null when there is no valid session. */
export async function fetchCurrentUser(signal?: AbortSignal): Promise<User | null> {
  try {
    const { user } = await requestJson<{ user: User }>('/api/auth/me', { signal })
    return user
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) return null
    throw err
  }
}

/** Signs in. Throws ApiError with a message suitable for the login form. */
export async function login(email: string, password: string): Promise<User> {
  try {
    const { user } = await requestJson<{ user: User }>('/api/auth/login', {
      method: 'POST',
      body: { email, password },
    })
    return user
  } catch (err) {
    if (err instanceof ApiError) {
      if (err.status === 400 || err.status === 401) {
        throw new ApiError('Incorrect email or password.', err.status)
      }
      if (err.status === 429) {
        throw new ApiError('Too many sign-in attempts. Wait a few minutes and try again.', 429)
      }
    }
    throw err
  }
}

export function logout(): Promise<void> {
  return requestJson<void>('/api/auth/logout', { method: 'POST' })
}
