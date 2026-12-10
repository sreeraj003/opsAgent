import type { Pool } from '../db/pool.js';

/**
 * Questions a data source answered successfully, with the approved SQL
 * (table data_source_examples). Used as few-shot examples for similar
 * questions; a verified one is reused for the same question.
 */
export type Example = {
  id: string;
  question: string;
  sql: string;
  explanation: string;
  verified: boolean;
  useCount: number;
  createdAt: string;
  lastUsedAt: string;
};

/** Unverified examples kept per source; the least recently used go first. */
export const MAX_EXAMPLES_PER_SOURCE = 100;
const QUESTION_CHARS = 500;

/** Lower case, single spaces, no trailing punctuation: "Who sold most?" = "who sold most". */
export function questionKey(question: string): string {
  return question
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/[\s.?!,;:]+$/g, '')
    .replace(/^[\s.?!,;:]+/g, '')
    .slice(0, QUESTION_CHARS);
}

type Row = {
  id: string;
  question: string;
  sql: string;
  explanation: string;
  verified: boolean;
  use_count: number;
  created_at: Date;
  last_used_at: Date;
};

const COLUMNS = 'e.id, e.question, e.sql, e.explanation, e.verified, e.use_count, e.created_at, e.last_used_at';

function toExample(row: Row): Example {
  return {
    id: row.id,
    question: row.question,
    sql: row.sql,
    explanation: row.explanation,
    verified: row.verified,
    useCount: row.use_count,
    createdAt: row.created_at.toISOString(),
    lastUsedAt: row.last_used_at.toISOString(),
  };
}

/** The user's examples for one of their sources (verified first), or null when the source is not theirs. */
export async function listExamples(pool: Pool, userId: string, sourceId: string): Promise<Example[] | null> {
  const owner = await pool.query('SELECT 1 FROM data_sources WHERE id = $1 AND user_id = $2', [sourceId, userId]);
  if (owner.rowCount === 0) return null;
  const { rows } = await pool.query<Row>(
    `SELECT ${COLUMNS} FROM data_source_examples e
      WHERE e.data_source_id = $1
      ORDER BY e.verified DESC, e.last_used_at DESC
      LIMIT $2`,
    [sourceId, MAX_EXAMPLES_PER_SOURCE * 2],
  );
  return rows.map(toExample);
}

/** Examples to learn from when answering (no ownership check: the caller already loaded the source). */
export async function examplesForSource(pool: Pool, sourceId: string): Promise<Example[]> {
  const { rows } = await pool.query<Row>(
    `SELECT ${COLUMNS} FROM data_source_examples e
      WHERE e.data_source_id = $1
      ORDER BY e.verified DESC, e.last_used_at DESC
      LIMIT $2`,
    [sourceId, MAX_EXAMPLES_PER_SOURCE],
  );
  return rows.map(toExample);
}

/**
 * Saves (or refreshes) a successfully answered question. A verified example
 * keeps its SQL: only the user changes it. Old unverified examples beyond
 * the cap are dropped. Returns the example id.
 */
export async function recordExample(
  pool: Pool,
  sourceId: string,
  example: { question: string; sql: string; explanation: string },
): Promise<string | undefined> {
  const key = questionKey(example.question);
  if (!key) return undefined;
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO data_source_examples (data_source_id, question, question_key, sql, explanation)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (data_source_id, question_key) DO UPDATE SET
       sql = CASE WHEN data_source_examples.verified THEN data_source_examples.sql ELSE EXCLUDED.sql END,
       explanation = CASE WHEN data_source_examples.verified THEN data_source_examples.explanation ELSE EXCLUDED.explanation END,
       use_count = data_source_examples.use_count + 1,
       last_used_at = now()
     RETURNING id`,
    [sourceId, example.question.trim().slice(0, QUESTION_CHARS), key, example.sql, example.explanation.slice(0, 300)],
  );
  await pool.query(
    `DELETE FROM data_source_examples WHERE id IN (
       SELECT id FROM data_source_examples
        WHERE data_source_id = $1 AND NOT verified
        ORDER BY last_used_at DESC
        OFFSET $2)`,
    [sourceId, MAX_EXAMPLES_PER_SOURCE],
  );
  return rows[0]?.id;
}

/** Notes that a verified example was reused. */
export async function touchExample(pool: Pool, exampleId: string): Promise<void> {
  await pool.query(
    'UPDATE data_source_examples SET use_count = use_count + 1, last_used_at = now() WHERE id = $1',
    [exampleId],
  );
}

/** Marks an example verified or not. False when it is not the user's. */
export async function setExampleVerified(
  pool: Pool,
  userId: string,
  sourceId: string,
  exampleId: string,
  verified: boolean,
): Promise<Example | null> {
  const { rows } = await pool.query<Row>(
    `UPDATE data_source_examples e SET verified = $4
       FROM data_sources s
      WHERE e.id = $3 AND e.data_source_id = $2 AND s.id = e.data_source_id AND s.user_id = $1
      RETURNING ${COLUMNS}`,
    [userId, sourceId, exampleId, verified],
  );
  return rows[0] ? toExample(rows[0]) : null;
}

export async function deleteExample(pool: Pool, userId: string, sourceId: string, exampleId: string): Promise<boolean> {
  const { rowCount } = await pool.query(
    `DELETE FROM data_source_examples e
      USING data_sources s
      WHERE e.id = $3 AND e.data_source_id = $2 AND s.id = e.data_source_id AND s.user_id = $1`,
    [userId, sourceId, exampleId],
  );
  return (rowCount ?? 0) > 0;
}

const STOP_WORDS = new Set(['the', 'a', 'an', 'of', 'in', 'on', 'for', 'to', 'and', 'or', 'is', 'are', 'was', 'what', 'which', 'how', 'me', 'show', 'give', 'by', 'with', 'all', 'do', 'does', 'did']);

function words(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .map((w) => w.replace(/s$/, ''))
      .filter((w) => w.length > 1 && !STOP_WORDS.has(w)),
  );
}

/** The examples most similar to the question (shared words), verified first on ties. */
export function similarExamples(question: string, examples: readonly Example[], limit: number): Example[] {
  const target = words(question);
  if (target.size === 0) return [];
  return examples
    .map((example) => {
      const own = words(example.question);
      let shared = 0;
      for (const w of own) if (target.has(w)) shared++;
      return { example, score: shared / Math.max(own.size, target.size) };
    })
    .filter((x) => x.score >= 0.34)
    .sort((a, b) => b.score - a.score || Number(b.example.verified) - Number(a.example.verified))
    .slice(0, limit)
    .map((x) => x.example);
}
