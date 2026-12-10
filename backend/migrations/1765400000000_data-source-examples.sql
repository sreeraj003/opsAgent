-- Up Migration

-- Questions that a data source answered successfully, with the approved SQL.
-- They are shown to the model as examples for similar questions, and a
-- query the user marked as verified is reused for the same question without
-- asking the model again (it is still re-checked by the SQL guard). Rows go
-- away with their data source.
CREATE TABLE data_source_examples (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  data_source_id uuid NOT NULL REFERENCES data_sources (id) ON DELETE CASCADE,
  question       text NOT NULL CHECK (char_length(question) BETWEEN 1 AND 500),
  -- Normalized question (lower case, single spaces, no end punctuation).
  question_key   text NOT NULL CHECK (char_length(question_key) BETWEEN 1 AND 500),
  sql            text NOT NULL CHECK (char_length(sql) BETWEEN 1 AND 20000),
  explanation    text NOT NULL DEFAULT '' CHECK (char_length(explanation) <= 300),
  verified       boolean NOT NULL DEFAULT false,
  use_count      integer NOT NULL DEFAULT 1 CHECK (use_count >= 0),
  created_at     timestamptz NOT NULL DEFAULT now(),
  last_used_at   timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX data_source_examples_question_key
  ON data_source_examples (data_source_id, question_key);
CREATE INDEX data_source_examples_recent
  ON data_source_examples (data_source_id, verified DESC, last_used_at DESC);

-- Down Migration

DROP TABLE data_source_examples;
