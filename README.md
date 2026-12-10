# OpsAgent

Starter monorepo with two independent apps:

| Folder      | Stack                                               | Dev URL                 |
| ----------- | --------------------------------------------------- | ----------------------- |
| `backend/`  | Node.js 22, TypeScript, Express 5                   | http://localhost:4000   |
| `frontend/` | React 19, TypeScript, Vite 8                        | http://localhost:5173   |
| database    | PostgreSQL 18 (Docker)                              | localhost:5432          |

Users sign in with email and password. After sign-in the frontend shows an
AI assistant chat that starts in voice mode and can be switched to text mode,
with the backend status in the top bar. There is no self-service sign-up: users
are created from the command line (see [Users](#users)).

## Prerequisites

- Docker with Docker Compose v2
- Node.js 22.12 or newer (see `.nvmrc`) and npm 10+, for local development

## Run everything in Docker

```bash
cp .env.example .env        # set POSTGRES_PASSWORD to a long random value
docker compose up -d --build
docker compose exec backend node dist/cli/create-user.js --email you@example.com
# open http://localhost:8080
```

This starts PostgreSQL, runs pending migrations once (`migrate` service),
then starts the API and an nginx container that serves the web app and
proxies `/api` to the API. Ports are bound to `127.0.0.1` only. Data lives in
the `pgdata` volume; `docker compose down -v` deletes it.

## Local development (hot reload)

```bash
cp .env.example .env        # set POSTGRES_PASSWORD
docker compose up -d db     # only the database

# Backend
cd backend
cp .env.example .env        # put the same password in DATABASE_URL
npm install
npm run db:migrate
npm run user:create -- --email you@example.com
npm run dev                 # http://localhost:4000/api/health

# Frontend (second terminal)
cd frontend
cp .env.example .env.local
npm install
npm run dev                 # http://localhost:5173
```

In development the Vite dev server proxies `/api/*` to the backend
(`API_PROXY_TARGET`), so the browser sees a single origin and no CORS setup
is needed.

## Scripts

Both apps have the same scripts:

| Script              | What it does                         |
| ------------------- | ------------------------------------ |
| `npm run dev`       | Start with hot reload                |
| `npm run build`     | Type-check and build to `dist/`      |
| `npm run lint`      | Lint with oxlint                     |
| `npm run typecheck` | Type-check only                      |
| `npm test`          | Run tests once with Vitest           |

The backend also has:

| Script                               | What it does                                   |
| ------------------------------------ | ---------------------------------------------- |
| `npm start`                          | Run the built server from `dist/`              |
| `npm run db:migrate`                 | Apply pending migrations                       |
| `npm run db:rollback`                | Undo the most recent migration                 |
| `npm run db:migration:new -- <name>` | Create a new SQL migration file                |
| `npm run user:create -- --email <e>` | Create a user (prompts for the password)       |
| `npm run regression -- --email <e> --source <id>` | Replay rated questions of a source |

The backend's auth tests run against a real database when `TEST_DATABASE_URL`
is set and are skipped otherwise. Point it at a throwaway database, because
the tests truncate its tables:

```bash
docker compose exec db createdb -U opsagent opsagent_test
TEST_DATABASE_URL=postgres://opsagent:<password>@localhost:5432/opsagent_test npm test
```

CI (`.github/workflows/ci.yml`) runs `npm ci`, `npm audit`, lint, type-check,
tests (with a PostgreSQL service, so the auth tests always run) and build for
both apps, and builds the Docker images, on every pull request.

## Database migrations

Migrations use [node-pg-migrate](https://github.com/salsita/node-pg-migrate),
the Node counterpart of Alembic: versioned files in `backend/migrations/`,
applied in order, recorded in the `pgmigrations` table, each with an up and a
down section. They are plain SQL, so reviews show exactly what runs. A
migration run holds an advisory lock and uses one transaction, so two runs
cannot interleave and a failed run changes nothing.

Never edit a migration that has been applied anywhere shared; add a new one.

## Users

```bash
# Docker
docker compose exec backend node dist/cli/create-user.js --email you@example.com
# Local
npm run user:create -- --email you@example.com
```

The password is read from a hidden prompt (or the first line of stdin when
piped), never from an argument, so it stays out of shell history. Passwords
need at least 12 characters. Add `--reset-password` to change an existing
user's password; that also signs out all their sessions.

## Authentication

| Endpoint                | Purpose                                        |
| ----------------------- | ---------------------------------------------- |
| `POST /api/auth/login`  | `{ email, password }` → sets the session cookie |
| `POST /api/auth/logout` | Ends the session and clears the cookie         |
| `GET /api/auth/me`      | Returns the signed-in user, or 401             |

To protect a new route, add `requireAuth` from `src/auth/session.ts`; it
reads `req.user`, which the session middleware sets.

How it works and why:

- **Passwords** are hashed with Argon2id. Unknown emails still run a hash
  check and get the same error as a wrong password, so neither the message nor
  the timing reveals which accounts exist.
- **Sessions** are server-side rows in PostgreSQL. The browser gets a random
  256-bit token in an `HttpOnly`, `SameSite=Strict` cookie (`Secure` and the
  `__Host-` prefix in production); the database stores only its SHA-256 hash.
  Sessions end after `SESSION_TTL_HOURS` or `SESSION_IDLE_MINUTES` of
  inactivity, are deleted on logout, and a fresh token is issued on every
  login. Expired rows are purged hourly.
- **CSRF**: besides `SameSite=Strict`, every state-changing `/api` request
  with an `Origin` header must come from the API's own origin or one in
  `CORS_ORIGINS`.
- **Brute force**: failed logins are limited per IP (`LOGIN_RATE_LIMIT_*`).

## AI providers (xAI Grok and NVIDIA NIM)

The backend talks to OpenAI-compatible chat APIs (`POST {BASE_URL}/chat/completions`,
Bearer auth) with Node's built-in `fetch`, so there is no SDK dependency.
Two providers are built in:

- **xAI (Grok)**: key from [console.x.ai](https://console.x.ai), starts with
  `xai-`. Set `XAI_API_KEY` (or `GROK_AI_API_KEY`). Default model `grok-4.7`.
- **NVIDIA NIM**: key from [build.nvidia.com](https://build.nvidia.com),
  starts with `nvapi-`. Set `NVIDIA_API_KEY`.

When both keys are set, Grok answers first and NVIDIA takes over when Grok
fails (timeouts, 5xx, rate limits, a refused key or request). Change the
order with `AI_PROVIDER` / `AI_FALLBACK_PROVIDER` (`none` turns the fallback
off). Put the keys in `backend/.env` (local dev) or the root `.env` (Docker),
restart the backend, sign in and call `POST /api/ai/ping`.

How calls are made reliable and cheap:

- **Per-step models and budgets**: `AI_SQL_MODEL`, `AI_ANSWER_MODEL` and
  `AI_CHAT_MODEL` pick models per step (pin exact versions); the SQL step gets
  `AI_SQL_MAX_TOKENS` (4096) and the answer `AI_ANSWER_MAX_TOKENS` (1536).
- **Structured SQL output**: the SQL step runs at temperature 0 and asks for a
  JSON object (`sql`, `explanation`) through `response_format` with a JSON
  schema. A provider that refuses the schema is retried once without it and
  the reply is parsed and validated on the server.
- **Cut-off replies**: a reply that stopped at the token limit (or came back
  empty) is never used: partial SQL is never run. It is retried once with
  double the budget on the fallback lane, otherwise the user gets a clear
  message.
- **Retries**: only 429, 5xx and network errors are retried, with exponential
  backoff and jitter, inside one deadline per call (`AI_TIMEOUT_MS`).
- **Circuit breaker**: after `AI_BREAKER_FAILURES` failures in a row a
  provider is skipped for `AI_BREAKER_COOLDOWN_MS`, so users go straight to
  the fallback instead of waiting for timeouts.
- **Per-question deadline and concurrency**: all calls for one data question
  must finish within `DATA_QUESTION_DEADLINE_MS` (504 otherwise), and each
  user may run `DATA_QUESTION_MAX_CONCURRENT` questions at once (429 beyond).

### Streamed answers

When the browser sends `Accept: text/event-stream`, `POST /api/ai/chat`
streams the written answer as server-sent events instead of waiting for the
whole reply. Writing SQL is never streamed; only the final answer is.

| Event   | Data                         | Meaning                                         |
| ------- | ---------------------------- | ----------------------------------------------- |
| `delta` | `{ "text": "..." }`          | The next piece of the answer                    |
| `reset` | `{}`                         | Drop the text so far; the answer is being retried |
| `done`  | the normal JSON reply        | Final reply, query details and rows             |
| `error` | `{ "status", "error" }`      | Failed after text was sent                      |

The stream only starts with the first event, so a failure before any text
still gets a normal HTTP status. A call that sends nothing within
`AI_STREAM_FIRST_TOKEN_MS` (20 s), or goes quiet for `AI_STREAM_IDLE_MS`
(15 s), is stopped as a timeout. Before any text is sent it may still fail
over to the other provider; after that it is never retried, so the user
never sees text twice. In voice mode the browser starts reading the answer
aloud as soon as the first sentence is complete. Clients that only accept
JSON get the same reply as before. nginx is told not to buffer the stream
(`X-Accel-Buffering: no`).

### Monitoring AI quality

- **Per-call logs**: every AI call is logged as `AI call` (or `AI call
  failed`) with provider, model, step (`chat`, `sql`, `answer`), latency,
  prompt and completion tokens, finish reason, HTTP attempts, providers
  tried and the failure kind. Messages, SQL and rows are never logged.
- **Metrics**: `GET /api/admin/metrics` reports, over the last 500 questions
  and AI calls since the server started: answer rate, blocked rate (refused
  by the SQL guard), no-query and failure rates, median and 95th-percentile
  time per question and per step, AI calls per question, cut-off and error
  rates, failovers, tokens, cache/template use and ratings. In-memory, per
  process; it resets on restart.
- **Alerts**: answer rate under 70% or 95th percentile over 30 s (after 10
  questions), or more than 10% cut-off or 20% failing AI calls (after 10
  calls). They show in the metrics view and are logged once when they start
  (`AI quality alert raised`) and when they clear.
- **Metrics view**: signed-in users whose email is in `ADMIN_EMAILS` get a
  **Metrics** tab in the web app; everyone else gets 403 from the endpoint.
- **Ratings and regression set**: 👍/👎 under a data answer stores the
  question, its SQL and the rating for that source (table
  `data_question_feedback`, removed with the source or the user;
  `GET /api/data-sources/:id/feedback` lists them). Replay them after
  changing the model, prompt or schema:

  ```sh
  docker compose exec backend node dist/cli/regression.js --email you@example.com --source <data source id>
  # or, for local dev:
  npm run regression -- --email you@example.com --source <data source id>
  ```

  A 👍 question passes when the new query returns the same rows as the
  approved one; a 👎 question passes when the new query differs from the
  rejected one. It prints only questions and verdicts, exits 1 on a failure,
  and calls the AI and the endpoint for every question.

### Self-hosting a NIM

To run the model on your own GPU instead of the hosted API, start an NVIDIA
NIM container (it serves the same OpenAI-compatible API, by default on port
8000) and point the backend at it: `NVIDIA_BASE_URL=http://localhost:8000/v1`
(plain `http://` is only accepted for `localhost`; use `https://` for any
other host) and `NVIDIA_MODEL` set to the model the NIM serves. A self-hosted
NIM still needs `NVIDIA_API_KEY` set (any value your NIM accepts) for the
provider to switch on.

| Endpoint             | Purpose                                                    |
| -------------------- | ---------------------------------------------------------- |
| `GET /api/ai/status` | `{ configured, provider, model, fallback }`, no upstream call |
| `POST /api/ai/ping`  | Tiny live round trip to prove key, model and network work  |
| `POST /api/ai/chat`  | One assistant turn: `{ messages, mode }` → `{ reply, model, finishReason }` |

All need a signed-in session. `ping` has its own tighter per-IP rate limit
(`AI_RATE_LIMIT_*`); `chat` is limited per signed-in user
(`AI_CHAT_RATE_LIMIT_*`).

### Chat

`POST /api/ai/chat` takes the recent conversation, because nothing is stored
on the server:

```json
{ "mode": "voice", "messages": [{ "role": "user", "content": "Hello" }] }
```

- `messages`: 1 to 20 turns, `role` is `user` or `assistant`, the last turn
  must be the user's, each turn 1 to 4,000 characters (control characters
  rejected) and at most 16,000 in total. Clients cannot send `system`
  messages or pick the model; the server adds its own system prompt.
- `mode`: `voice` asks the model for short, plain spoken sentences and caps
  the reply at 300 tokens; `text` (the default) allows longer answers.
- Message content is never logged, only sizes, timings and token usage.

The web app starts in **voice mode**: tap the orb, speak, and the reply is
shown and read aloud. The **Text** toggle switches to a normal message box
(Enter sends, Shift+Enter adds a line). Voice uses the browser's Web Speech
API: speech recognition for input and speech synthesis for replies, so no
audio reaches this backend. Chrome, Edge and Safari support it (Chrome sends
the audio to Google's speech service to transcribe it); in browsers without
it, such as Firefox, the app starts in text mode and explains why. Microphone
access needs `http://localhost` or HTTPS. When no AI provider key is set the
chat shows an "AI is not configured" notice and stays off.

For new features, depend on the `AiClient` type in `src/ai/client.ts` and use
the instance `createApp` receives (`createAiClient` in `src/ai/providers.ts`
builds it from config; tests pass a fake). `chat(messages, options)` returns
`{ content, model, finishReason, usage }` or throws an `AiError` whose `kind`
(`auth`, `rate_limited`, `timeout`, `unavailable`, ...) routes map to fixed
public messages with `sendAiError`, so upstream details and the key never
reach clients or logs. One deadline covers all retries, and a request is
cancelled upstream when the browser disconnects.

## Data sources (Settings)

**Settings > Data sources** connects the assistant to your company's existing
query API, so people can ask business questions in plain language. The app
never connects to the database itself: it only calls a GET endpoint you
already run, which takes a SQL query as a query parameter and returns the
rows as JSON.

How a question is answered:

1. The assistant picks the relevant tables from the schema you imported (an
   extra AI call is used only when the schema is very large).
2. It writes one read-only query in the source's SQL dialect.
3. An independent **SQL guard** (`src/dataSources/sqlGuard.ts`, built on
   `node-sql-parser`) parses the query and refuses anything but a single
   `SELECT`: no writes, DDL, `INTO`, `UNION`, locking clauses, variables or
   unknown functions. Only tables that are switched on and their visible
   columns may be referenced (`*` is refused when a hidden column is in
   scope). A row limit (`LIMIT`, or `TOP` for SQL Server) is always applied
   and the query is regenerated from the parsed tree. A refused query gets
   one repair attempt; if that also fails, nothing is sent.
4. The approved query goes to `GET <endpoint>?<sql param>=<query>` with the
   stored auth header and secret parameters.
5. The assistant answers from the returned rows. The chat shows the query
   that ran and a preview of the rows under each answer.

### Fewer AI calls

Each data question needs up to three AI calls (pick tables on large
schemas, write SQL, write the answer). These skip some of them:

- **Same conversation, same schema**: the approved SQL is reused for
  `DATA_SQL_CACHE_TTL_SECONDS` (1 hour). Editing the source's tables, dialect
  or row limit changes the key, so stale SQL is never reused. The query still
  runs, so the data is current.
- **Same question, same rows**: the written answer is reused for
  `DATA_ANSWER_CACHE_TTL_SECONDS` (10 minutes).
- **Simple results**: no rows, or a single value, are answered with a fixed
  sentence (`Number of paid orders: 2.`) instead of an AI call
  (`DATA_ANSWER_TEMPLATES`).
- **Saved questions** (`DATA_LEARN_EXAMPLES`): a question asked on its own
  that was answered is saved with its SQL (table `data_source_examples`, up
  to 100 per source, removed with the source). Up to three similar saved
  questions are shown to the AI as examples. **Mark query as correct** under
  an answer, or **Verify** under *Settings > Data sources > Saved questions*,
  makes the same question always use that query without asking the AI. A
  reused query is checked by the SQL guard again every time, and if the
  endpoint rejects it a fresh one is written.
- **Big results**: when the rows do not fit in the prompt, the server adds a
  summary computed over all rows (count, sum, min, max and average per
  numeric column; distinct and most common values otherwise).
- **Large schemas**: only the relevant tables are sent (see step 1).

Both caches are in memory, per process, scoped to the user and source, and
bounded in size. The chat shows when a stored query or answer was reused.
Saved questions hold the user's own question text: set
`DATA_LEARN_EXAMPLES=false` if that must not be stored.

Adding a source is a three-step wizard:

- **Connection**: name, GET endpoint URL, the query parameter that carries
  the SQL (default `sql`), the SQL dialect (PostgreSQL, MySQL, MariaDB,
  SQLite or SQL Server), an auth header, optional extra headers and secret
  query parameters (for example `api_key`), and limits: max rows per question,
  timeout, result cache time and requests per minute. **Test connection**
  reads a few rows from the first enabled table (or sends `SELECT 1`) and
  shows the query, status, timing and rows.
- **Tables**: import a schema export (`pg_dump --schema-only`,
  `mysqldump --no-data`, SQLite `.schema`, a SQL Server script with `GO`
  batches, or JSON such as `information_schema.columns` rows or
  `{"tables": [...]}`), from a file or pasted text. Column comments
  (`COMMENT ON`, MySQL `COMMENT '...'`, trailing `--` comments) and foreign
  keys are kept to help the assistant. Re-importing merges: existing tables
  keep their on/off switch and hidden columns. Choose which tables the
  assistant may use, hide sensitive columns, and describe tables in plain words.
- **Review**: a summary of what will be sent and allowed, then save.

The endpoint may answer with an array of row objects, an object with the
array under `data`, `items`, `results`, `rows`, `records`, `content` or
`value` (up to two levels deep), or column-oriented
`{"columns": [...], "rows": [[...], ...]}`.

API (all require sign-in; responses are `Cache-Control: no-store`):

| Method and path                    | What it does                                   |
| ---------------------------------- | ---------------------------------------------- |
| `GET /api/data-sources`            | List your sources, plus limits and defaults    |
| `GET /api/data-sources/:id`        | One source with its tables                     |
| `POST /api/data-sources/parse-schema` | Parse a schema export into tables (nothing is executed) |
| `POST /api/data-sources`           | Create one                                     |
| `PUT /api/data-sources/:id`        | Replace one; `authHeader` omitted keeps the stored header, `null` removes it; a secret sent without `value` keeps the stored value |
| `DELETE /api/data-sources/:id`     | Delete one                                     |
| `POST /api/data-sources/test`      | Test unsaved settings (with `id`, reuses that source's stored secrets) |
| `POST /api/data-sources/:id/test`  | Test a saved source and record the result      |
| `POST /api/ai/chat` with `dataSourceId` | Answer from that source; the reply includes `query: {status, sql, tables, result, cached, queryOrigin, answerOrigin, exampleId}` |
| `GET /api/data-sources/:id/examples` | Saved questions with their SQL, verified first |
| `PATCH /api/data-sources/:id/examples/:exampleId` | `{ "verified": true \| false }` |
| `DELETE /api/data-sources/:id/examples/:exampleId` | Remove a saved question |
| `GET /api/data-sources/:id/feedback` | Rated answers (the source's regression set) |
| `POST /api/ai/feedback` | `{ dataSourceId, question, sql, interpretation?, rating: "up" \| "down", comment? }` |
| `GET /api/admin/metrics` | AI and question metrics (`ADMIN_EMAILS` only) |

Safeguards:

- **Read-only by construction**: the SQL guard above runs on the server for
  every query, independent of the AI, so a misbehaving model or a prompt
  injection cannot send anything but an allowed `SELECT`. Still give the
  endpoint a database user with read-only rights on only the tables it needs.
- **Per-user**: every query filters on the signed-in user's id; another
  user's id answers 404, the same as an unknown one. At most 20 sources each.
- **Secrets**: the auth header, extra headers and secret query parameters are
  encrypted with AES-256-GCM (`DATA_SOURCE_ENCRYPTION_KEY`, bound to the user
  and source id), never returned to the browser (only their names are) and
  never logged; logs record ids, timings and error kinds, not questions, SQL
  or rows. Without the key, secrets are refused. Stored secrets are only sent
  over `https://`, and changing an endpoint's host requires typing them again,
  so a secret cannot be redirected to another server.
- **SSRF**: only `http(s)` URLs without embedded credentials. Loopback,
  private, link-local (including cloud metadata), CGNAT, multicast and other
  reserved addresses are refused, both for IP literals and for every address
  a host name resolves to at connect time (so DNS rebinding cannot get
  around it). Redirects are not followed. For local testing only, set
  `DATA_SOURCE_ALLOW_PRIVATE_HOSTS=true`; the server logs a warning when it is on.
- **Protecting your server**: one deadline per call, retries included
  (`DATA_SOURCE_TIMEOUT_MS`, or the source's own timeout, up to 30 s); up to
  `DATA_SOURCE_MAX_RETRIES` retries with backoff and jitter for network
  errors, 429 (honouring `Retry-After`) and 5xx; a per-source requests-per-minute
  limit; an in-memory result cache keyed by source and exact SQL
  (`DATA_SOURCE_CACHE_MAX_MB`) with concurrent identical queries coalesced;
  a response size cap (`DATA_SOURCE_MAX_RESPONSE_BYTES`, compression refused so
  the cap holds); JSON only; and a per-user limit on connection tests.
- **Query errors**: when the endpoint refuses a query with a 4xx, its short
  reason (from `error`, `message` or `detail`, at most 300 characters) is
  shown to the user and given to the AI, fenced as untrusted text, for one
  corrected query, which goes through the guard again.
- **Prompt injection**: the schema, SQL and rows go inside delimited blocks
  that the model is told to treat strictly as data, and any text inside them
  that looks like a closing tag is defused. Replies are rendered as plain
  text, never HTML.

Sources created before the schema import existed have no tables after the
upgrade: edit each one and import its schema.

### Try it with the mock API

`mock-api/` is a stand-in for a company query API with a sample sales
database (regions, sales reps, 120 customers, 12 products with prices and
costs, 800 orders in 2026 and their line items), for local testing only. It
runs read-only SQLite and accepts only `SELECT`; a refused query gets a 400
with the reason, which the chat shows and the assistant uses to correct the
query once.

1. In `.env`, set `DATA_SOURCE_ALLOW_PRIVATE_HOSTS=true` (the mock is on the
   private Docker network) and make sure `DATA_SOURCE_ENCRYPTION_KEY` is set.
2. Start everything including the mock:
   `docker compose --profile mock up -d --build`
3. In **Settings > Data sources > Add data source**:
   - GET endpoint URL: `http://mock-api:9200/query`
   - SQL query parameter: `sql`, SQL dialect: **SQLite**
   - Header name `Authorization`, value `Bearer mock-token`
   - **Test connection**, then **Next**, import `mock-api/schema.sql`,
     hide `email` and `phone` if you like, **Next**, **Save**.
4. In the chat, pick the source under **Answer from** and ask, for example
   "What is our total profit?" or "Revenue by zone this year?"

Set `DATA_SOURCE_ALLOW_PRIVATE_HOSTS` back to `false` for anything other
than local testing.

To store auth headers, generate a key once and keep it with your other
secrets (losing it means re-entering every header):

```bash
openssl rand -base64 32
```

## Configuration

All configuration comes from environment variables; see each app's
`.env.example`. `.env` files are git-ignored and must never be committed.

### Backend

| Variable               | Default                 | Notes                                                  |
| ---------------------- | ----------------------- | ------------------------------------------------------ |
| `NODE_ENV`             | `development`           | `development`, `test` or `production`                  |
| `PORT`                 | `4000`                  |                                                        |
| `CORS_ORIGINS`         | *(none)*                | Comma-separated exact origins. Wildcards are rejected. |
| `RATE_LIMIT_WINDOW_MS` | `60000`                 | Rate-limit window for `/api` routes                    |
| `RATE_LIMIT_MAX`       | `100`                   | Requests per IP per window                             |
| `BODY_LIMIT`           | `100kb`                 | Max JSON body size                                     |
| `TRUST_PROXY`          | `0`                     | Number of reverse proxies in front of the app          |
| `LOG_LEVEL`            | `info`                  | pino log level                                         |
| `DATABASE_URL`         | *(required)*            | `postgres://user:pass@host:5432/db`                    |
| `DB_POOL_MAX`          | `10`                    | Max database connections per process                   |
| `SESSION_TTL_HOURS`    | `12`                    | Absolute session lifetime                              |
| `SESSION_IDLE_MINUTES` | `60`                    | Session ends after this long without requests          |
| `COOKIE_SECURE`        | `true` in production    | Set `false` only for local plain-http setups           |
| `LOGIN_RATE_LIMIT_WINDOW_MS` | `900000`          | Failed-login window                                    |
| `LOGIN_RATE_LIMIT_MAX` | `10`                    | Failed logins per IP per window                        |

| `XAI_API_KEY`          | *(none)*                | xAI (Grok) key; `GROK_AI_API_KEY` is an alias          |
| `XAI_BASE_URL`         | `https://api.x.ai/v1`   | `https://` only (`http://localhost` allowed)           |
| `XAI_MODEL`            | `grok-4.7`              | Default Grok model id                                  |
| `NVIDIA_API_KEY`       | *(none)*                | NVIDIA NIM key. With no provider key, AI is off.       |
| `NVIDIA_BASE_URL`      | `https://integrate.api.nvidia.com/v1` | `https://` only (`http://localhost` allowed) |
| `NVIDIA_MODEL`         | `nvidia/nemotron-3.5-lightning-30b-a3b` | Default chat model id                            |
| `NVIDIA_TIMEOUT_MS`    | `30000`                 | Deadline per AI call, retries included (max 60000)     |
| `NVIDIA_MAX_RETRIES`   | `1`                     | Retries on 429, 5xx and network errors (max 3)         |
| `NVIDIA_MAX_TOKENS`    | `1024`                  | Cap on generated tokens per plain chat call            |
| `AI_PROVIDER`          | xai if keyed, else nvidia | Provider that answers first                         |
| `AI_FALLBACK_PROVIDER` | the other keyed provider | Takes over on failure; `none` turns it off           |
| `AI_CHAT_MODEL` / `AI_SQL_MODEL` / `AI_ANSWER_MODEL` | provider default | Per-step models on the main provider |
| `AI_FALLBACK_MODEL`    | fallback's default      | Model used on the fallback provider                    |
| `AI_SQL_MAX_TOKENS`    | `4096`                  | Token budget for writing SQL                           |
| `AI_ANSWER_MAX_TOKENS` | `1536`                  | Token budget for the written answer                    |
| `AI_SQL_REASONING_EFFORT` | *(none)*             | Optional `reasoning_effort` for the SQL step           |
| `AI_TIMEOUT_MS` / `AI_MAX_RETRIES` | NVIDIA_* values | Per-call deadline and retries for every provider   |
| `ADMIN_EMAILS`         | *(none)*                | Comma-separated emails that may open the AI metrics    |
| `DATA_SQL_CACHE_TTL_SECONDS` | `3600`            | Reuse SQL for the same conversation and schema (0 = off) |
| `DATA_ANSWER_CACHE_TTL_SECONDS` | `600`          | Reuse the answer for the same question and rows (0 = off) |
| `DATA_LEARN_EXAMPLES`  | `true`                  | Save answered questions as examples; reuse verified ones |
| `DATA_ANSWER_TEMPLATES` | `true`                 | Answer no-row and single-value results without AI      |
| `AI_STREAM_FIRST_TOKEN_MS` | `20000`             | Streamed call: max wait for the first piece (1000 to 60000) |
| `AI_STREAM_IDLE_MS`    | `15000`                 | Streamed call: max quiet time between pieces (1000 to 60000) |
| `AI_BREAKER_FAILURES`  | `5`                     | Failures in a row before a provider is skipped         |
| `AI_BREAKER_COOLDOWN_MS` | `30000`               | How long a failing provider is skipped                 |
| `DATA_QUESTION_DEADLINE_MS` | `90000`            | Deadline for a whole data question (10000 to 110000)   |
| `DATA_QUESTION_MAX_CONCURRENT` | `2`             | Data questions one user may run at once                |
| `AI_RATE_LIMIT_WINDOW_MS` | `60000`              | Window for the AI call limit                           |
| `AI_RATE_LIMIT_MAX`    | `10`                    | AI calls per IP per window                             |
| `AI_CHAT_RATE_LIMIT_WINDOW_MS` | `60000`         | Window for the chat limit                              |
| `AI_CHAT_RATE_LIMIT_MAX` | `20`                  | Chat turns per signed-in user per window               |
| `DATA_SOURCE_ENCRYPTION_KEY` | *(none)*          | 32 bytes, base64. Unset means secrets are refused      |
| `DATA_SOURCE_ALLOW_PRIVATE_HOSTS` | `false`      | `true` lets endpoints reach localhost/private IPs (dev only) |
| `DATA_SOURCE_TIMEOUT_MS` | `15000`               | Default deadline per query call, retries included (1000 to 30000) |
| `DATA_SOURCE_MAX_RETRIES` | `2`                  | Retries for network errors, 429 and 5xx (0 to 3)       |
| `DATA_SOURCE_BODY_LIMIT` | `2mb`                 | Largest request body for saving a source with its schema |
| `DATA_SOURCE_CACHE_MAX_MB` | `50`                | Memory for cached query results                        |
| `DATA_SOURCE_MAX_RESPONSE_BYTES` | `5000000`     | Largest endpoint response accepted                     |
| `DATA_SOURCE_MAX_PROMPT_CHARS` | `60000`         | Schema and rows (JSON text) sent to the model per call |
| `DATA_SOURCE_TEST_RATE_LIMIT_WINDOW_MS` | `60000` | Window for the connection-test limit                  |
| `DATA_SOURCE_TEST_RATE_LIMIT_MAX` | `10`         | Connection tests per user per window                   |

Invalid values stop the server at startup with a message naming the variable
(never its value).

### Frontend

| Variable            | Default                 | Notes                                                       |
| ------------------- | ----------------------- | ----------------------------------------------------------- |
| `VITE_API_BASE_URL` | *(empty = same origin)* | Baked into the bundle at build time. Never put secrets here. |
| `API_PROXY_TARGET`  | `http://localhost:4000` | Dev server proxy target only                                |

## Backend structure

```
backend/src
├── app.ts              # Express app: middleware order and routes
├── server.ts           # Starts the HTTP server, timeouts, graceful shutdown
├── config.ts           # Env parsing and validation (zod)
├── logger.ts           # pino logger with credential redaction
├── db/pool.ts          # PostgreSQL connection pool
├── ai/                 # AI client contract, xAI/NVIDIA clients, failover
├── dataSources/        # Data sources: SSRF guard, fetcher, encryption, prompt
├── auth/               # Password hashing, session tokens, queries, middleware
├── cli/create-user.ts  # Create a user or reset a password
├── middleware/         # Errors, origin (CSRF) check, async wrapper
└── routes/             # /api/health, /api/auth, /api/ai, /api/data-sources
backend/migrations/     # Versioned SQL migrations
```

### Security defaults

- `helmet` with a deny-all CSP (`default-src 'none'`, `frame-ancestors 'none'`),
  HSTS, `nosniff` and `Referrer-Policy: no-referrer`; `X-Powered-By` removed.
- CORS only for origins listed in `CORS_ORIGINS`.
- Rate limiting on all `/api` routes.
- JSON body size limit; malformed or oversized bodies get a 400 or 413.
- Central error handler returns a generic 500 and never exposes stack traces.
- Request and header timeouts against slow clients; graceful shutdown on
  `SIGTERM`/`SIGINT`.
- Structured JSON request logs with `Authorization` and cookie headers redacted.

## Deploying

`docker-compose.yml` is a local stack. For a real deployment:

- Serve over HTTPS and set `COOKIE_SECURE=true` (the default when
  `NODE_ENV=production` outside this compose file). Set `TRUST_PROXY` to the
  number of proxies in front of the API so rate limiting sees real client IPs.
- The frontend image's nginx already sends CSP, `X-Content-Type-Options`,
  `Referrer-Policy`, `X-Frame-Options` and HSTS.
- Use a managed or backed-up PostgreSQL with production-only credentials from
  a secret manager, add `?sslmode=require` to `DATABASE_URL` for remote
  databases, and run the `migrate` step before starting new API versions.
- Rollback: deploy the previous image; if a release added a migration, run
  `db:rollback` only if its down section is safe for the data written since.

## Known limitations

- No sign-up, password reset by email, or multi-factor authentication yet.
  Users are managed with the CLI.
- No roles or permissions: every signed-in user can use every protected route.
- Rate-limit counters are in memory, so limits are per process. Use a shared
  store (e.g. Redis) when running more than one API instance.
- Chat history lives only in the browser tab and is lost on reload. Replies
  arrive whole rather than streamed.
- Voice depends on the browser's Web Speech API; quality and language
  support vary by browser, and it is unavailable in Firefox.
- Data answers depend on the AI writing correct SQL. The guard guarantees a
  query is safe, not that it is right; the chat shows the SQL so it can be
  checked. One query per question, no joins across data sources.
- The answer uses at most the source's row limit; when the limit is reached
  the chat says so. Ask for totals or groupings for large tables.
- The result cache and per-source request limit are in memory, so they are
  per process.
- Login rate limiting is per IP; a distributed attack from many IPs is only
  slowed by the Argon2 cost.
