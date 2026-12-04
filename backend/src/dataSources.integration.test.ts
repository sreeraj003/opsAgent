/**
 * Data source settings and chat-with-data tests against a real PostgreSQL
 * database (TEST_DATABASE_URL, see auth.integration.test.ts) and a local
 * HTTP server standing in for the user's GET API.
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
const SECRET = 'Bearer super-secret-token-123';

describe.skipIf(!databaseUrl)('data sources (PostgreSQL)', () => {
  let pool: Pool;
  let api: http.Server;
  let apiBase: string;
  let lastAuth: string | undefined;
  const aiCalls: ChatMessage[][] = [];

  const aiClient: AiClient = {
    provider: 'nvidia',
    defaultModel: 'test/model',
    chat: vi.fn(async (messages) => {
      aiCalls.push([...messages]);
      return { content: 'There are 3 orders.', model: 'test/model', finishReason: 'stop', usage: null };
    }),
  };

  function makeApp(env: NodeJS.ProcessEnv = {}) {
    const config = loadConfig({
      NODE_ENV: 'test',
      DATABASE_URL: databaseUrl,
      DATA_SOURCE_ENCRYPTION_KEY: KEY,
      DATA_SOURCE_ALLOW_PRIVATE_HOSTS: 'true',
      DATA_SOURCE_TIMEOUT_MS: '2000',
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

  function sourceBody(overrides: Record<string, unknown> = {}) {
    return {
      name: 'Orders',
      description: 'Customer orders',
      tableSchema: 'CREATE TABLE orders (id int, customer text, total numeric, status text);',
      endpointUrl: `${apiBase}/orders`,
      authHeader: { name: 'Authorization', value: SECRET },
      ...overrides,
    };
  }

  beforeAll(async () => {
    await runner({
      databaseUrl: databaseUrl!,
      dir: 'migrations',
      direction: 'up',
      migrationsTable: 'pgmigrations',
      log: () => {},
    });
    pool = createPool({ databaseUrl: databaseUrl!, max: 4 }, silentLogger);
    api = http.createServer((req, res) => {
      lastAuth = req.headers.authorization;
      if (req.url === '/orders') {
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            data: [
              { id: 1, customer: 'Acme', total: 120, status: 'paid' },
              { id: 2, customer: 'Globex', total: 80, status: 'open' },
              { id: 3, customer: 'Initech', total: 45, status: 'paid' },
            ],
          }),
        );
        return;
      }
      res.writeHead(500).end();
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
    aiCalls.length = 0;
    lastAuth = undefined;
  });

  it('requires sign-in', async () => {
    const app = makeApp();
    expect((await request(app).get('/api/data-sources')).status).toBe(401);
    expect((await request(app).post('/api/data-sources').send(sourceBody())).status).toBe(401);
  });

  it('creates a source and never returns or stores the header in plain text', async () => {
    const app = makeApp();
    const cookie = await signIn(app, 'a@example.com');
    const created = await request(app).post('/api/data-sources').set('Cookie', cookie).send(sourceBody());
    expect(created.status).toBe(201);
    expect(created.body.dataSource).toMatchObject({ name: 'Orders', authHeaderName: 'Authorization' });
    expect(JSON.stringify(created.body)).not.toContain('super-secret');

    const list = await request(app).get('/api/data-sources').set('Cookie', cookie);
    expect(list.status).toBe(200);
    expect(list.headers['cache-control']).toBe('no-store');
    expect(list.body.dataSources).toHaveLength(1);
    expect(list.body.authHeadersEnabled).toBe(true);
    expect(JSON.stringify(list.body)).not.toContain('super-secret');

    const { rows } = await pool.query<{ auth_header_value: Buffer }>(
      'SELECT auth_header_value FROM data_sources',
    );
    expect(rows[0]!.auth_header_value.includes(Buffer.from('super-secret'))).toBe(false);
  });

  it('tests the connection with the decrypted header', async () => {
    const app = makeApp();
    const cookie = await signIn(app, 'a@example.com');
    const { body } = await request(app).post('/api/data-sources').set('Cookie', cookie).send(sourceBody());
    const test = await request(app)
      .post(`/api/data-sources/${body.dataSource.id}/test`)
      .set('Cookie', cookie);
    expect(test.status).toBe(200);
    expect(test.body).toMatchObject({ ok: true, status: 200, totalRows: 3, truncatedForAi: false });
    expect(test.body.sample).toContain('Acme');
    expect(lastAuth).toBe(SECRET);
  });

  it('answers chat questions from the fetched data', async () => {
    const app = makeApp();
    const cookie = await signIn(app, 'a@example.com');
    const { body } = await request(app).post('/api/data-sources').set('Cookie', cookie).send(sourceBody());
    const chat = await request(app)
      .post('/api/ai/chat')
      .set('Cookie', cookie)
      .send({
        messages: [{ role: 'user', content: 'How many orders are paid?' }],
        mode: 'text',
        dataSourceId: body.dataSource.id,
      });
    expect(chat.status).toBe(200);
    expect(chat.body).toMatchObject({
      reply: 'There are 3 orders.',
      dataSource: { name: 'Orders', totalRows: 3, includedRows: 3, truncated: false },
    });
    const system = aiCalls[0]![0]!;
    expect(system.role).toBe('system');
    expect(system.content).toContain('CREATE TABLE orders');
    expect(system.content).toContain('"customer":"Initech"');
    expect(system.content).toContain('untrusted');
    // The secret never reaches the model.
    expect(system.content).not.toContain('super-secret');
  });

  it('keeps each user’s sources private', async () => {
    const app = makeApp();
    const owner = await signIn(app, 'a@example.com');
    const other = await signIn(app, 'b@example.com');
    const { body } = await request(app).post('/api/data-sources').set('Cookie', owner).send(sourceBody());
    const id = body.dataSource.id as string;

    expect((await request(app).get('/api/data-sources').set('Cookie', other)).body.dataSources).toEqual([]);
    expect(
      (await request(app).put(`/api/data-sources/${id}`).set('Cookie', other).send(sourceBody())).status,
    ).toBe(404);
    expect((await request(app).delete(`/api/data-sources/${id}`).set('Cookie', other)).status).toBe(404);
    expect((await request(app).post(`/api/data-sources/${id}/test`).set('Cookie', other)).status).toBe(404);
    const chat = await request(app)
      .post('/api/ai/chat')
      .set('Cookie', other)
      .send({ messages: [{ role: 'user', content: 'hi' }], dataSourceId: id });
    expect(chat.status).toBe(404);
    expect(lastAuth).toBeUndefined();
    expect(aiCalls).toHaveLength(0);
  });

  it('validates input', async () => {
    const app = makeApp();
    const cookie = await signIn(app, 'a@example.com');
    const post = (body: unknown) =>
      request(app).post('/api/data-sources').set('Cookie', cookie).send(body as object);

    expect((await post(sourceBody({ endpointUrl: 'file:///etc/passwd' }))).status).toBe(400);
    expect((await post(sourceBody({ name: '' }))).status).toBe(400);
    expect((await post(sourceBody({ tableSchema: '' }))).status).toBe(400);
    expect((await post(sourceBody({ authHeader: { name: 'Host', value: 'x' } }))).status).toBe(400);
    expect((await post(sourceBody({ authHeader: { name: 'X-Key', value: 'a\r\nb' } }))).status).toBe(400);
    expect((await post(sourceBody({ extra: true }))).status).toBe(400);
    expect((await post(sourceBody())).status).toBe(201);
    expect((await post(sourceBody({ name: 'orders' }))).status).toBe(409);
    expect((await request(app).put('/api/data-sources/not-a-uuid').set('Cookie', cookie).send(sourceBody())).status).toBe(404);
  });

  it('requires re-entering the header when the host changes, and can remove it', async () => {
    const app = makeApp();
    const cookie = await signIn(app, 'a@example.com');
    const { body } = await request(app).post('/api/data-sources').set('Cookie', cookie).send(sourceBody());
    const id = body.dataSource.id as string;
    const { authHeader: _drop, ...withoutHeader } = sourceBody();

    const moved = await request(app)
      .put(`/api/data-sources/${id}`)
      .set('Cookie', cookie)
      .send({ ...withoutHeader, endpointUrl: 'https://attacker.example.com/collect' });
    expect(moved.status).toBe(400);
    expect(moved.body.error).toMatch(/Re-enter/);

    const renamed = await request(app)
      .put(`/api/data-sources/${id}`)
      .set('Cookie', cookie)
      .send({ ...withoutHeader, name: 'All orders' });
    expect(renamed.status).toBe(200);
    expect(renamed.body.dataSource).toMatchObject({ name: 'All orders', authHeaderName: 'Authorization' });

    const cleared = await request(app)
      .put(`/api/data-sources/${id}`)
      .set('Cookie', cookie)
      .send({ ...withoutHeader, authHeader: null });
    expect(cleared.body.dataSource.authHeaderName).toBeNull();

    expect((await request(app).delete(`/api/data-sources/${id}`).set('Cookie', cookie)).status).toBe(204);
    expect((await request(app).delete(`/api/data-sources/${id}`).set('Cookie', cookie)).status).toBe(404);
  });

  it('refuses private hosts and headers when the server is not set up for them', async () => {
    const app = makeApp({ DATA_SOURCE_ALLOW_PRIVATE_HOSTS: 'false', DATA_SOURCE_ENCRYPTION_KEY: '' });
    const cookie = await signIn(app, 'a@example.com');
    const local = await request(app)
      .post('/api/data-sources')
      .set('Cookie', cookie)
      .send(sourceBody({ authHeader: undefined }));
    expect(local.status).toBe(400);
    expect(local.body.error).toMatch(/Private/);

    const withHeader = await request(app)
      .post('/api/data-sources')
      .set('Cookie', cookie)
      .send(sourceBody({ endpointUrl: 'https://api.example.com/orders' }));
    expect(withHeader.status).toBe(400);
    expect(withHeader.body.error).toMatch(/DATA_SOURCE_ENCRYPTION_KEY/);
  });
});
