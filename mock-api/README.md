# Mock query API (development only)

A stand-in for a company's existing "run SQL over GET" endpoint, so the
data sources feature can be tried without a real backend. It serves a
generated SQLite database (60 customers, 10 products, 400 orders in 2026)
read-only, and accepts only `SELECT`/`WITH` statements.

- Endpoint: `GET /query?sql=<SELECT ...>` with `Authorization: Bearer <token>`
- Response: `{ "data": [ {...}, ... ] }`
- Token: `MOCK_API_TOKEN` (default `mock-token`; not a secret, never reuse it)
- Schema to import: [`schema.sql`](schema.sql)

Run it with the rest of the stack (see the main README, "Try it with the mock API"):

```bash
docker compose --profile mock up -d --build
```

Or on its own: `node server.mjs` (Node 22.13+), listening on port 9200.
