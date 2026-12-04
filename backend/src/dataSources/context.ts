/**
 * Finds the rows in an endpoint response and turns them into text for the
 * AI prompt within a size budget, keeping whole rows only.
 */

// Common envelope keys APIs use for the row array.
const ROW_KEYS = ['data', 'items', 'results', 'rows', 'records', 'content', 'value'];

/**
 * Finds the rows: the body itself, or an array under a common envelope key,
 * up to two levels deep (e.g. `{ data: { items: [...] } }`).
 */
export function extractRows(data: unknown, depth = 0): unknown[] | undefined {
  if (Array.isArray(data)) return data;
  if (depth >= 2 || !data || typeof data !== 'object') return undefined;
  const record = data as Record<string, unknown>;
  for (const key of ROW_KEYS) {
    const rows = key in record ? extractRows(record[key], depth + 1) : undefined;
    if (rows) return rows;
  }
  return undefined;
}

export type DataSnapshot = {
  /** JSON text to show the model. */
  text: string;
  totalRows: number | undefined;
  includedRows: number | undefined;
  truncated: boolean;
};

/** Serializes as many whole rows as fit in `maxChars`. */
export function snapshotData(data: unknown, maxChars: number): DataSnapshot {
  const rows = extractRows(data);
  if (!rows) {
    const text = JSON.stringify(data) ?? 'null';
    if (text.length <= maxChars) {
      return { text, totalRows: undefined, includedRows: undefined, truncated: false };
    }
    return {
      text: `${text.slice(0, maxChars)}…`,
      totalRows: undefined,
      includedRows: undefined,
      truncated: true,
    };
  }
  const parts: string[] = [];
  let length = 4; // The surrounding "[\n" and "\n]".
  for (const row of rows) {
    const line = JSON.stringify(row) ?? 'null';
    const cost = line.length + (parts.length > 0 ? 2 : 0);
    if (length + cost > maxChars) break;
    parts.push(line);
    length += cost;
  }
  return {
    text: `[\n${parts.join(',\n')}\n]`,
    totalRows: rows.length,
    includedRows: parts.length,
    truncated: parts.length < rows.length,
  };
}
