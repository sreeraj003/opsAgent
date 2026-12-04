-- Up Migration

-- External GET endpoints a user registers in Settings so the assistant can
-- answer questions about the data they return. Rows are private to their
-- owner; every query filters on user_id.
CREATE TABLE data_sources (
  id                 uuid PRIMARY KEY,
  user_id            uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  name               text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  description        text NOT NULL DEFAULT '' CHECK (char_length(description) <= 500),
  -- The table schema as the user pasted it (CREATE TABLE, column list, ...).
  table_schema       text NOT NULL CHECK (char_length(table_schema) BETWEEN 1 AND 20000),
  endpoint_url       text NOT NULL CHECK (char_length(endpoint_url) BETWEEN 8 AND 2048),
  -- Optional auth header. The value is AES-256-GCM encrypted by the app
  -- (key in DATA_SOURCE_ENCRYPTION_KEY) and never returned to clients.
  auth_header_name   text CHECK (char_length(auth_header_name) BETWEEN 1 AND 64),
  auth_header_value  bytea,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CHECK ((auth_header_name IS NULL) = (auth_header_value IS NULL))
);

CREATE UNIQUE INDEX data_sources_user_name_key ON data_sources (user_id, lower(name));

-- Down Migration

DROP TABLE data_sources;
