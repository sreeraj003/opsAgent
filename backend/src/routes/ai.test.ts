import express from 'express';
import { pino } from 'pino';
import { pinoHttp } from 'pino-http';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { AiError, type AiClient } from '../ai/client.js';
import { loadConfig } from '../config.js';
import { errorHandler } from '../middleware/errors.js';
import { aiRouter } from './ai.js';

const config = loadConfig({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgres://u:p@127.0.0.1:1/db',
  AI_RATE_LIMIT_MAX: '2',
});

function fakeClient(chat: AiClient['chat']): AiClient {
  return { provider: 'nvidia', defaultModel: 'test/model', chat: vi.fn(chat) };
}

// Mounts the router behind a stand-in for the session middleware, so these
// tests need no database. requireAuth itself is still exercised.
function makeApp(aiClient: AiClient | undefined, signedIn = true) {
  const app = express();
  app.use(pinoHttp({ logger: pino({ level: 'silent' }) }));
  app.use((req, _res, next) => {
    if (signedIn) req.user = { id: '1', email: 'a@example.com' };
    next();
  });
  app.use('/api/ai', aiRouter(aiClient, config));
  app.use(errorHandler);
  return app;
}

describe('AI routes', () => {
  it('require a signed-in user', async () => {
    const app = makeApp(
      fakeClient(async () => ({ content: 'pong', model: 'm', finishReason: null, usage: null })),
      false,
    );
    expect((await request(app).get('/api/ai/status')).status).toBe(401);
    expect((await request(app).post('/api/ai/ping')).status).toBe(401);
  });

  it('report status without calling the provider', async () => {
    const client = fakeClient(async () => {
      throw new Error('should not be called');
    });
    const res = await request(makeApp(client)).get('/api/ai/status');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual({ configured: true, provider: 'nvidia', model: 'test/model' });
    expect(client.chat).not.toHaveBeenCalled();
  });

  it('report not configured when there is no key', async () => {
    const app = makeApp(undefined);
    expect((await request(app).get('/api/ai/status')).body.configured).toBe(false);
    const ping = await request(app).post('/api/ai/ping');
    expect(ping.status).toBe(503);
    expect(ping.body.error).toBe('AI is not configured on this server');
  });

  it('ping returns the model reply', async () => {
    const client = fakeClient(async () => ({
      content: ' pong\n',
      model: 'test/model',
      finishReason: 'stop',
      usage: null,
    }));
    const res = await request(makeApp(client)).post('/api/ai/ping');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      ok: true,
      provider: 'nvidia',
      model: 'test/model',
      reply: 'pong',
    });
    expect(typeof res.body.latencyMs).toBe('number');
  });

  it('maps provider errors to fixed public messages', async () => {
    const client = fakeClient(async () => {
      throw new AiError('auth', 'NVIDIA API rejected the API key (HTTP 401)', { status: 401 });
    });
    const res = await request(makeApp(client)).post('/api/ai/ping');
    expect(res.status).toBe(502);
    expect(res.body).toEqual({ error: 'AI provider rejected the server credentials' });
  });

  it('maps a timeout to 504', async () => {
    const client = fakeClient(async () => {
      throw new AiError('timeout', 'NVIDIA API timed out');
    });
    expect((await request(makeApp(client)).post('/api/ai/ping')).status).toBe(504);
  });

  it('rate limits ping', async () => {
    const app = makeApp(
      fakeClient(async () => ({ content: 'pong', model: 'm', finishReason: null, usage: null })),
    );
    expect((await request(app).post('/api/ai/ping')).status).toBe(200);
    expect((await request(app).post('/api/ai/ping')).status).toBe(200);
    expect((await request(app).post('/api/ai/ping')).status).toBe(429);
  });
});
