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

## AI (NVIDIA NIM)

The backend talks to [NVIDIA NIM](https://build.nvidia.com) through its
OpenAI-compatible API (`POST {NVIDIA_BASE_URL}/chat/completions`, Bearer
auth). It uses Node's built-in `fetch`, so there is no SDK dependency.

1. Get a key at build.nvidia.com (it starts with `nvapi-`).
2. Put it in `backend/.env` (local dev) or the root `.env` (Docker) as
   `NVIDIA_API_KEY`, then restart the backend.
3. Sign in and call `POST /api/ai/ping`; it sends a one-word prompt and
   returns the model, reply and latency.

| Endpoint             | Purpose                                                    |
| -------------------- | ---------------------------------------------------------- |
| `GET /api/ai/status` | `{ configured, provider, model }`, no upstream call        |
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
access needs `http://localhost` or HTTPS. When `NVIDIA_API_KEY` is unset the
chat shows an "AI is not configured" notice and stays off.

For new features, depend on the `AiClient` type in `src/ai/client.ts` and use
the instance `createApp` receives (`createAiClient` in `src/ai/nvidia.ts`
builds it from config; tests pass a fake). `chat(messages, options)` returns
`{ content, model, finishReason, usage }` or throws an `AiError` whose `kind`
(`auth`, `rate_limited`, `timeout`, `unavailable`, ...) routes map to fixed
public messages with `sendAiError`, so upstream details and the key never
reach clients or logs. One deadline covers all retries, and a request is
cancelled upstream when the browser disconnects.

## Data sources (Settings)

**Settings > Data sources** lets each signed-in user connect a table through
a GET API and then ask the assistant about its data. A data source has:

- a **name** and optional description,
- a **GET endpoint URL** that returns the table's rows as JSON: either an
  array, or an object with the array under `data`, `items`, `results`,
  `rows`, `records`, `content` or `value` (up to two levels deep),
- the **table schema** as text, typically a `CREATE TABLE` statement or a
  column list, ideally with a short comment per column,
- an optional **auth header** (for example `Authorization: Bearer ...` or
  `X-Api-Key: ...`).

**Test** calls the endpoint once and shows the status, row count, size and a
sample. In the chat, **Answer from** picks a source; each question then makes
the backend GET the endpoint, put the schema and as many whole rows as fit in
`DATA_SOURCE_MAX_PROMPT_CHARS` into the system prompt, and ask the model to
answer only from that data. The reply says which source and how many rows were
used, including when not all rows fit.

API (all require sign-in; responses are `Cache-Control: no-store`):

| Method and path                    | What it does                                   |
| ---------------------------------- | ---------------------------------------------- |
| `GET /api/data-sources`            | List your sources                              |
| `POST /api/data-sources`           | Create one                                     |
| `PUT /api/data-sources/:id`        | Replace one; `authHeader` omitted keeps the stored header, `null` removes it |
| `DELETE /api/data-sources/:id`     | Delete one                                     |
| `POST /api/data-sources/:id/test`  | Fetch once and report what the assistant sees  |
| `POST /api/ai/chat` with `dataSourceId` | Answer from that source                   |

Safeguards:

- **Per-user**: every query filters on the signed-in user's id; another
  user's id answers 404, the same as an unknown one. At most 20 sources each.
- **Secrets**: auth header values are encrypted with AES-256-GCM
  (`DATA_SOURCE_ENCRYPTION_KEY`, bound to the user and source id) and never
  returned to the browser or written to logs. Without the key, auth headers
  are refused. A stored header is only sent over `https://`, and changing an
  endpoint's host requires typing the value again, so a secret cannot be
  redirected to another server.
- **SSRF**: only `http(s)` URLs without embedded credentials. Loopback,
  private, link-local (including cloud metadata), CGNAT, multicast and other
  reserved addresses are refused, both for IP literals and for every address
  a host name resolves to at connect time (so DNS rebinding cannot get
  around it). Redirects are not followed. For local testing only, set
  `DATA_SOURCE_ALLOW_PRIVATE_HOSTS=true`; the server logs a warning when it is on.
- **Limits**: one deadline per fetch (`DATA_SOURCE_TIMEOUT_MS`, at most 10 s,
  so fetch plus AI fit in the 30 s request timeout), a response size cap
  (`DATA_SOURCE_MAX_RESPONSE_BYTES`, compression refused so the cap holds),
  JSON only, and a per-user limit on connection tests.
- **Prompt injection**: the schema and data go inside delimited blocks that
  the model is told to treat strictly as data, and any text inside them that
  looks like a closing tag is defused. The model has no tools, so injected
  text can at worst skew an answer; it cannot make the server do anything.
  Replies are rendered as plain text, never HTML.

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

| `NVIDIA_API_KEY`       | *(none)*                | NVIDIA NIM key. Unset means AI is off.                 |
| `NVIDIA_BASE_URL`      | `https://integrate.api.nvidia.com/v1` | `https://` only (`http://localhost` allowed) |
| `NVIDIA_MODEL`         | `nvidia/nemotron-3.5-lightning-30b-a3b` | Default chat model id                            |
| `NVIDIA_TIMEOUT_MS`    | `20000`                 | Deadline per AI call, retries included (max 25000)     |
| `NVIDIA_MAX_RETRIES`   | `1`                     | Retries on 429, 5xx and network errors (max 3)         |
| `NVIDIA_MAX_TOKENS`    | `1024`                  | Cap on generated tokens per call                       |
| `AI_RATE_LIMIT_WINDOW_MS` | `60000`              | Window for the AI call limit                           |
| `AI_RATE_LIMIT_MAX`    | `10`                    | AI calls per IP per window                             |
| `AI_CHAT_RATE_LIMIT_WINDOW_MS` | `60000`         | Window for the chat limit                              |
| `AI_CHAT_RATE_LIMIT_MAX` | `20`                  | Chat turns per signed-in user per window               |
| `DATA_SOURCE_ENCRYPTION_KEY` | *(none)*          | 32 bytes, base64. Unset means auth headers are refused |
| `DATA_SOURCE_ALLOW_PRIVATE_HOSTS` | `false`      | `true` lets endpoints reach localhost/private IPs (dev only) |
| `DATA_SOURCE_TIMEOUT_MS` | `8000`                | Deadline per endpoint fetch (1000 to 10000)            |
| `DATA_SOURCE_MAX_RESPONSE_BYTES` | `2000000`     | Largest endpoint response accepted                     |
| `DATA_SOURCE_MAX_PROMPT_CHARS` | `60000`         | How much of the data (JSON text) goes to the model     |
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
├── ai/                 # AI client contract and NVIDIA NIM implementation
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
- Data sources answer from whatever fits in the model's context
  (`DATA_SOURCE_MAX_PROMPT_CHARS`); for large tables, point the endpoint at a
  filtered or aggregated view. The assistant always calls the saved URL as
  is; it cannot page through or filter the API by itself yet.
- Login rate limiting is per IP; a distributed attack from many IPs is only
  slowed by the Argon2 cost.
