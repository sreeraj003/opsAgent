/**
 * Data sources end to end against a real PostgreSQL database
 * (TEST_DATABASE_URL, see auth.integration.test.ts), a local HTTP server
 * standing in for the company's SQL-over-GET endpoint, and a scripted AI.
 */
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { runner } from 'node-pg-migrate';
import { pino } from 'pino';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AiClient, ChatMessage } from './ai/client.js';
import { createApp } from './app.js';
import { hashPassword } from './auth/passwords.js';
import { createUser } from './auth/store.js';
import { loadConfig } from './config.js';
import { createPool, type Pool } from './db/pool.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
const silentLogger = pino({ level: 'silent' });
const PASSWORD = 'correct horse battery staple';
const KEY = randomBytes(32).toString('base64');
const TOKEN = 'Bearer super-secret-token-123';
const API_KEY = 'query-secret-456';

const SCHEMA = `
CREATE TABLE public.orders (
  id integer NOT NULL,
  customer_id integer REFERENCES public.customers(id),
  total numeric(10,2), -- order value in USD
  status text -- open | paid
);
CREATE TABLE public.customers (id integer, name text, email text);
`;

describe.skipIf(!databaseUrl)('data sources (PostgreSQL)', () => {
  let pool: Pool;
  let api: http.Server;
  let apiBase: string;
  let seen: { sql: string | null; auth: string | undefined; apiKey: string | null }[] = [];
  let failNext = 0;
  let aiCalls: ChatMessage[][] = [];
  let sqlReplies: string[] = [];
  let answerReplies: string[] = [];

  const aiClient: AiClient = {
    provider: 'nvidia',
    defaultModel: 'test/model',
    chat: vi.fn(async (messages, options) => {
      aiCalls.push([...messages]);
      const system = messages[0]!.content;
      if (system.includes('You write SQL')) {
        // The SQL step is never streamed.
        if (options?.onDelta) throw new Error('the SQL step must not stream');
        const next = sqlReplies.shift() ?? '{"sql": null, "explanation": "none"}';
        // "!cut!" marks a reply cut off at the token limit.
        const cut = next.startsWith('!cut!');
        return { content: cut ? next.slice(5) : next, model: 'm', finishReason: cut ? 'length' : 'stop', usage: null };
      }
      const next = answerReplies.shift() ?? 'Two orders are paid.';
      const cut = next.startsWith('!cut!');
      const content = cut ? next.slice(5) : next;
      // Streamed answers arrive word by word.
      for (const word of content.match(/\S+\s*/g) ?? []) options?.onDelta?.(word);
      return { content, model: 'm', finishReason: cut ? 'length' : 'stop', usage: null };
    }),
  };

  function makeApp(env: NodeJS.ProcessEnv = {}) {
    const config = loadConfig({
      NODE_ENV: 'test',
      DATABASE_URL: databaseUrl,
      DATA_SOURCE_ENCRYPTION_KEY: KEY,
      DATA_SOURCE_ALLOW_PRIVATE_HOSTS: 'true',
      DATA_SOURCE_TIMEOUT_MS: '3000',
      // Most tests check one AI round trip at a time; the memory test turns these on.
      DATA_ANSWER_TEMPLATES: 'false',
      DATA_SQL_CACHE_TTL_SECONDS: '0',
      DATA_ANSWER_CACHE_TTL_SECONDS: '0',
      DATA_LEARN_EXAMPLES: 'false',
      ...env,
    });
    return createApp(config, silentLogger, pool, aiClient);
  }

  async function signIn(app: ReturnType<typeof makeApp>, email: string): Promise<string> {
    await createUser(pool, email, await hashPassword(PASSWORD));
    const res = await request(app).post('/api/auth/login').send({ email, password: PASSWORD });
    const cookies = res.headers['set-cookie'] as unknown as string[];
    return cookies.find((c) => c.startsWith('opsagent_session='))!.split(';')[0]!;
  }

  async function parsedTables(app: ReturnType<typeof makeApp>, cookie: string) {
    const res = await request(app).post('/api/data-sources/parse-schema').set('Cookie', cookie).send({ text: SCHEMA, fileName: 'schema.sql' });
    expect(res.status).toBe(200);
    return res.body.tables.map((t: { columns: { name: string }[] }) => ({
      ...t,
      enabled: true,
      // Customers' email is hidden from the assistant.
      columns: t.columns.map((c) => ({ ...c, hidden: c.name === 'email' })),
    }));
  }

  async function createSource(app: ReturnType<typeof makeApp>, cookie: string, overrides: Record<string, unknown> = {}) {
    const body = {
      name: 'Shop',
      description: 'Shop database',
      endpointUrl: `${apiBase}/query`,
      sqlParam: 'q',
      sqlDialect: 'postgresql',
      maxRows: 50,
      authHeader: { name: 'Authorization', value: TOKEN },
      extraHeaders: [{ name: 'X-Tenant', value: 'acme' }],
      secretQuery: [{ name: 'api_key', value: API_KEY }],
      tables: await parsedTables(app, cookie),
      ...overrides,
    };
    return request(app).post('/api/data-sources').set('Cookie', cookie).send(body);
  }

  function ask(app: ReturnType<typeof makeApp>, cookie: string, id: string, question = 'How many orders are paid?') {
    return request(app)
      .post('/api/ai/chat')
      .set('Cookie', cookie)
      .send({ messages: [{ role: 'user', content: question }], mode: 'text', dataSourceId: id });
  }

  beforeAll(async () => {
    await runner({ databaseUrl: databaseUrl!, dir: 'migrations', direction: 'up', migrationsTable: 'pgmigrations', log: () => {} });
    pool = createPool({ databaseUrl: databaseUrl!, max: 4 }, silentLogger);
    api = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://x');
      seen.push({ sql: url.searchParams.get('q'), auth: req.headers.authorization, apiKey: url.searchParams.get('api_key') });
      if (failNext > 0) {
        failNext--;
        res.writeHead(503).end();
        return;
      }
      if (req.headers.authorization !== TOKEN || url.searchParams.get('api_key') !== API_KEY) {
        res.writeHead(401).end();
        return;
      }
      res.setHeader('Content-Type', 'application/json');
      const sql = url.searchParams.get('q') ?? '';
      if (/sum\("?total"?\)/i.test(sql)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'no such column: total\u0000' }));
        return;
      }
      if (/count/i.test(sql)) {
        res.end(JSON.stringify({ rows: [{ paid: 2 }] }));
      } else {
        res.end(JSON.stringify({ columns: ['id', 'status'], rows: [[1, 'paid'], [2, 'open'], [3, 'paid']] }));
      }
    });
    await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
    apiBase = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    api?.closeAllConnections();
    await new Promise((resolve) => api?.close(resolve));
    await pool?.end();
  });

  beforeEach(async () => {
    await pool.query('TRUNCATE users CASCADE');
    seen = [];
    aiCalls = [];
    sqlReplies = [];
    answerReplies = [];
    failNext = 0;
  });

  it('requires sign-in', async () => {
    const app = makeApp();
    expect((await request(app).get('/api/data-sources')).status).toBe(401);
    expect((await request(app).post('/api/data-sources/parse-schema').send({ text: SCHEMA })).status).toBe(401);
  });

  it('imports a schema, saves it, and never returns or stores secrets in plain text', async () => {
    const app = makeApp();
    const cookie = await signIn(app, 'a@example.com');
    const created = await createSource(app, cookie);
    expect(created.status).toBe(201);
    expect(created.body.dataSource).toMatchObject({
      name: 'Shop',
      authHeaderName: 'Authorization',
      secretNames: { headers: ['X-Tenant'], query: ['api_key'] },
      tableCount: 2,
      enabledTableCount: 2,
    });
    const detail = await request(app).get(`/api/data-sources/${created.body.dataSource.id}`).set('Cookie', cookie);
    expect(detail.body.dataSource.tables[0]).toMatchObject({ name: 'public.orders', columns: expect.arrayContaining([expect.objectContaining({ name: 'total', comment: 'order value in USD' })]) });
    for (const body of [created.body, detail.body, (await request(app).get('/api/data-sources').set('Cookie', cookie)).body]) {
      const text = JSON.stringify(body);
      expect(text).not.toContain('super-secret');
      expect(text).not.toContain(API_KEY);
      expect(text).not.toContain('acme');
    }
    const { rows } = await pool.query<{ auth_header_value: Buffer; secrets: Buffer }>('SELECT auth_header_value, secrets FROM data_sources');
    expect(rows[0]!.auth_header_value.includes(Buffer.from('super-secret'))).toBe(false);
    expect(rows[0]!.secrets.includes(Buffer.from(API_KEY))).toBe(false);
  });

  it('tests a connection before saving and records tests of saved sources', async () => {
    const app = makeApp();
    const cookie = await signIn(app, 'a@example.com');
    const [orders] = await parsedTables(app, cookie);
    const unsaved = await request(app)
      .post('/api/data-sources/test')
      .set('Cookie', cookie)
      .send({
        endpointUrl: `${apiBase}/query`,
        sqlParam: 'q',
        authHeader: { name: 'Authorization', value: TOKEN },
        secretQuery: [{ name: 'api_key', value: API_KEY }],
        probeTable: orders,
      });
    expect(unsaved.status).toBe(200);
    expect(unsaved.body).toMatchObject({ ok: true, rowCount: 3, columns: ['id', 'status'] });
    expect(seen.at(-1)!.sql).toMatch(/^SELECT "id", "customer_id", "total", "status" FROM "public"."orders" LIMIT 5$/);

    const badKey = await request(app)
      .post('/api/data-sources/test')
      .set('Cookie', cookie)
      .send({ endpointUrl: `${apiBase}/query`, sqlParam: 'q' });
    expect(badKey.status).toBe(502);
    expect(badKey.body.kind).toBe('auth');

    const { body } = await createSource(app, cookie);
    const saved = await request(app).post(`/api/data-sources/${body.dataSource.id}/test`).set('Cookie', cookie);
    expect(saved.status).toBe(200);
    const list = await request(app).get('/api/data-sources').set('Cookie', cookie);
    expect(list.body.dataSources[0].lastTest).toMatchObject({ ok: true });
  });

  it('answers a question: AI writes SQL, the guard approves it, the endpoint runs it', async () => {
    const app = makeApp();
    const cookie = await signIn(app, 'a@example.com');
    const { body } = await createSource(app, cookie);
    sqlReplies = ['```json\n{"sql": "SELECT count(*) AS paid FROM orders WHERE status = \'paid\'", "explanation": "Counts paid orders"}\n```'];
    const res = await ask(app, cookie, body.dataSource.id);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      reply: 'Two orders are paid.',
      dataSource: { name: 'Shop' },
      query: { status: 'answered', tables: ['public.orders'], cached: false, result: { columns: ['paid'], rows: [{ paid: 2 }] } },
    });
    expect(res.body.query.sql).toMatch(/LIMIT 50$/);
    // The AI's reading of the question is returned and given to the answer step.
    expect(res.body.query.interpretation).toBe('Counts paid orders');
    expect(aiCalls[1]![0]!.content).toContain('<interpretation>\nCounts paid orders\n</interpretation>');
    // Vague questions are interpreted, not refused.
    expect(aiCalls[0]![0]!.content).toContain('Do not refuse them: pick the most likely business meaning');
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ auth: TOKEN, apiKey: API_KEY });
    expect(seen[0]!.sql).toBe(res.body.query.sql);
    // The SQL prompt carries the visible schema but never hidden columns or secrets.
    const sqlPrompt = aiCalls[0]![0]!.content;
    expect(sqlPrompt).toContain('total numeric(10,2)  -- order value in USD');
    expect(sqlPrompt).not.toContain('email');
    expect(JSON.stringify(aiCalls)).not.toContain('super-secret');

    // The same question again is served from the cache.
    sqlReplies = ['{"sql": "SELECT count(*) AS paid FROM orders WHERE status = \'paid\'"}'];
    const again = await ask(app, cookie, body.dataSource.id);
    expect(again.body.query.cached).toBe(true);
    expect(seen).toHaveLength(1);
  });

  it('nudges once when the model declines a vague question, and keeps a real refusal', async () => {
    const app = makeApp();
    const cookie = await signIn(app, 'a@example.com');
    const { body } = await createSource(app, cookie);
    sqlReplies = [
      '{"sql": null, "explanation": "Ambiguous: who?"}',
      '{"sql": "SELECT count(*) AS paid FROM orders", "explanation": "Orders counted"}',
    ];
    const res = await ask(app, cookie, body.dataSource.id, 'who got less sales');
    expect(res.body.query).toMatchObject({ status: 'answered', interpretation: 'Orders counted' });
    expect(aiCalls[1]!.at(-1)!.content).toMatch(/^Do not refuse because the question is short or vague/);
    expect(aiCalls[0]![0]!.content).toContain('"less", "fewer", "least", "worst", "bottom" or "lowest"');

    aiCalls = [];
    sqlReplies = ['{"sql": null, "explanation": "x"}', '{"sql": null, "explanation": "There is no weather data."}'];
    const refused = await ask(app, cookie, body.dataSource.id, 'what is the weather?');
    expect(refused.body.query.status).toBe('no_query');
    expect(refused.body.reply).toBe('There is no weather data.');
    expect(aiCalls).toHaveLength(2);
  });

  it('retries a cut-off or empty AI reply once, and says so when it stays incomplete', async () => {
    const app = makeApp();
    const cookie = await signIn(app, 'a@example.com');
    const { body } = await createSource(app, cookie, { cacheTtlSeconds: 0 });
    sqlReplies = ['!cut!{"sql": "SELECT count(*) AS paid FROM orders JOIN', '{"sql": "SELECT count(*) AS paid FROM orders"}'];
    answerReplies = ['', 'Two are paid.'];
    const ok = await ask(app, cookie, body.dataSource.id);
    expect(ok.body.query.status).toBe('answered');
    expect(ok.body.reply).toBe('Two are paid.');
    expect(aiCalls).toHaveLength(4);

    sqlReplies = ['!cut!{"sql": "SELECT', '!cut!{"sql": "SEL'];
    const cut = await ask(app, cookie, body.dataSource.id, 'again');
    expect(cut.body.query.status).toBe('failed');
    expect(cut.body.reply).toBe('The AI service sent an incomplete reply, so no query was run. Please ask again.');
  });

  it('streams the written answer and finishes with the full reply', async () => {
    const app = makeApp();
    const cookie = await signIn(app, 'a@example.com');
    const { body } = await createSource(app, cookie, { cacheTtlSeconds: 0 });
    sqlReplies = ['{"sql": "SELECT count(*) AS paid FROM orders"}'];
    // The first answer is cut off, so it is dropped (reset) and retried.
    answerReplies = ['!cut!Two orders', 'Two orders are paid.'];
    const res = await request(app)
      .post('/api/ai/chat')
      .set('Cookie', cookie)
      .set('Accept', 'text/event-stream')
      .buffer(true)
      .parse((response, callback) => {
        let data = '';
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => (data += chunk));
        response.on('end', () => callback(null, data));
      })
      .send({ messages: [{ role: 'user', content: 'How many orders are paid?' }], mode: 'text', dataSourceId: body.dataSource.id });
    expect(res.headers['content-type']).toMatch(/^text\/event-stream/);
    const events = (res.body as string)
      .split('\n\n')
      .filter(Boolean)
      .map((block) => ({ event: block.split('\n')[0]!.slice(7), data: JSON.parse(block.split('\n')[1]!.slice(6)) }));
    expect(events.map((e) => e.event)).toEqual(['delta', 'delta', 'reset', 'delta', 'delta', 'delta', 'delta', 'done']);
    expect(
      events
        .slice(3, -1)
        .map((e) => e.data.text)
        .join(''),
    ).toBe('Two orders are paid.');
    expect(events.at(-1)!.data).toMatchObject({ reply: 'Two orders are paid.', query: { status: 'answered' } });
  });

  it('remembers answered questions: templates, caches, saved and verified queries', async () => {
    const memoryOn = {
      DATA_ANSWER_TEMPLATES: 'true',
      DATA_SQL_CACHE_TTL_SECONDS: '600',
      DATA_ANSWER_CACHE_TTL_SECONDS: '600',
      DATA_LEARN_EXAMPLES: 'true',
    };
    const app = makeApp(memoryOn);
    const cookie = await signIn(app, 'a@example.com');
    const { body } = await createSource(app, cookie, { cacheTtlSeconds: 0 });
    const id = body.dataSource.id as string;

    // A single value is answered from a template: one AI call (the SQL).
    sqlReplies = ['{"sql": "SELECT count(*) AS paid FROM orders", "explanation": "Number of paid orders"}'];
    const first = await ask(app, cookie, id, 'How many orders are paid?');
    expect(first.body.reply).toBe('Number of paid orders: 2.');
    expect(first.body.query).toMatchObject({ queryOrigin: 'ai', answerOrigin: 'template', exampleId: expect.any(String) });
    expect(aiCalls).toHaveLength(1);

    // The same question again reuses the SQL: no AI call at all.
    const again = await ask(app, cookie, id, 'How many orders are paid?');
    expect(again.body.query).toMatchObject({ queryOrigin: 'cache', status: 'answered' });
    expect(aiCalls).toHaveLength(1);

    // Rows that need explaining are written by the AI once, then reused for the same data.
    sqlReplies = ['{"sql": "SELECT id, status FROM orders", "explanation": "All orders"}'];
    answerReplies = ['Three orders: two paid, one open.'];
    const listed = await ask(app, cookie, id, 'List the orders');
    expect(listed.body).toMatchObject({ reply: 'Three orders: two paid, one open.', query: { answerOrigin: 'ai' } });
    const listedAgain = await ask(app, cookie, id, 'List the orders');
    expect(listedAgain.body).toMatchObject({ reply: 'Three orders: two paid, one open.', query: { queryOrigin: 'cache', answerOrigin: 'cache' } });
    expect(aiCalls).toHaveLength(3);

    // Saved questions can be listed, verified and deleted by their owner only.
    const saved = await request(app).get(`/api/data-sources/${id}/examples`).set('Cookie', cookie);
    expect(saved.body.examples.map((e: { question: string }) => e.question).sort()).toEqual(['How many orders are paid?', 'List the orders']);
    const exampleId = first.body.query.exampleId as string;
    const other = await signIn(app, 'b@example.com');
    expect((await request(app).patch(`/api/data-sources/${id}/examples/${exampleId}`).set('Cookie', other).send({ verified: true })).status).toBe(404);
    expect((await request(app).patch(`/api/data-sources/${id}/examples/${exampleId}`).set('Cookie', cookie).send({ verified: 'yes' })).status).toBe(400);
    const verified = await request(app).patch(`/api/data-sources/${id}/examples/${exampleId}`).set('Cookie', cookie).send({ verified: true });
    expect(verified.body.example).toMatchObject({ verified: true, sql: expect.stringMatching(/^SELECT COUNT\(\*\) AS "paid" FROM "orders"/) });

    // A verified query is reused for the same question, even after a restart (fresh caches).
    const restarted = makeApp(memoryOn);
    const reused = await ask(restarted, cookie, id, 'how many orders are PAID');
    expect(reused.body.query).toMatchObject({ queryOrigin: 'verified', exampleId });
    expect(aiCalls).toHaveLength(3);

    // A similar question gets the saved ones as examples in the SQL prompt.
    sqlReplies = ['{"sql": "SELECT count(*) AS open FROM orders", "explanation": "Number of open orders"}'];
    await ask(restarted, cookie, id, 'How many orders are open?');
    const prompt = aiCalls.at(-1)![0]!.content;
    expect(prompt).toContain('<examples>\nQ: How many orders are paid?\nSQL: SELECT COUNT(*) AS "paid" FROM "orders"');

    expect((await request(app).delete(`/api/data-sources/${id}/examples/${exampleId}`).set('Cookie', cookie)).status).toBe(204);
    expect((await request(app).delete(`/api/data-sources/${id}/examples/${exampleId}`).set('Cookie', cookie)).status).toBe(404);
  });

  it('records thumbs up/down as the source regression set, and shows metrics to admins only', async () => {
    const app = makeApp({ ADMIN_EMAILS: 'A@example.com' });
    const cookie = await signIn(app, 'a@example.com');
    const { body } = await createSource(app, cookie);
    const id = body.dataSource.id as string;
    const send = (who: string, payload: object) => request(app).post('/api/ai/feedback').set('Cookie', who).send(payload);
    const up = { dataSourceId: id, question: 'How many orders are paid?', sql: 'SELECT 1', interpretation: 'Paid orders', rating: 'up' };

    expect((await send(cookie, up)).status).toBe(201);
    expect((await send(cookie, { ...up, rating: 'down', comment: 'Wrong table' })).status).toBe(201);
    expect((await send(cookie, { ...up, rating: 'meh' })).status).toBe(400);
    expect((await send(cookie, { ...up, extra: 1 })).status).toBe(400);
    expect((await send(cookie, { ...up, question: 'bad\u0007' })).status).toBe(400);
    const other = await signIn(app, 'b@example.com');
    expect((await send(other, up)).status).toBe(404);

    const set = await request(app).get(`/api/data-sources/${id}/feedback`).set('Cookie', cookie);
    expect(set.body.feedback.map((f: { rating: string }) => f.rating).sort()).toEqual(['down', 'up']);
    expect((await request(app).get(`/api/data-sources/${id}/feedback`).set('Cookie', other)).status).toBe(404);

    // Metrics: admin only, and only counts.
    expect((await request(app).get('/api/auth/me').set('Cookie', cookie)).body.isAdmin).toBe(true);
    expect((await request(app).get('/api/auth/me').set('Cookie', other)).body.isAdmin).toBe(false);
    expect((await request(app).get('/api/admin/metrics').set('Cookie', other)).status).toBe(403);
    sqlReplies = ['{"sql": "SELECT count(*) AS paid FROM orders"}'];
    await ask(app, cookie, id);
    const metrics = await request(app).get('/api/admin/metrics').set('Cookie', cookie);
    expect(metrics.status).toBe(200);
    expect(metrics.body.recent).toMatchObject({ questions: 1, answerRate: 1 });
    expect(metrics.body.totals).toMatchObject({ aiCalls: 2, feedback: { up: 1, down: 1 } });
    expect(JSON.stringify(metrics.body)).not.toMatch(/orders|paid/i);
  });

  it('never sends rejected SQL to the endpoint', async () => {
    const app = makeApp();
    const cookie = await signIn(app, 'a@example.com');
    const { body } = await createSource(app, cookie);
    sqlReplies = ['{"sql": "DELETE FROM orders"}', '{"sql": "SELECT email FROM customers"}'];
    const res = await ask(app, cookie, body.dataSource.id, 'Delete everything');
    expect(res.status).toBe(200);
    expect(res.body.query.status).toBe('rejected');
    expect(res.body.reply).toMatch(/safety check blocked it: The column email is not available/);
    expect(seen).toHaveLength(0);
  });

  it('shows why the endpoint refused a query and lets the AI correct it once', async () => {
    const app = makeApp();
    const cookie = await signIn(app, 'a@example.com');
    const { body } = await createSource(app, cookie);
    sqlReplies = ['{"sql": "SELECT sum(total) AS revenue FROM orders"}', '{"sql": "SELECT count(*) AS paid FROM orders"}'];
    const fixed = await ask(app, cookie, body.dataSource.id, 'Revenue?');
    expect(fixed.body.query).toMatchObject({ status: 'answered', result: { rows: [{ paid: 2 }] } });
    expect(seen).toHaveLength(2);
    // The repair prompt carried the database's reason, fenced as untrusted.
    expect(aiCalls[1]!.at(-1)!.content).toContain('<db_error>no such column: total</db_error>');

    sqlReplies = ['{"sql": "SELECT sum(total) AS a FROM orders"}', '{"sql": "SELECT sum(total) AS b FROM orders"}'];
    const failed = await ask(app, cookie, body.dataSource.id, 'Revenue again?');
    expect(failed.body.query.status).toBe('failed');
    expect(failed.body.reply).toBe(
      'I couldn\'t get the data from "Shop": The server rejected the query (HTTP 400): no such column: total.',
    );
    expect(seen).toHaveLength(4);
  });

  it('retries a failed GET and enforces the per-source request limit', async () => {
    const app = makeApp();
    const cookie = await signIn(app, 'a@example.com');
    const { body } = await createSource(app, cookie, { cacheTtlSeconds: 0, maxRequestsPerMinute: 2 });
    failNext = 1;
    sqlReplies = ['{"sql": "SELECT id, status FROM orders"}'];
    const first = await ask(app, cookie, body.dataSource.id, 'List orders');
    expect(first.body.query.status).toBe('answered');
    expect(seen).toHaveLength(2);

    sqlReplies = ['{"sql": "SELECT id, status FROM orders"}'];
    const limited = await ask(app, cookie, body.dataSource.id, 'List orders again');
    expect(limited.body.query.status).toBe('failed');
    expect(limited.body.reply).toMatch(/limited to 2 requests per minute/);
    expect(seen).toHaveLength(2);
  });

  it('keeps each user’s sources private', async () => {
    const app = makeApp();
    const owner = await signIn(app, 'a@example.com');
    const other = await signIn(app, 'b@example.com');
    const { body } = await createSource(app, owner);
    const id = body.dataSource.id as string;
    expect((await request(app).get('/api/data-sources').set('Cookie', other)).body.dataSources).toEqual([]);
    expect((await request(app).get(`/api/data-sources/${id}`).set('Cookie', other)).status).toBe(404);
    expect((await request(app).put(`/api/data-sources/${id}`).set('Cookie', other).send({ name: 'x', endpointUrl: `${apiBase}/q` })).status).toBe(404);
    expect((await request(app).delete(`/api/data-sources/${id}`).set('Cookie', other)).status).toBe(404);
    expect((await request(app).post(`/api/data-sources/${id}/test`).set('Cookie', other)).status).toBe(404);
    expect((await request(app).post('/api/data-sources/test').set('Cookie', other).send({ id, endpointUrl: `${apiBase}/query` })).status).toBe(404);
    expect((await ask(app, other, id)).status).toBe(404);
    expect(seen).toHaveLength(0);
  });

  it('keeps stored secrets on edit, but not when the host changes', async () => {
    const app = makeApp();
    const cookie = await signIn(app, 'a@example.com');
    const { body } = await createSource(app, cookie);
    const id = body.dataSource.id as string;
    const edit = { name: 'Shop', endpointUrl: `${apiBase}/query`, sqlParam: 'q', extraHeaders: [{ name: 'X-Tenant' }], tables: [] };

    const moved = await request(app).put(`/api/data-sources/${id}`).set('Cookie', cookie).send({ ...edit, endpointUrl: 'https://attacker.example.com/collect' });
    expect(moved.status).toBe(400);
    expect(moved.body.error).toMatch(/Re-enter/);

    const kept = await request(app).put(`/api/data-sources/${id}`).set('Cookie', cookie).send(edit);
    expect(kept.status).toBe(200);
    expect(kept.body.dataSource).toMatchObject({ authHeaderName: 'Authorization', secretNames: { headers: ['X-Tenant'], query: ['api_key'] }, tableCount: 0 });
    const test = await request(app).post(`/api/data-sources/${id}/test`).set('Cookie', cookie);
    expect(test.status).toBe(200);
    expect(seen.at(-1)).toMatchObject({ auth: TOKEN, apiKey: API_KEY, sql: 'SELECT 1 AS "ok" LIMIT 5' });

    const unknown = await request(app).put(`/api/data-sources/${id}`).set('Cookie', cookie).send({ ...edit, extraHeaders: [{ name: 'X-New' }] });
    expect(unknown.status).toBe(400);
    expect(unknown.body.error).toMatch(/Enter a value for the header X-New/);

    const cleared = await request(app).put(`/api/data-sources/${id}`).set('Cookie', cookie).send({ ...edit, authHeader: null, extraHeaders: [], secretQuery: [] });
    expect(cleared.body.dataSource).toMatchObject({ authHeaderName: null, secretNames: { headers: [], query: [] } });
  });

  it('validates input', async () => {
    const app = makeApp();
    const cookie = await signIn(app, 'a@example.com');
    const bad = async (overrides: Record<string, unknown>) => (await createSource(app, cookie, overrides)).status;
    expect(await bad({ endpointUrl: 'file:///etc/passwd' })).toBe(400);
    expect(await bad({ sqlDialect: 'oracle' })).toBe(400);
    expect(await bad({ maxRows: 100000 })).toBe(400);
    expect(await bad({ authHeader: { name: 'Host', value: 'x' } })).toBe(400);
    expect(await bad({ extraHeaders: [{ name: 'Authorization', value: 'x' }] })).toBe(400);
    expect(await bad({ secretQuery: [{ name: 'q', value: 'x' }] })).toBe(400);
    expect(await bad({ tables: [{ name: 't', columns: [] }] })).toBe(400);
    expect(await bad({ extra: true })).toBe(400);
    expect(await bad({})).toBe(201);
    expect(await bad({ name: 'shop' })).toBe(409);
    const parse = await request(app).post('/api/data-sources/parse-schema').set('Cookie', cookie).send({ text: 'SELECT 1;' });
    expect(parse.status).toBe(400);
  });

  it('refuses private hosts and secrets when the server is not set up for them', async () => {
    const app = makeApp({ DATA_SOURCE_ALLOW_PRIVATE_HOSTS: 'false', DATA_SOURCE_ENCRYPTION_KEY: '' });
    const cookie = await signIn(app, 'a@example.com');
    const local = await createSource(app, cookie, { authHeader: undefined, extraHeaders: undefined, secretQuery: undefined });
    expect(local.status).toBe(400);
    expect(local.body.error).toMatch(/Private/);
    const withSecret = await createSource(app, cookie, { endpointUrl: 'https://api.example.com/query' });
    expect(withSecret.status).toBe(400);
    expect(withSecret.body.error).toMatch(/DATA_SOURCE_ENCRYPTION_KEY/);
  });
});
