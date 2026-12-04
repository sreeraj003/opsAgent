import { useId } from 'react'
import { newSecretRow, type SecretRow } from './draft'

type Props = {
  legend: string
  hint: string
  rows: SecretRow[]
  max: number
  namePlaceholder: string
  disabled: boolean
  onChange: (rows: SecretRow[]) => void
}

/** Editable name/value list for secret headers or query parameters. */
function SecretRows({ legend, hint, rows, max, namePlaceholder, disabled, onChange }: Props) {
  const id = useId()
  const update = (key: number, patch: Partial<SecretRow>) =>
    onChange(rows.map((r) => (r.key === key ? { ...r, ...patch } : r)))

  return (
    <fieldset className="secret-rows" disabled={disabled}>
      <legend>{legend}</legend>
      <p className="field-hint">{hint}</p>
      {rows.map((row, index) => (
        <div key={row.key} className="secret-row">
          <div className="field">
            <label htmlFor={`${id}-n${row.key}`}>Name {index + 1}</label>
            <input
              id={`${id}-n${row.key}`}
              value={row.name}
              onChange={(e) => update(row.key, { name: e.target.value })}
              placeholder={namePlaceholder}
              autoComplete="off"
              spellCheck={false}
              maxLength={64}
            />
          </div>
          <div className="field">
            <label htmlFor={`${id}-v${row.key}`}>Value {index + 1}</label>
            <input
              id={`${id}-v${row.key}`}
              type="password"
              value={row.value}
              onChange={(e) => update(row.key, { value: e.target.value })}
              placeholder={row.stored ? 'Saved. Leave blank to keep' : ''}
              autoComplete="new-password"
              spellCheck={false}
            />
          </div>
          <button
            type="button"
            className="button-small button-ghost secret-remove"
            onClick={() => onChange(rows.filter((r) => r.key !== row.key))}
            aria-label={`Remove ${row.name || `row ${index + 1}`}`}
          >
            Remove
          </button>
        </div>
      ))}
      <button
        type="button"
        className="button-small"
        onClick={() => onChange([...rows, newSecretRow()])}
        disabled={rows.length >= max}
        aria-label={`Add to ${legend.toLowerCase()}`}
      >
        Add
      </button>
    </fieldset>
  )
}

export default SecretRows
