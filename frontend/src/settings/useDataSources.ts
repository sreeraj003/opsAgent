import { useCallback, useEffect, useState } from 'react'
import { describeError, listDataSources, type DataSourceList } from '../api/dataSources'

export type DataSourcesState =
  | { kind: 'loading' }
  | { kind: 'ready'; data: DataSourceList }
  | { kind: 'error'; message: string }

/**
 * Loads the signed-in user's data sources. Shared by Settings (which edits
 * them) and the chat (which offers them as answer sources).
 */
export function useDataSources() {
  const [state, setState] = useState<DataSourcesState>({ kind: 'loading' })
  const [version, setVersion] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    listDataSources(controller.signal)
      .then((data) => setState({ kind: 'ready', data }))
      .catch((err: unknown) => {
        if (controller.signal.aborted) return
        setState({ kind: 'error', message: describeError(err, 'Could not load data sources.') })
      })
    return () => controller.abort()
  }, [version])

  /** Re-fetches without blanking the current list. */
  const reload = useCallback(() => setVersion((n) => n + 1), [])

  return { state, reload }
}
