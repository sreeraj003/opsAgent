import { act, fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import App from './App'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

describe('App', () => {
  it('shows the backend as online when health succeeds', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(jsonResponse({ status: 'ok', uptimeSeconds: 42 }))

    render(<App />)

    expect(screen.getByRole('status')).toHaveTextContent('Checking the backend')
    expect(await screen.findByText('Online')).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('Up for 42 seconds')
    expect(fetchMock).toHaveBeenCalledWith('/api/health', expect.any(Object))
  })

  it('shows an error and retries', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse({ error: 'x' }, 500))
      .mockResolvedValueOnce(jsonResponse({ status: 'ok', uptimeSeconds: 1 }))

    render(<App />)

    expect(await screen.findByText('Offline')).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('error (500)')

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    })

    expect(await screen.findByText('Online')).toBeInTheDocument()
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('shows a network error message', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('Failed to fetch'))

    render(<App />)

    expect(await screen.findByText('Could not reach the server.')).toBeInTheDocument()
  })
})
