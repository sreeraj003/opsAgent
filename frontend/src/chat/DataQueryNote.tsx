import { useState } from 'react'
import { sendFeedback, type DataSourceUsage } from '../api/ai'
import { describeError, setQuestionVerified } from '../api/dataSources'
import ResultTable from '../components/ResultTable'

/** Says when a stored query or answer was reused, so the user knows nothing was guessed anew. */
function originNote(usage: DataSourceUsage): string | null {
  const { queryOrigin, answerOrigin } = usage.query
  const parts: string[] = []
  if (queryOrigin === 'verified') parts.push('Used your verified query for this question')
  else if (queryOrigin === 'cache') parts.push('Reused the query from earlier')
  if (answerOrigin === 'template') parts.push('answered directly from the result')
  else if (answerOrigin === 'cache') parts.push('same answer as before for unchanged data')
  if (parts.length === 0) return null
  const text = parts.join('; ')
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}.`
}

/** Thumbs up/down: the rated question joins the source's regression set. */
function RateAnswer({ usage }: { usage: DataSourceUsage }) {
  const [state, setState] = useState<
    { kind: 'idle' | 'saving' } | { kind: 'done'; rating: 'up' | 'down' } | { kind: 'error'; message: string }
  >({ kind: 'idle' })
  const { sourceId, question } = usage
  if (!sourceId || !question) return null
  if (state.kind === 'done') {
    return (
      <p className="field-hint" role="status">
        Thanks. {state.rating === 'up' ? 'Marked as a good answer.' : 'Marked as a wrong answer.'}
      </p>
    )
  }
  const rate = async (rating: 'up' | 'down') => {
    setState({ kind: 'saving' })
    try {
      await sendFeedback({
        dataSourceId: sourceId,
        question,
        sql: usage.query.sql,
        ...(usage.query.interpretation ? { interpretation: usage.query.interpretation } : {}),
        rating,
      })
      setState({ kind: 'done', rating })
    } catch (err) {
      setState({ kind: 'error', message: describeError(err, 'Could not send your rating. Try again.') })
    }
  }
  return (
    <p className="chat-rate" role="group" aria-label="Rate this answer">
      <button type="button" className="button-small" disabled={state.kind === 'saving'} onClick={() => void rate('up')} aria-label="Good answer">
        <span aria-hidden="true">👍</span>
      </button>{' '}
      <button type="button" className="button-small" disabled={state.kind === 'saving'} onClick={() => void rate('down')} aria-label="Wrong answer">
        <span aria-hidden="true">👎</span>
      </button>
      {state.kind === 'error' && (
        <span role="alert" className="form-error">
          {' '}
          {state.message}
        </span>
      )}
    </p>
  )
}

/** Lets the user confirm the query was right, so it is reused for the same question. */
function VerifyQuery({ usage }: { usage: DataSourceUsage }) {
  const [state, setState] = useState<{ kind: 'idle' | 'saving' | 'done' } | { kind: 'error'; message: string }>({
    kind: 'idle',
  })
  const { sourceId } = usage
  const exampleId = usage.query.exampleId
  if (!sourceId || !exampleId || usage.query.queryOrigin === 'verified') return null
  if (state.kind === 'done') {
    return (
      <p className="field-hint" role="status">
        Saved as verified. The same question will use this query.
      </p>
    )
  }
  return (
    <p>
      <button
        type="button"
        className="button-small"
        disabled={state.kind === 'saving'}
        onClick={async () => {
          setState({ kind: 'saving' })
          try {
            await setQuestionVerified(sourceId, exampleId, true)
            setState({ kind: 'done' })
          } catch (err) {
            setState({ kind: 'error', message: describeError(err, 'Could not save. Try again.') })
          }
        }}
      >
        {state.kind === 'saving' ? 'Saving…' : 'Mark query as correct'}
      </button>
      {state.kind === 'error' && (
        <span role="alert" className="form-error">
          {' '}
          {state.message}
        </span>
      )}
    </p>
  )
}

/** Shows where a data answer came from: the query that ran and a preview of its rows. */
function DataQueryNote({ usage }: { usage: DataSourceUsage }) {
  const { query } = usage
  const result = query.result
  let summary: string
  switch (query.status) {
    case 'answered':
      summary = result
        ? `From ${usage.name}: ${result.totalRows} ${result.totalRows === 1 ? 'row' : 'rows'}` +
          `${result.truncated ? ' (limit reached, more may exist)' : ''}${query.cached ? ', cached' : ''}`
        : `From ${usage.name}`
      break
    case 'no_query':
      summary = `${usage.name} was not queried for this answer.`
      break
    case 'rejected':
      summary = `The query for ${usage.name} was blocked by the safety check, so nothing was sent.`
      break
    case 'failed':
      summary = `${usage.name} could not be queried.`
      break
  }

  return (
    <div className={`chat-source-note${query.status === 'answered' ? '' : ' chat-source-note-warn'}`}>
      <p>{summary}</p>
      {query.interpretation && <p>Read as: {query.interpretation}</p>}
      {originNote(usage) && <p>{originNote(usage)}</p>}
      {(query.sql || result) && (
        <details>
          <summary>{result ? 'Show query and data' : 'Show query'}</summary>
          {query.sql && <pre className="chat-sql">{query.sql}</pre>}
          {result && result.rows.length > 0 && (
            <ResultTable
              columns={result.columns}
              rows={result.rows}
              caption={`Rows from ${usage.name}`}
              maxRows={10}
            />
          )}
          {result && result.returnedRows > result.rows.length && (
            <p className="field-hint">
              The answer used {result.returnedRows} rows; the first {result.rows.length} are kept here.
            </p>
          )}
        </details>
      )}
      {query.status === 'answered' && <VerifyQuery usage={usage} />}
      {query.sql && <RateAnswer usage={usage} />}
    </div>
  )
}

export default DataQueryNote
