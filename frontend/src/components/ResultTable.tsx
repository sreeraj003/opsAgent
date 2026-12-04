type Props = {
  columns: readonly string[]
  rows: readonly Record<string, unknown>[]
  caption: string
  /** Rows shown; the rest are summarized below the table. */
  maxRows?: number
}

function display(value: unknown): string {
  if (value === null || value === undefined) return '—'
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value)
}

/** A compact, scrollable table for query results. Values render as text, never HTML. */
function ResultTable({ columns, rows, caption, maxRows = 10 }: Props) {
  const shown = rows.slice(0, maxRows)
  const cols = columns.length > 0 ? columns : Object.keys(rows[0] ?? {})
  if (shown.length === 0) return <p className="field-hint">No rows.</p>
  return (
    <div className="result-table-wrap" tabIndex={0} role="region" aria-label={caption}>
      <table className="result-table">
        <caption className="visually-hidden">{caption}</caption>
        <thead>
          <tr>
            {cols.map((c) => (
              <th key={c} scope="col">
                {c}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {shown.map((row, i) => (
            <tr key={i}>
              {cols.map((c) => (
                <td key={c}>{display(row[c])}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {rows.length > shown.length && (
        <p className="field-hint">
          Showing {shown.length} of {rows.length} rows.
        </p>
      )}
    </div>
  )
}

export default ResultTable
