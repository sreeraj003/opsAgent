import { useId, useState, type FormEvent } from 'react'
import {
  createDataSource,
  describeError,
  updateDataSource,
  type DataSource,
  type DataSourceInput,
  type DataSourceLimits,
} from '../api/dataSources'

type Props = {
  /** The source being edited, or undefined to add a new one. */
  source?: DataSource
  limits: DataSourceLimits
  authHeadersEnabled: boolean
  onSaved: (source: DataSource) => void
  onCancel: () => void
}

const SCHEMA_PLACEHOLDER = `CREATE TABLE orders (
  id          integer,      -- order number
  customer    text,         -- customer name
  total       numeric,      -- order value in USD
  status      text,         -- open | paid | refunded
  created_at  timestamptz
);`

/** Add or edit one data source. The stored auth header value is never shown. */
function DataSourceForm({ source, limits, authHeadersEnabled, onSaved, onCancel }: Props) {
  const ids = useId()
  const [name, setName] = useState(source?.name ?? '')
  const [description, setDescription] = useState(source?.description ?? '')
  const [endpointUrl, setEndpointUrl] = useState(source?.endpointUrl ?? '')
  const [tableSchema, setTableSchema] = useState(source?.tableSchema ?? '')
  const [headerName, setHeaderName] = useState(source?.authHeaderName ?? 'Authorization')
  const [headerValue, setHeaderValue] = useState('')
  const [removeHeader, setRemoveHeader] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const storedHeader = source?.authHeaderName ?? null

  function buildInput(): DataSourceInput | string {
    const input: DataSourceInput = {
      name: name.trim(),
      description: description.trim(),
      endpointUrl: endpointUrl.trim(),
      tableSchema: tableSchema.trim(),
    }
    if (!input.name) return 'Enter a name.'
    if (!input.endpointUrl) return 'Enter the GET endpoint URL.'
    if (!input.tableSchema) return 'Paste the table schema.'
    const value = headerValue.trim()
    const headerKey = headerName.trim()
    if (storedHeader && removeHeader) {
      input.authHeader = null
    } else if (value) {
      if (!headerKey) return 'Enter the auth header name.'
      input.authHeader = { name: headerKey, value }
    } else if (storedHeader && headerKey !== storedHeader) {
      return 'Enter the header value again to change the header name.'
    }
    return input
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving) return
    const input = buildInput()
    if (typeof input === 'string') {
      setError(input)
      return
    }
    setSaving(true)
    setError(null)
    try {
      const saved = source
        ? await updateDataSource(source.id, input)
        : await createDataSource(input)
      setHeaderValue('')
      onSaved(saved)
    } catch (err) {
      setError(describeError(err, 'Could not save the data source. Try again.'))
      setSaving(false)
    }
  }

  return (
    <form className="ds-form" onSubmit={handleSubmit} noValidate aria-labelledby={`${ids}-title`}>
      <h3 id={`${ids}-title`}>{source ? `Edit ${source.name}` : 'Add a data source'}</h3>

      <div className="field">
        <label htmlFor={`${ids}-name`}>Name</label>
        <input
          id={`${ids}-name`}
          value={name}
          onChange={(e) => setName(e.target.value)}
          maxLength={limits.nameChars}
          required
          autoComplete="off"
          placeholder="Orders"
        />
      </div>

      <div className="field">
        <label htmlFor={`${ids}-description`}>Description (optional)</label>
        <input
          id={`${ids}-description`}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          maxLength={limits.descriptionChars}
          autoComplete="off"
          placeholder="All customer orders from the shop database"
        />
      </div>

      <div className="field">
        <label htmlFor={`${ids}-url`}>GET endpoint URL</label>
        <input
          id={`${ids}-url`}
          type="url"
          inputMode="url"
          value={endpointUrl}
          onChange={(e) => setEndpointUrl(e.target.value)}
          maxLength={limits.urlChars}
          required
          autoComplete="off"
          spellCheck={false}
          placeholder="https://api.example.com/orders"
          aria-describedby={`${ids}-url-hint`}
        />
        <p id={`${ids}-url-hint`} className="field-hint">
          It should return the table rows as JSON: an array, or an object with the rows under
          <code>data</code>, <code>items</code>, <code>results</code>, <code>rows</code> or
          <code>records</code>. The assistant calls it each time you ask a question.
        </p>
      </div>

      <div className="field">
        <label htmlFor={`${ids}-schema`}>Table schema</label>
        <textarea
          id={`${ids}-schema`}
          className="code-input"
          rows={8}
          value={tableSchema}
          onChange={(e) => setTableSchema(e.target.value)}
          maxLength={limits.schemaChars}
          required
          spellCheck={false}
          placeholder={SCHEMA_PLACEHOLDER}
          aria-describedby={`${ids}-schema-hint`}
        />
        <p id={`${ids}-schema-hint`} className="field-hint">
          Paste a <code>CREATE TABLE</code> statement or list the columns with their types. Short
          comments on what each column means help the assistant answer accurately.
        </p>
      </div>

      <fieldset className="ds-auth" disabled={!authHeadersEnabled}>
        <legend>Auth header (optional)</legend>
        {!authHeadersEnabled && (
          <p className="field-hint">
            Auth headers are turned off on this server. An administrator can enable them by setting
            <code>DATA_SOURCE_ENCRYPTION_KEY</code>.
          </p>
        )}
        {storedHeader && (
          <p className="field-hint">
            A value is saved for <strong>{storedHeader}</strong> and is never shown again. Leave the
            value blank to keep it.
          </p>
        )}
        <div className="ds-auth-row">
          <div className="field">
            <label htmlFor={`${ids}-header-name`}>Header name</label>
            <input
              id={`${ids}-header-name`}
              value={headerName}
              onChange={(e) => setHeaderName(e.target.value)}
              maxLength={64}
              autoComplete="off"
              spellCheck={false}
              disabled={removeHeader}
            />
          </div>
          <div className="field">
            <label htmlFor={`${ids}-header-value`}>
              {storedHeader ? 'New header value' : 'Header value'}
            </label>
            <input
              id={`${ids}-header-value`}
              type="password"
              value={headerValue}
              onChange={(e) => setHeaderValue(e.target.value)}
              maxLength={limits.headerValueChars}
              autoComplete="new-password"
              spellCheck={false}
              placeholder="Bearer …"
              disabled={removeHeader}
            />
          </div>
        </div>
        {storedHeader && (
          <label className="checkbox">
            <input
              type="checkbox"
              checked={removeHeader}
              onChange={(e) => setRemoveHeader(e.target.checked)}
            />
            Remove the saved auth header
          </label>
        )}
      </fieldset>

      {error && (
        <p role="alert" className="form-error">
          {error}
        </p>
      )}

      <div className="ds-actions">
        <button type="submit" className="button-primary ds-save" disabled={saving}>
          {saving ? 'Saving…' : source ? 'Save changes' : 'Add data source'}
        </button>
        <button type="button" className="button-ghost" onClick={onCancel} disabled={saving}>
          Cancel
        </button>
      </div>
    </form>
  )
}

export default DataSourceForm
