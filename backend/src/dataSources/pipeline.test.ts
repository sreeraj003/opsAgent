import { describe, expect, it } from 'vitest';
import { readDraft } from './pipeline.js';

describe('readDraft', () => {
  it('reads the JSON reply, including a null query with its reason', () => {
    expect(readDraft('{"sql": "SELECT 1 FROM t", "explanation": "x"}')).toMatchObject({ sql: 'SELECT 1 FROM t', explanation: 'x' });
    expect(readDraft('```json\n{"sql": null, "explanation": "No such data"}\n```')).toMatchObject({ sql: null, explanation: 'No such data' });
  });

  it('finds a query in a code block or after prose', () => {
    expect(readDraft('```sql\nSELECT a FROM t\n```').sql).toBe('SELECT a FROM t');
    expect(readDraft('Here is the query: SELECT a FROM t').sql).toBe('SELECT a FROM t');
    expect(readDraft('Sure.\nWITH x AS (SELECT 1) SELECT * FROM x').sql).toBe('WITH x AS (SELECT 1) SELECT * FROM x');
  });

  it('does not mistake ordinary prose for a query', () => {
    expect(readDraft('I could not select a table for this.').sql).toBeNull();
    expect(readDraft('').sql).toBeNull();
  });
});
