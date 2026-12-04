# OpsAgent

Starter monorepo with two independent apps:

| Folder      | Stack                                               | Dev URL                 |
| ----------- | --------------------------------------------------- | ----------------------- |
| `backend/`  | Node.js 22, TypeScript, Express 5                   | http://localhost:4000   |
| `frontend/` | React 19, TypeScript, Vite 8                        | http://localhost:5173   |

The frontend calls `GET /api/health` on the backend and shows whether it is online.

## Prerequisites

- Node.js 22.12 or newer (see `.nvmrc`)
- npm 10+

## Getting started

```bash
# Backend
cd backend
cp .env.example .env
npm install
npm run dev          # http://localhost:4000/api/health

# Frontend (second terminal)
cd frontend
cp .env.example .env.local
npm install
npm run dev          # http://localhost:5173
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

The backend also has `npm start` to run the built server from `dist/`.

CI (`.github/workflows/ci.yml`) runs `npm ci`, `npm audit`, lint, type-check,
tests and build for both apps on every pull request.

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

Invalid values stop the server at startup with a message naming the variable.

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
├── middleware/errors.ts
└── routes/health.ts    # GET /api/health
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

This scaffold has no deployment setup yet. When adding one:

- Serve both apps over HTTPS behind a reverse proxy, and set `TRUST_PROXY`
  to the number of proxies so rate limiting sees real client IPs.
- Serve the frontend `dist/` with security headers (CSP,
  `X-Content-Type-Options`, `Referrer-Policy`, `frame-ancestors`), set by the
  host or proxy.
- Run the backend with `NODE_ENV=production npm start` and production-only
  secrets from your platform's secret manager.

## Known limitations

- No authentication, database or deployment config yet; add these as features
  need them.
- The rate limiter keeps counts in memory, so limits are per process. Use a
  shared store (e.g. Redis) when running more than one instance.
