// A stand-in for a company's existing query API, for local development and
// demos only. GET /query?sql=SELECT... runs the query against a small,
// generated SQLite sales database (regions, sales reps, customers, products,
// orders and order items) and returns { "data": [rows] }.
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

const round2 = (n) => Math.round(n * 100) / 100;

const regions = [
  ['Kerala', 'South', 'India'], ['Karnataka', 'South', 'India'], ['Tamil Nadu', 'South', 'India'],
  ['Maharashtra', 'West', 'India'], ['Delhi NCR', 'North', 'India'], ['West Bengal', 'East', 'India'],
  ['Gulf', 'International', 'United Arab Emirates'], ['Singapore', 'International', 'Singapore'],
];
const cities = [['Kochi', 'Thiruvananthapuram', 'Kozhikode'], ['Bengaluru', 'Mysuru'], ['Chennai', 'Coimbatore'],
  ['Mumbai', 'Pune'], ['New Delhi', 'Gurugram', 'Noida'], ['Kolkata'], ['Dubai', 'Abu Dhabi'], ['Singapore']];
const insertRegion = seed.prepare('INSERT INTO regions VALUES (?, ?, ?, ?)');
regions.forEach(([name, zone, country], i) => insertRegion.run(i + 1, name, zone, country));

const first = ['Arjun', 'Meera', 'Rahul', 'Ananya', 'Vikram', 'Divya', 'Nikhil', 'Sneha', 'Farhan', 'Lakshmi', 'Rohan', 'Priya'];
const last = ['Nair', 'Menon', 'Sharma', 'Iyer', 'Reddy', 'Khan', 'Das', 'Pillai', 'Gupta', 'Varghese'];
const insertRep = seed.prepare('INSERT INTO sales_reps VALUES (?, ?, ?, ?, ?, ?)');
const REPS = 16;
for (let id = 1; id <= REPS; id++) {
  const name = `${pick(first)} ${pick(last)}`;
  insertRep.run(id, name, `rep${id}@example.com`, 1 + ((id - 1) % regions.length), day(-1500, 1400), rand() < 0.85 ? 1 : 0);
}

const companies = ['Acme', 'Globex', 'Initech', 'Umbrella', 'Hooli', 'Stark', 'Wayne', 'Wonka', 'Tyrell', 'Cyberdyne',
  'Soylent', 'Vandelay', 'Pied Piper', 'Massive Dynamic', 'Oscorp', 'Aperture', 'Monarch', 'Nakatomi'];
const suffixes = ['Ltd', 'Pvt Ltd', 'Industries', 'Traders', 'Solutions'];
const insertCustomer = seed.prepare('INSERT INTO customers VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
const CUSTOMERS = 120;
for (let id = 1; id <= CUSTOMERS; id++) {
  const region = 1 + Math.floor(rand() * regions.length);
  insertCustomer.run(id, `${pick(companies)} ${pick(suffixes)} ${id}`,
    pick(['enterprise', 'mid-market', 'small-business', 'small-business']), pick(cities[region - 1]), region,
    `contact${id}@example.com`, `+91-90000${String(10000 + id).slice(-5)}`, day(-700, 900));
}

const products = [
  ['Edge Router X2', 'hardware', 'NetCore', 34000, 24500], ['Smart Sensor Pack', 'hardware', 'Sensify', 12000, 7800],
  ['Rack Server R7', 'hardware', 'Compute One', 265000, 212000], ['Rugged Tablet T8', 'hardware', 'FieldPro', 48000, 36500],
  ['Ops Suite Licence', 'software', 'OpsAgent', 75000, 9000], ['Analytics Add-on', 'software', 'OpsAgent', 29000, 4000],
  ['Backup Cloud 1 TB', 'software', 'SafeVault', 9900, 3100], ['Security Shield', 'software', 'SafeVault', 18500, 5200],
  ['Onboarding Package', 'services', 'OpsAgent', 125000, 70000], ['Support Plan Gold', 'services', 'OpsAgent', 199000, 98000],
  ['Training Day', 'services', 'OpsAgent', 65000, 30000], ['Field Visit', 'services', 'FieldPro', 25000, 14000],
];
const insertProduct = seed.prepare('INSERT INTO products VALUES (?, ?, ?, ?, ?, ?, ?)');
products.forEach(([name, category, brand, price, cost], i) =>
  insertProduct.run(i + 1, name, category, brand, price, cost, i === 3 ? 0 : 1));

const insertOrder = seed.prepare('INSERT INTO orders VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
const insertItem = seed.prepare('INSERT INTO order_items VALUES (?, ?, ?, ?, ?, ?, ?)');
let itemId = 1;
seed.exec('BEGIN');
for (let id = 1; id <= 800; id++) {
  let total = 0;
  const items = [];
  const lines = 1 + Math.floor(rand() * 4);
  for (let l = 0; l < lines; l++) {
    const productId = 1 + Math.floor(rand() * products.length);
    const quantity = 1 + Math.floor(rand() * 6);
    const price = products[productId - 1][3];
    const discount = pick([0, 0, 0, 5, 10, 15, 20]);
    const lineTotal = round2(quantity * price * (1 - discount / 100));
    total += lineTotal;
    items.push([itemId++, id, productId, quantity, price, discount, lineTotal]);
  }
  insertOrder.run(id, 1 + Math.floor(rand() * CUSTOMERS), 1 + Math.floor(rand() * REPS), day(0, 337),
    pick(['delivered', 'delivered', 'paid', 'paid', 'shipped', 'pending', 'cancelled']),
    pick(['online', 'direct', 'direct', 'partner']), pick(['card', 'upi', 'upi', 'bank_transfer', 'invoice']), round2(total));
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
    if (!/^(select|with)\b/i.test(sql)) {
      console.log(`${new Date().toISOString()} rejected: not a SELECT`);
      return send(res, 400, { error: 'Only SELECT queries are allowed' });
    }
    try {
      const started = Date.now();
      const rows = db.prepare(sql).all().slice(0, MAX_ROWS);
      console.log(`${new Date().toISOString()} ${rows.length} rows in ${Date.now() - started} ms`);
      send(res, 200, { data: rows });
    } catch (err) {
      const message = String(err instanceof Error ? err.message : err);
      console.log(`${new Date().toISOString()} rejected: ${message}`);
      send(res, 400, { error: message });
    }
  })
  .listen(PORT, HOST, () => console.log(`mock-api listening on ${HOST}:${PORT}, GET /query?${SQL_PARAM}=...`));
