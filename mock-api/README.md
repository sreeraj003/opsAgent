# Mock query API (development only)

A stand-in for a company's existing "run SQL over GET" endpoint, so the
data sources feature can be tried without a real backend. It serves a
generated SQLite sales database (8 regions, 16 sales reps, 120 customers,
12 products with price and cost, 800 orders in 2026 and their line items)
read-only, and accepts only `SELECT`/`WITH` statements.

- Endpoint: `GET /query?sql=<SELECT ...>` with `Authorization: Bearer <token>`
- Response: `{ "data": [ {...}, ... ] }`; a refused query gets 400 `{ "error": "..." }`
- Token: `MOCK_API_TOKEN` (default `mock-token`; not a secret, never reuse it)
- Schema to import: [`schema.sql`](schema.sql)

Run it with the rest of the stack (see the main README, "Try it with the mock API"):

```bash
docker compose --profile mock up -d --build
```

Or on its own: `node server.mjs` (Node 22.13+), listening on port 9200.
