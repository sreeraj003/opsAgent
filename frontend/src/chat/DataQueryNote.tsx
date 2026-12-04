import type { DataSourceUsage } from '../api/ai'
import ResultTable from '../components/ResultTable'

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
    </div>
  )
}

export default DataQueryNote
