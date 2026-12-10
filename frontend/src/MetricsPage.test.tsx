import { render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import MetricsPage from './MetricsPage'

afterEach(() => vi.restoreAllMocks())

describe('MetricsPage', () => {
  it('shows rates, timings and alerts', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          startedAt: '2026-12-10T09:00:00.000Z',
          uptimeSeconds: 60,
          windowSize: 500,
          recent: {
            questions: 12,
            answerRate: 0.5,
            blockedRate: 0.25,
            noQueryRate: 0.25,
            failedRate: 0,
            p50Ms: 2_000,
            p95Ms: 9_500,
            aiCalls: 20,
            aiCallsPerQuestion: 1.67,
            cutOffRate: 0.05,
            aiErrorRate: 0,
            byPurpose: { sql: { calls: 12, p50Ms: 1_500, p95Ms: 4_000, errors: 0 } },
            byProvider: { 'xai/grok-4.7': 20 },
          },
          totals: {
            questions: {},
            queryOrigin: {},
            answerOrigin: {},
            aiCalls: 20,
            aiErrors: {},
            cutOff: 1,
            failovers: 0,
            tokens: { prompt: 100, completion: 50 },
            feedback: { up: 3, down: 1 },
          },
          alerts: ['Answer rate is 50% (below 70%)'],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    )
    render(<MetricsPage />)
    expect(await screen.findByRole('alert')).toHaveTextContent('Answer rate is 50% (below 70%)')
    expect(screen.getByText('Answer rate').nextSibling).toHaveTextContent('50%')
    expect(screen.getByText('95% answered within').nextSibling).toHaveTextContent('9.5 s')
    expect(screen.getByText('Ratings').nextSibling).toHaveTextContent('3 up, 1 down')
    expect(screen.getByRole('rowheader', { name: 'sql' })).toBeInTheDocument()
    expect(screen.getByText(/xai\/grok-4.7 \(20\)/)).toBeInTheDocument()
  })
})
