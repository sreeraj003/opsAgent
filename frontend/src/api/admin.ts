import { requestJson } from './client'

/** Counts and timings of AI calls and data questions; never their content. */
export type Metrics = {
  startedAt: string
  uptimeSeconds: number
  windowSize: number
  recent: {
    questions: number
    answerRate: number | null
    blockedRate: number | null
    noQueryRate: number | null
    failedRate: number | null
    p50Ms: number | null
    p95Ms: number | null
    aiCalls: number
    aiCallsPerQuestion: number | null
    cutOffRate: number | null
    aiErrorRate: number | null
    byPurpose: Record<string, { calls: number; p50Ms: number | null; p95Ms: number | null; errors: number }>
    byProvider: Record<string, number>
  }
  totals: {
    questions: Record<string, number>
    queryOrigin: Record<string, number>
    answerOrigin: Record<string, number>
    aiCalls: number
    aiErrors: Record<string, number>
    cutOff: number
    failovers: number
    tokens: { prompt: number; completion: number }
    feedback: { up: number; down: number }
  }
  alerts: string[]
}

/** Whether the signed-in user may open the metrics view (ADMIN_EMAILS on the server). */
export async function fetchIsAdmin(signal?: AbortSignal): Promise<boolean> {
  const { isAdmin } = await requestJson<{ isAdmin?: boolean }>('/api/auth/me', { signal })
  return isAdmin === true
}

export function fetchMetrics(signal?: AbortSignal): Promise<Metrics> {
  return requestJson<Metrics>('/api/admin/metrics', { signal })
}
