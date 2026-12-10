import { z } from 'zod';
import type { Pool } from '../db/pool.js';
import { UUID_PATTERN } from './validation.js';

/** One rated data answer; together they form the source's regression set. */
export type Feedback = {
  id: string;
  question: string;
  sql: string | null;
  interpretation: string;
  rating: 'up' | 'down';
  comment: string;
  createdAt: string;
};

// Control characters other than tab, newline and carriage return are refused.
// oxlint-disable-next-line no-control-regex -- matching them is the point.
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const text = (max: number) =>
  z
    .string()
    .max(max)
    .refine((value) => !CONTROL_CHARS.test(value), 'Contains control characters');

export const feedbackSchema = z
  .object({
    dataSourceId: z.string().regex(UUID_PATTERN, 'Invalid data source id'),
    question: text(4_000).refine((value) => value.trim().length > 0, 'question is required'),
    sql: text(20_000).nullable().optional(),
    interpretation: text(300).optional(),
    rating: z.enum(['up', 'down']),
    comment: text(500).optional(),
  })
  .strict();

export type FeedbackInput = z.infer<typeof feedbackSchema>;

type Row = {
  id: string;
  question: string;
  sql: string | null;
  interpretation: string;
  rating: 'up' | 'down';
  comment: string;
  created_at: Date;
};

const toFeedback = (row: Row): Feedback => ({
  id: row.id,
  question: row.question,
  sql: row.sql,
  interpretation: row.interpretation,
  rating: row.rating,
  comment: row.comment,
  createdAt: row.created_at.toISOString(),
});

/** Saves a rating on one of the user's own sources; null when the source is not theirs. */
export async function recordFeedback(pool: Pool, userId: string, input: FeedbackInput): Promise<Feedback | null> {
  const { rows } = await pool.query<Row>(
    `INSERT INTO data_question_feedback (user_id, data_source_id, question, sql, interpretation, rating, comment)
     SELECT $1, s.id, $3, $4, $5, $6, $7 FROM data_sources s WHERE s.id = $2 AND s.user_id = $1
     RETURNING id, question, sql, interpretation, rating, comment, created_at`,
    [
      userId,
      input.dataSourceId.toLowerCase(),
      input.question.trim(),
      input.sql?.trim() || null,
      input.interpretation?.trim() ?? '',
      input.rating,
      input.comment?.trim() ?? '',
    ],
  );
  return rows[0] ? toFeedback(rows[0]) : null;
}

/** The regression set of one of the user's sources (newest first), or null when it is not theirs. */
export async function listFeedback(pool: Pool, userId: string, sourceId: string, limit = 500): Promise<Feedback[] | null> {
  const owner = await pool.query('SELECT 1 FROM data_sources WHERE id = $1 AND user_id = $2', [sourceId, userId]);
  if (owner.rowCount === 0) return null;
  const { rows } = await pool.query<Row>(
    `SELECT id, question, sql, interpretation, rating, comment, created_at
       FROM data_question_feedback WHERE data_source_id = $1
      ORDER BY created_at DESC LIMIT $2`,
    [sourceId, limit],
  );
  return rows.map(toFeedback);
}
