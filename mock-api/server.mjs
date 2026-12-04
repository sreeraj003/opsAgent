// A stand-in for a company's existing query API, for local development and
// demos only. GET /query?sql=SELECT... runs the query against a small,
// generated SQLite database and returns { "data": [rows] }.
//
// It is deliberately read-only: the database is opened read-only and only
// statements starting with SELECT or WITH are accepted.
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PORT = Number(process.env.PORT ?? 9200);
const HOST = process.env.HOST ?? '0.0.0.0';
const TOKEN = process.env.MOCK_API_TOKEN ?? 'mock-token';
const SQL_PARAM = process.env.MOCK_SQL_PARAM ?? 'sql';
const MAX_ROWS = 5000;

// ---- Build the sample database (same data on every start) ----
const file = join(mkdtempSync(join(tmpdir(), 'mock-api-')), 'company.db');
const seed = new DatabaseSync(file);
seed.exec(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));

let state = 20260101;
const rand = () => ((state = (state * 1103515245 + 12345) % 2147483648) / 2147483648);
const pick = (list) => list[Math.floor(rand() * list.length)];
const day = (start, spanDays) =>
  new Date(Date.UTC(2026, 0, 1) + Math.floor(start + rand() * spanDays) * 86400000).toISOString().slice(0, 10);

const companies = ['Acme', 'Globex', 'Initech', 'Umbrella', 'Hooli', 'Stark', 'Wayne', 'Wonka', 'Tyrell', 'Cyberdyne',
  'Soylent', 'Vandelay', 'Pied Piper', 'Massive Dynamic', 'Oscorp', 'Aperture', 'Black Mesa', 'Gringotts', 'Monarch', 'Nakatomi'];
const suffixes = ['Ltd', 'Inc', 'GmbH', 'Pvt Ltd', 'LLC'];
const insertCustomer = seed.prepare('INSERT INTO customers VALUES (?, ?, ?, ?, ?, ?)');
for (let id = 1; id <= 60; id++) {
  const name = `${pick(companies)} ${pick(suffixes)} ${id}`;
  insertCustomer.run(id, name, pick(['IN', 'IN', 'US', 'US', 'DE', 'GB', 'AE', 'SG']),
    pick(['enterprise', 'mid-market', 'small-business', 'small-business']),
    `contact${id}@example.com`, day(-400, 400));
}

const products = [
  ['Edge Router X2', 'hardware', 420], ['Smart Sensor Pack', 'hardware', 150], ['Rack Server R7', 'hardware', 3200],
  ['Ops Suite Licence', 'software', 900], ['Analytics Add-on', 'software', 350], ['Backup Cloud 1 TB', 'software', 120],
  ['Onboarding Package', 'services', 1500], ['Support Plan Gold', 'services', 2400], ['Training Day', 'services', 800],
  ['Field Visit', 'services', 300],
];
const insertProduct = seed.prepare('INSERT INTO products VALUES (?, ?, ?, ?)');
products.forEach(([name, category, price], i) => insertProduct.run(i + 1, name, category, price));

const insertOrder = seed.prepare('INSERT INTO orders VALUES (?, ?, ?, ?, ?)');
const insertItem = seed.prepare('INSERT INTO order_items VALUES (?, ?, ?, ?, ?)');
let itemId = 1;
seed.exec('BEGIN');
for (let id = 1; id <= 400; id++) {
  let total = 0;
  const lines = 1 + Math.floor(rand() * 3);
  const items = [];
  for (let l = 0; l < lines; l++) {
    const productId = 1 + Math.floor(rand() * products.length);
    const quantity = 1 + Math.floor(rand() * 5);
    const lineTotal = quantity * products[productId - 1][2];
    total += lineTotal;
    items.push([itemId++, id, productId, quantity, lineTotal]);
  }
  insertOrder.run(id, 1 + Math.floor(rand() * 60), day(0, 337),
    pick(['paid', 'paid', 'paid', 'shipped', 'shipped', 'pending', 'cancelled']), total);
  for (const item of items) insertItem.run(...item);
}
seed.exec('COMMIT');
seed.close();

const db = new DatabaseSync(file, { readOnly: true });

// ---- HTTP API ----
function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

http
  .createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname === '/health') return send(res, 200, { status: 'ok' });
    if (req.method !== 'GET' || url.pathname !== '/query') return send(res, 404, { error: 'Use GET /query' });
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(res, 401, { error: 'Missing or wrong bearer token' });

    const sql = url.searchParams.get(SQL_PARAM)?.trim() ?? '';
    if (!sql) return send(res, 400, { error: `Pass the query in the ${SQL_PARAM} parameter` });
    if (!/^(select|with)\b/i.test(sql)) return send(res, 400, { error: 'Only SELECT queries are allowed' });
    try {
      const started = Date.now();
      const rows = db.prepare(sql).all().slice(0, MAX_ROWS);
      console.log(`${new Date().toISOString()} ${rows.length} rows in ${Date.now() - started} ms`);
      send(res, 200, { data: rows });
    } catch (err) {
      send(res, 400, { error: String(err instanceof Error ? err.message : err) });
    }
  })
  .listen(PORT, HOST, () => console.log(`mock-api listening on ${HOST}:${PORT}, GET /query?${SQL_PARAM}=...`));
