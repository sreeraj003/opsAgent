import { useId } from 'react'
import { DIALECT_LABELS, type DataSourceList, type SqlDialect } from '../api/dataSources'
import type { Draft } from './draft'
import SecretRows from './SecretRows'
import TestResultView, { type TestState } from './TestResultView'

type Props = {
  draft: Draft
  list: DataSourceList
  onChange: (patch: Partial<Draft>) => void
  test: TestState
  onTest: () => void
}

/** Shows the request the server will make, with the SQL as an example. */
function requestPreview(draft: Draft): string | null {
  try {
    const url = new URL(draft.endpointUrl.trim())
    url.searchParams.set(draft.sqlParam.trim() || 'sql', 'SELECT …')
    for (const row of draft.secretQuery) if (row.name.trim()) url.searchParams.set(row.name.trim(), '••••')
    return `GET ${decodeURI(url.toString())}`
  } catch {
    return null
  }
}

function ConnectionStep({ draft, list, onChange, test, onTest }: Props) {
  const id = useId()
  const preview = requestPreview(draft)
  const secretsOff = !list.secretsEnabled

  return (
    <div className="wizard-step">
      <div className="field">
        <label htmlFor={`${id}-name`}>Name</label>
        <input
          id={`${id}-name`}
          value={draft.name}
          onChange={(e) => onChange({ name: e.target.value })}
          maxLength={list.limits.nameChars}
          placeholder="Sales database"
          autoComplete="off"
          required
        />
      </div>
      <div className="field">
        <label htmlFor={`${id}-desc`}>Description (optional)</label>
        <input
          id={`${id}-desc`}
          value={draft.description}
          onChange={(e) => onChange({ description: e.target.value })}
          maxLength={list.limits.descriptionChars}
          placeholder="Orders, customers and invoices from the ERP"
          autoComplete="off"
        />
      </div>

      <div className="field">
        <label htmlFor={`${id}-url`}>GET endpoint URL</label>
        <input
          id={`${id}-url`}
          type="url"
          inputMode="url"
          value={draft.endpointUrl}
          onChange={(e) => onChange({ endpointUrl: e.target.value })}
          maxLength={list.limits.urlChars}
          placeholder="https://erp.example.com/api/query"
          autoComplete="off"
          spellCheck={false}
          required
          aria-describedby={`${id}-url-hint`}
        />
        <p id={`${id}-url-hint`} className="field-hint">
          Your existing API that runs a SQL query and returns the rows as JSON.
          {list.privateHostsAllowed
            ? ' Local and private addresses are allowed on this server (development mode).'
            : ' Local and private network addresses are blocked for safety.'}
        </p>
      </div>

      <div className="form-row">
        <div className="field">
          <label htmlFor={`${id}-param`}>SQL query parameter</label>
          <input
            id={`${id}-param`}
            value={draft.sqlParam}
            onChange={(e) => onChange({ sqlParam: e.target.value })}
            maxLength={64}
            autoComplete="off"
            spellCheck={false}
            aria-describedby={`${id}-param-hint`}
          />
          <p id={`${id}-param-hint`} className="field-hint">
            The name your API reads the SQL from, e.g. <code>sql</code> or <code>query</code>.
          </p>
        </div>
        <div className="field">
          <label htmlFor={`${id}-dialect`}>SQL dialect</label>
          <select
            id={`${id}-dialect`}
            value={draft.sqlDialect}
            onChange={(e) => onChange({ sqlDialect: e.target.value as SqlDialect })}
          >
            {list.dialects.map((d) => (
              <option key={d} value={d}>
                {DIALECT_LABELS[d]}
              </option>
            ))}
          </select>
        </div>
      </div>

      {preview && (
        <p className="request-preview">
          <span className="field-hint">Each question sends:</span> <code>{preview}</code>
        </p>
      )}

      <fieldset className="secret-rows" disabled={secretsOff}>
        <legend>Authentication</legend>
        {secretsOff && (
          <p className="field-hint">
            Saving secrets is turned off on this server. An administrator can enable it by setting{' '}
            <code>DATA_SOURCE_ENCRYPTION_KEY</code>.
          </p>
        )}
        <p className="field-hint">
          Values are encrypted on the server and never shown again.
          {draft.authStored ? ` A value is saved for ${draft.storedAuthName}; leave it blank to keep it.` : ''}
        </p>
        <div className="form-row">
          <div className="field">
            <label htmlFor={`${id}-auth-name`}>Header name</label>
            <input
              id={`${id}-auth-name`}
              value={draft.authName}
              onChange={(e) => onChange({ authName: e.target.value })}
              maxLength={64}
              autoComplete="off"
              spellCheck={false}
              disabled={draft.removeAuth}
            />
          </div>
          <div className="field">
            <label htmlFor={`${id}-auth-value`}>{draft.authStored ? 'New header value' : 'Header value'}</label>
            <input
              id={`${id}-auth-value`}
              type="password"
              value={draft.authValue}
              onChange={(e) => onChange({ authValue: e.target.value })}
              maxLength={list.limits.headerValueChars}
              autoComplete="new-password"
              spellCheck={false}
              placeholder={draft.authStored ? 'Saved. Leave blank to keep' : 'Bearer …'}
              disabled={draft.removeAuth}
            />
          </div>
        </div>
        {draft.authStored && (
          <label className="checkbox">
            <input
              type="checkbox"
              checked={draft.removeAuth}
              onChange={(e) => onChange({ removeAuth: e.target.checked })}
            />
            Remove the saved auth header
          </label>
        )}
      </fieldset>

      <details className="advanced">
        <summary>More headers and secret parameters</summary>
        <SecretRows
          legend="Extra headers"
          hint="For example a tenant or API version header. Stored encrypted."
          rows={draft.extraHeaders}
          max={list.limits.maxExtraHeaders}
          namePlaceholder="X-Tenant"
          disabled={secretsOff}
          onChange={(extraHeaders) => onChange({ extraHeaders })}
        />
        <SecretRows
          legend="Secret query parameters"
          hint="Added to every request URL, for example api_key. Stored encrypted."
          rows={draft.secretQuery}
          max={list.limits.maxSecretQuery}
          namePlaceholder="api_key"
          disabled={secretsOff}
          onChange={(secretQuery) => onChange({ secretQuery })}
        />
      </details>

      <details className="advanced">
        <summary>Limits and performance</summary>
        <div className="form-row form-row-4">
          <div className="field">
            <label htmlFor={`${id}-rows`}>Max rows per question</label>
            <input
              id={`${id}-rows`}
              type="number"
              min={1}
              max={5000}
              value={draft.maxRows}
              onChange={(e) => onChange({ maxRows: e.target.value })}
            />
          </div>
          <div className="field">
            <label htmlFor={`${id}-timeout`}>Timeout (seconds)</label>
            <input
              id={`${id}-timeout`}
              type="number"
              min={1}
              max={30}
              value={draft.timeoutSeconds}
              placeholder={String(list.defaults.timeoutMs / 1000)}
              onChange={(e) => onChange({ timeoutSeconds: e.target.value })}
            />
          </div>
          <div className="field">
            <label htmlFor={`${id}-cache`}>Cache results (seconds)</label>
            <input
              id={`${id}-cache`}
              type="number"
              min={0}
              max={3600}
              value={draft.cacheTtlSeconds}
              onChange={(e) => onChange({ cacheTtlSeconds: e.target.value })}
            />
          </div>
          <div className="field">
            <label htmlFor={`${id}-rpm`}>Max requests per minute</label>
            <input
              id={`${id}-rpm`}
              type="number"
              min={1}
              max={600}
              value={draft.maxRequestsPerMinute}
              onChange={(e) => onChange({ maxRequestsPerMinute: e.target.value })}
            />
          </div>
        </div>
        <p className="field-hint">
          The row cap is added to every query. Identical questions within the cache time reuse the last result
          instead of calling your server again, and the request limit protects your server from bursts. Failed
          calls (network errors, HTTP 429 and 5xx) are retried with backoff.
        </p>
      </details>

      <div className="ds-actions">
        <button type="button" className="button-small" onClick={onTest} disabled={test.kind === 'running'}>
          {test.kind === 'running' ? 'Testing…' : 'Test connection'}
        </button>
        <span className="field-hint">
          {draft.tables.some((t) => t.enabled)
            ? 'Reads a few rows from your first enabled table.'
            : 'Sends SELECT 1 to check the URL, parameter and credentials.'}
        </span>
      </div>
      <TestResultView state={test} />
    </div>
  )
}

export default ConnectionStep
