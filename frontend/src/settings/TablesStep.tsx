import { useId, useMemo, useRef, useState, type ChangeEvent } from 'react'
import { describeError, parseSchema, type Table } from '../api/dataSources'
import { mergeTables } from './draft'

type Props = {
  tables: Table[]
  maxImportBytes: number
  onChange: (tables: Table[]) => void
}

const ACCEPT = ['.sql', '.ddl', '.txt', '.json']

/** Import an exported schema, then choose which tables and columns the assistant may use. */
function TablesStep({ tables, maxImportBytes, onChange }: Props) {
  const id = useId()
  const fileRef = useRef<HTMLInputElement>(null)
  const [pasted, setPasted] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [filter, setFilter] = useState('')
  const [open, setOpen] = useState<Set<string>>(new Set())

  const visible = useMemo(() => {
    const q = filter.trim().toLowerCase()
    return q ? tables.filter((t) => t.name.toLowerCase().includes(q) || t.description.toLowerCase().includes(q)) : tables
  }, [tables, filter])

  const enabledCount = tables.filter((t) => t.enabled).length
  const hiddenCount = tables.reduce((n, t) => n + t.columns.filter((c) => c.hidden).length, 0)

  async function importText(text: string, fileName: string) {
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const parsed = await parseSchema(text, fileName)
      const merged = mergeTables(tables, parsed)
      onChange(merged.tables)
      setNotice(
        `Found ${parsed.length} ${parsed.length === 1 ? 'table' : 'tables'}` +
          `${merged.updated ? ` (${merged.added} new, ${merged.updated} updated)` : ''}. ` +
          'Turn off tables the assistant should not use, and hide sensitive columns.',
      )
      setPasted('')
    } catch (err) {
      setError(describeError(err, 'Could not read that schema.'))
    } finally {
      setBusy(false)
      if (fileRef.current) fileRef.current.value = ''
    }
  }

  async function handleFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    if (!file) return
    if (!ACCEPT.some((ext) => file.name.toLowerCase().endsWith(ext))) {
      setError(`Choose a ${ACCEPT.join(', ')} file.`)
      event.target.value = ''
      return
    }
    if (file.size === 0 || file.size > maxImportBytes) {
      setError(
        file.size === 0
          ? 'The file is empty.'
          : `The file is larger than ${Math.round(maxImportBytes / 1_000_000)} MB. Export only the schema (pg_dump --schema-only, mysqldump --no-data).`,
      )
      event.target.value = ''
      return
    }
    await importText(await file.text(), file.name)
  }

  const setTable = (name: string, patch: Partial<Table>) =>
    onChange(tables.map((t) => (t.name === name ? { ...t, ...patch } : t)))

  const toggleOpen = (name: string) =>
    setOpen((current) => {
      const next = new Set(current)
      if (next.has(name)) next.delete(name)
      else next.add(name)
      return next
    })

  const setAll = (enabled: boolean) =>
    onChange(tables.map((t) => (visible.includes(t) ? { ...t, enabled } : t)))

  return (
    <div className="wizard-step">
      <section className="schema-import" aria-labelledby={`${id}-import`}>
        <h4 id={`${id}-import`}>Import your database schema</h4>
        <p className="field-hint">
          Use a schema export: <code>pg_dump --schema-only</code>, <code>mysqldump --no-data</code>, SQLite{' '}
          <code>.schema</code>, a SQL Server script, or JSON such as <code>information_schema.columns</code>. Only
          the table and column definitions are read. Nothing is executed.
        </p>
        <label htmlFor={`${id}-file`}>Schema file</label>
        <input
          id={`${id}-file`}
          ref={fileRef}
          type="file"
          accept={ACCEPT.join(',')}
          onChange={(e) => void handleFile(e)}
          disabled={busy}
        />
        <details>
          <summary>Or paste the schema</summary>
          <div className="field">
            <label htmlFor={`${id}-paste`}>Schema text</label>
            <textarea
              id={`${id}-paste`}
              className="code-input"
              rows={6}
              value={pasted}
              onChange={(e) => setPasted(e.target.value)}
              placeholder={'CREATE TABLE orders (\n  id integer,\n  total numeric -- order value in USD\n);'}
              spellCheck={false}
            />
          </div>
          <button
            type="button"
            className="button-small"
            onClick={() => void importText(pasted, 'pasted.sql')}
            disabled={busy || !pasted.trim()}
          >
            Read schema
          </button>
        </details>
        <div aria-live="polite">
          {busy && <p role="status">Reading the schema…</p>}
          {notice && <p className="notice">{notice}</p>}
        </div>
        {error && (
          <p role="alert" className="form-error">
            {error}
          </p>
        )}
      </section>

      {tables.length === 0 ? (
        <p className="ds-empty">No tables yet. Import a schema to choose what the assistant can query.</p>
      ) : (
        <section aria-labelledby={`${id}-tables`}>
          <div className="tables-toolbar">
            <h4 id={`${id}-tables`}>
              Tables <span className="schema-import-meta">({enabledCount} of {tables.length} on, {hiddenCount} hidden columns)</span>
            </h4>
            <div className="field tables-filter">
              <label htmlFor={`${id}-filter`} className="visually-hidden">
                Filter tables
              </label>
              <input
                id={`${id}-filter`}
                type="search"
                placeholder="Filter tables"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
              />
            </div>
            <button type="button" className="button-small button-ghost" onClick={() => setAll(true)}>
              All on
            </button>
            <button type="button" className="button-small button-ghost" onClick={() => setAll(false)}>
              All off
            </button>
          </div>
          <p className="field-hint">
            The assistant can only query tables that are on, and never reads hidden columns. Descriptions help it pick
            the right table.
          </p>
          <ul className="table-list">
            {visible.map((table) => {
              const isOpen = open.has(table.name)
              const hidden = table.columns.filter((c) => c.hidden).length
              return (
                <li key={table.name} className={`table-item${table.enabled ? '' : ' table-item-off'}`}>
                  <div className="table-item-head">
                    <label className="checkbox">
                      <input
                        type="checkbox"
                        checked={table.enabled}
                        onChange={(e) => setTable(table.name, { enabled: e.target.checked })}
                      />
                      <span className="table-name">{table.name}</span>
                    </label>
                    <span className="schema-import-meta">
                      {table.columns.length} columns{hidden ? `, ${hidden} hidden` : ''}
                    </span>
                    <button
                      type="button"
                      className="button-small button-ghost"
                      aria-expanded={isOpen}
                      onClick={() => toggleOpen(table.name)}
                      aria-label={`${isOpen ? 'Hide' : 'Show'} columns of ${table.name}`}
                    >
                      {isOpen ? 'Hide columns' : 'Columns'}
                    </button>
                    <button
                      type="button"
                      className="button-small button-ghost"
                      onClick={() => onChange(tables.filter((t) => t.name !== table.name))}
                      aria-label={`Remove ${table.name}`}
                    >
                      Remove
                    </button>
                  </div>
                  {isOpen && (
                    <div className="table-item-body">
                      <div className="field">
                        <label htmlFor={`${id}-${table.name}-desc`}>Description</label>
                        <input
                          id={`${id}-${table.name}-desc`}
                          value={table.description}
                          maxLength={1000}
                          onChange={(e) => setTable(table.name, { description: e.target.value })}
                          placeholder="What one row means, e.g. one customer order"
                        />
                      </div>
                      <table className="result-table columns-table">
                        <caption className="visually-hidden">Columns of {table.name}</caption>
                        <thead>
                          <tr>
                            <th scope="col">Column</th>
                            <th scope="col">Type</th>
                            <th scope="col">Meaning</th>
                            <th scope="col">Hidden</th>
                          </tr>
                        </thead>
                        <tbody>
                          {table.columns.map((column) => (
                            <tr key={column.name} className={column.hidden ? 'column-hidden' : undefined}>
                              <th scope="row">{column.name}</th>
                              <td>{column.type}</td>
                              <td>{column.comment || <span className="field-hint">—</span>}</td>
                              <td>
                                <input
                                  type="checkbox"
                                  checked={column.hidden}
                                  aria-label={`Hide ${column.name}`}
                                  onChange={(e) =>
                                    setTable(table.name, {
                                      columns: table.columns.map((c) =>
                                        c.name === column.name ? { ...c, hidden: e.target.checked } : c,
                                      ),
                                    })
                                  }
                                />
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </li>
              )
            })}
            {visible.length === 0 && <li className="field-hint">No tables match.</li>}
          </ul>
        </section>
      )}
    </div>
  )
}

export default TablesStep
