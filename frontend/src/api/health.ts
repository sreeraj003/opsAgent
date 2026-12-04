import { getJson } from './client'

export type HealthResponse = {
  status: 'ok'
  uptimeSeconds: number
}

export function fetchHealth(signal?: AbortSignal): Promise<HealthResponse> {
  return getJson<HealthResponse>('/api/health', signal)
}
