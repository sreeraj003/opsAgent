import { act, fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import App from './App'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

const USER = { id: 'u1', email: 'admin@example.com' }
const AI_STATUS = () =>
  jsonResponse({ configured: true, provider: 'nvidia', model: 'nvidia/nemotron-3.5-lightning-30b-a3b' })

type Route = (init?: RequestInit) => Response | Promise<Response>

/** Mocks fetch with one handler (or a queue of handlers) per path. */
function mockApi(routes: Record<string, Route | Route[]>) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const path = String(input)
    const route = routes[path]
    if (!route) throw new Error(`Unexpected request to ${path}`)
    const handler = Array.isArray(route) ? (route.length > 1 ? route.shift()! : route[0]!) : route
    return handler(init)
  })
}

async function signIn(email = USER.email, password = 'correct horse battery') {
  const emailInput = await screen.findByLabelText('Email')
  fireEvent.change(emailInput, { target: { value: email } })
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: password } })
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))
  })
}

describe('App', () => {
  it('shows the login page when there is no session', async () => {
    mockApi({ '/api/auth/me': () => jsonResponse({ error: 'Not signed in' }, 401) })
    render(<App />)
    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeInTheDocument()
    expect(screen.getByLabelText('Email')).toHaveAttribute('autocomplete', 'username')
    expect(screen.getByLabelText('Password')).toHaveAttribute('type', 'password')
  })

  it('signs in and shows the dashboard', async () => {
    const fetchMock = mockApi({
      '/api/auth/me': () => jsonResponse({ error: 'Not signed in' }, 401),
      '/api/auth/login': () => jsonResponse({ user: USER }),
      '/api/health': () => jsonResponse({ status: 'ok', uptimeSeconds: 42 }),
      '/api/ai/status': AI_STATUS,
    })
    render(<App />)
    await signIn()

    expect(await screen.findByText('Online')).toBeInTheDocument()
    expect(screen.getByText(USER.email)).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Assistant' })).toBeInTheDocument()
    const loginCall = fetchMock.mock.calls.find(([url]) => url === '/api/auth/login')!
    expect(loginCall[1]).toMatchObject({ method: 'POST', credentials: 'include' })
    expect(JSON.parse(String(loginCall[1]!.body))).toEqual({
      email: USER.email,
      password: 'correct horse battery',
    })
  })

  it('shows an error and clears the password on bad credentials', async () => {
    mockApi({
      '/api/auth/me': () => jsonResponse({ error: 'Not signed in' }, 401),
      '/api/auth/login': () => jsonResponse({ error: 'Invalid email or password' }, 401),
    })
    render(<App />)
    await signIn(USER.email, 'wrong')

    expect(await screen.findByRole('alert')).toHaveTextContent('Incorrect email or password.')
    expect(screen.getByLabelText('Password')).toHaveValue('')
    expect(screen.getByLabelText('Email')).toHaveAttribute('aria-invalid', 'true')
  })

  it('tells the user when they are rate limited', async () => {
    mockApi({
      '/api/auth/me': () => jsonResponse({ error: 'Not signed in' }, 401),
      '/api/auth/login': () => jsonResponse({ error: 'Too many' }, 429),
    })
    render(<App />)
    await signIn()
    expect(await screen.findByRole('alert')).toHaveTextContent('Too many sign-in attempts')
  })

  it('restores an existing session and signs out', async () => {
    mockApi({
      '/api/auth/me': () => jsonResponse({ user: USER }),
      '/api/health': () => jsonResponse({ status: 'ok', uptimeSeconds: 1 }),
      '/api/ai/status': AI_STATUS,
      '/api/auth/logout': () => jsonResponse(null, 204),
    })
    render(<App />)
    expect(await screen.findByText(USER.email)).toBeInTheDocument()

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    })
    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeInTheDocument()
    expect(screen.getByText('You have been signed out.')).toBeInTheDocument()
  })

  it('stays signed in and explains when sign-out fails', async () => {
    mockApi({
      '/api/auth/me': () => jsonResponse({ user: USER }),
      '/api/health': () => jsonResponse({ status: 'ok', uptimeSeconds: 1 }),
      '/api/ai/status': AI_STATUS,
      '/api/auth/logout': () => Promise.reject(new TypeError('Failed to fetch')),
    })
    render(<App />)
    const button = await screen.findByRole('button', { name: 'Sign out' })
    await act(async () => {
      fireEvent.click(button)
    })
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not sign out')
    expect(screen.getByText(USER.email)).toBeInTheDocument()
  })

  it('shows an error with retry when the session check cannot reach the server', async () => {
    mockApi({
      '/api/auth/me': [
        () => Promise.reject(new TypeError('Failed to fetch')),
        () => jsonResponse({ error: 'Not signed in' }, 401),
      ],
    })
    render(<App />)
    expect(await screen.findByText('Could not reach the server.')).toBeInTheDocument()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    })
    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeInTheDocument()
  })

  it('shows the backend as offline and retries on the dashboard', async () => {
    mockApi({
      '/api/auth/me': () => jsonResponse({ user: USER }),
      '/api/ai/status': AI_STATUS,
      '/api/health': [
        () => jsonResponse({ error: 'x' }, 500),
        () => jsonResponse({ status: 'ok', uptimeSeconds: 1 }),
      ],
    })
    render(<App />)
    expect(await screen.findByText('Offline')).toBeInTheDocument()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    })
    expect(await screen.findByText('Online')).toBeInTheDocument()
  })
})
