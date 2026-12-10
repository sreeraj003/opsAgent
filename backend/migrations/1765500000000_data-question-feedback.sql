-- Up Migration

-- Thumbs up/down on data answers. Each rated question becomes part of the
-- source's regression set: a thumbs-up query is the expected answer, a
-- thumbs-down one must not come back. Removed with the user or the source.
CREATE TABLE data_question_feedback (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  data_source_id uuid NOT NULL REFERENCES data_sources (id) ON DELETE CASCADE,
  question       text NOT NULL CHECK (char_length(question) BETWEEN 1 AND 4000),
  sql            text CHECK (char_length(sql) <= 20000),
  interpretation text NOT NULL DEFAULT '' CHECK (char_length(interpretation) <= 300),
  rating         text NOT NULL CHECK (rating IN ('up', 'down')),
  comment        text NOT NULL DEFAULT '' CHECK (char_length(comment) <= 500),
  created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX data_question_feedback_source ON data_question_feedback (data_source_id, created_at DESC);

-- Down Migration

DROP TABLE data_question_feedback;
