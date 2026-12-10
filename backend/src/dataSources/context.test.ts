import { describe, expect, it } from 'vitest';
import { extractRows, snapshotData, summarizeRows } from './context.js';

describe('extractRows', () => {
  it('finds rows in common envelopes', () => {
    expect(extractRows([1, 2])).toEqual([1, 2]);
    expect(extractRows({ data: [1] })).toEqual([1]);
    expect(extractRows({ results: [2], total: 1 })).toEqual([2]);
    expect(extractRows({ data: { items: [3] } })).toEqual([3]);
    expect(extractRows({ a: { b: { c: [4] } } })).toBeUndefined();
    expect(extractRows('text')).toBeUndefined();
  });
});

describe('snapshotData', () => {
  it('includes all rows that fit', () => {
    const snapshot = snapshotData([{ id: 1 }, { id: 2 }], 1_000);
    expect(snapshot).toMatchObject({ totalRows: 2, includedRows: 2, truncated: false });
    expect(JSON.parse(snapshot.text)).toEqual([{ id: 1 }, { id: 2 }]);
  });

  it('keeps whole rows within the budget and reports truncation', () => {
    const rows = Array.from({ length: 100 }, (_, i) => ({ id: i, name: `row ${i}` }));
    const snapshot = snapshotData({ data: rows }, 200);
    expect(snapshot.truncated).toBe(true);
    expect(snapshot.totalRows).toBe(100);
    expect(snapshot.text.length).toBeLessThanOrEqual(200);
    expect(JSON.parse(snapshot.text)).toHaveLength(snapshot.includedRows!);
  });

  it('cuts non-tabular data at the budget', () => {
    const snapshot = snapshotData({ big: 'x'.repeat(500) }, 100);
    expect(snapshot.truncated).toBe(true);
    expect(snapshot.totalRows).toBeUndefined();
  });
});

describe('summarizeRows', () => {
  it('describes numeric and text columns over all rows', () => {
    const rows = Array.from({ length: 10 }, (_, i) => ({ rep: i < 7 ? 'Asha' : 'Ben', total: i + 1, amount: `${i}.5` }));
    const summary = summarizeRows(rows);
    expect(summary).toContain('rows: 10');
    expect(summary).toContain('total: numeric, 10 values, sum 55, min 1, max 10, average 5.5');
    expect(summary).toContain('amount: numeric, 10 values, sum 50, min 0.5, max 9.5, average 5');
    expect(summary).toContain('rep: 10 values, 2 distinct; most common: "Asha" x7, "Ben" x3');
    expect(summarizeRows([])).toBe('');
  });
});
