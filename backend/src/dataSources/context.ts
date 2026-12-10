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

const SUMMARY_MAX_COLUMNS = 20;
const SUMMARY_TOP_VALUES = 5;
const SUMMARY_VALUE_CHARS = 60;

/**
 * Per-column facts over all rows, computed on the server so the model can
 * answer about rows that did not fit in its prompt: count, sum, min, max and
 * average of numeric columns; distinct count and most common values of the
 * others. Returns '' for no rows.
 */
export function summarizeRows(rows: readonly Record<string, unknown>[]): string {
  if (rows.length === 0) return '';
  const columns = Object.keys(rows[0]!).slice(0, SUMMARY_MAX_COLUMNS);
  const lines = [`rows: ${rows.length}`];
  for (const column of columns) {
    const values = rows.map((row) => row[column]).filter((v) => v !== null && v !== undefined && v !== '');
    const numbers = values.map((v) => (typeof v === 'number' ? v : typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v.trim()) ? Number(v) : Number.NaN));
    const name = column.slice(0, SUMMARY_VALUE_CHARS);
    if (values.length > 0 && numbers.every((n) => Number.isFinite(n))) {
      const sum = numbers.reduce((a, b) => a + b, 0);
      const round = (n: number) => Math.round(n * 100) / 100;
      lines.push(
        `${name}: numeric, ${values.length} values, sum ${round(sum)}, min ${round(Math.min(...numbers))}, max ${round(Math.max(...numbers))}, average ${round(sum / numbers.length)}`,
      );
      continue;
    }
    const counts = new Map<string, number>();
    for (const value of values) {
      const text = (typeof value === 'string' ? value : JSON.stringify(value)).slice(0, SUMMARY_VALUE_CHARS);
      counts.set(text, (counts.get(text) ?? 0) + 1);
    }
    const top = [...counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, SUMMARY_TOP_VALUES)
      .map(([value, count]) => `${JSON.stringify(value)} x${count}`)
      .join(', ');
    lines.push(`${name}: ${values.length} values, ${counts.size} distinct${top ? `; most common: ${top}` : ''}`);
  }
  return lines.join('\n');
}
