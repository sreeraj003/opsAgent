-- Up Migration

-- Data sources become connections to a company's existing SQL-over-GET
-- endpoint: the assistant writes a read-only SELECT, a guard checks it
-- against the registered tables and columns, and the endpoint runs it.
ALTER TABLE data_sources
  -- Query parameter that carries the SQL, e.g. ?sql=SELECT...
  ADD COLUMN sql_param text NOT NULL DEFAULT 'sql'
    CHECK (sql_param ~ '^[A-Za-z0-9_.\-\[\]]{1,64}$'),
  ADD COLUMN sql_dialect text NOT NULL DEFAULT 'postgresql'
    CHECK (sql_dialect IN ('postgresql', 'mysql', 'mariadb', 'sqlite', 'transactsql')),
  ADD COLUMN max_rows integer NOT NULL DEFAULT 200 CHECK (max_rows BETWEEN 1 AND 5000),
  -- Names only, for display. The values live AES-256-GCM encrypted in
  -- `secrets` as JSON {"headers": {...}, "query": {...}}.
  ADD COLUMN secret_names jsonb NOT NULL DEFAULT '{"headers": [], "query": []}'::jsonb,
  ADD COLUMN secrets bytea,
  ADD COLUMN timeout_ms integer CHECK (timeout_ms BETWEEN 1000 AND 30000),
  ADD COLUMN cache_ttl_seconds integer NOT NULL DEFAULT 60
    CHECK (cache_ttl_seconds BETWEEN 0 AND 3600),
  ADD COLUMN max_requests_per_minute integer NOT NULL DEFAULT 30
    CHECK (max_requests_per_minute BETWEEN 1 AND 600),
  ADD COLUMN last_tested_at timestamptz,
  ADD COLUMN last_test_ok boolean,
  ADD COLUMN last_test_message text CHECK (char_length(last_test_message) <= 300);

-- The schema now lives in data_source_tables; the text column is optional.
ALTER TABLE data_sources DROP CONSTRAINT data_sources_table_schema_check;
ALTER TABLE data_sources ALTER COLUMN table_schema SET DEFAULT '';
ALTER TABLE data_sources
  ADD CONSTRAINT data_sources_table_schema_check CHECK (char_length(table_schema) <= 20000);

-- Registered tables: the only tables (and visible columns) generated SQL
-- may touch.
CREATE TABLE data_source_tables (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  data_source_id uuid NOT NULL REFERENCES data_sources (id) ON DELETE CASCADE,
  position       integer NOT NULL,
  name           text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
  description    text NOT NULL DEFAULT '' CHECK (char_length(description) <= 1000),
  enabled        boolean NOT NULL DEFAULT true,
  -- [{"name", "type", "comment", "hidden"}]
  columns        jsonb NOT NULL,
  -- [{"columns": [...], "refTable", "refColumns": [...]}]
  foreign_keys   jsonb NOT NULL DEFAULT '[]'::jsonb
);

CREATE UNIQUE INDEX data_source_tables_name_key ON data_source_tables (data_source_id, lower(name));

-- Down Migration

DROP TABLE data_source_tables;
ALTER TABLE data_sources DROP CONSTRAINT data_sources_table_schema_check;
ALTER TABLE data_sources
  ADD CONSTRAINT data_sources_table_schema_check
  CHECK (char_length(table_schema) BETWEEN 1 AND 20000);
ALTER TABLE data_sources ALTER COLUMN table_schema DROP DEFAULT;
ALTER TABLE data_sources
  DROP COLUMN last_test_message,
  DROP COLUMN last_test_ok,
  DROP COLUMN last_tested_at,
  DROP COLUMN max_requests_per_minute,
  DROP COLUMN cache_ttl_seconds,
  DROP COLUMN timeout_ms,
  DROP COLUMN secrets,
  DROP COLUMN secret_names,
  DROP COLUMN max_rows,
  DROP COLUMN sql_dialect,
  DROP COLUMN sql_param;
