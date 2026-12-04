import express from 'express';
import { pino } from 'pino';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { createPool } from './db/pool.js';

const silentLogger = pino({ level: 'silent' });
const DATABASE_URL = 'postgres://user:pass@127.0.0.1:1/unused';

// These tests never reach the database: the pool connects lazily and the
// routes exercised here do not query it.
function makeApp(env: NodeJS.ProcessEnv = {}) {
  const config = loadConfig({
    NODE_ENV: 'test',
    CORS_ORIGINS: 'http://localhost:5173',
    DATABASE_URL,
    ...env,
  });
  return createApp(
    config,
    silentLogger,
    createPool({ databaseUrl: config.databaseUrl, max: 1 }, silentLogger),
  );
}

describe('GET /api/health', () => {
  it('returns ok', async () => {
    const res = await request(makeApp()).get('/api/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
    expect(typeof res.body.uptimeSeconds).toBe('number');
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('sets security headers and hides the framework', async () => {
    const res = await request(makeApp()).get('/api/health');
    expect(res.headers['x-powered-by']).toBeUndefined();
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['content-security-policy']).toContain("default-src 'none'");
    expect(res.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect(res.headers['strict-transport-security']).toBeDefined();
  });
});

describe('CORS', () => {
  it('allows a configured origin', async () => {
    const res = await request(makeApp())
      .get('/api/health')
      .set('Origin', 'http://localhost:5173');
    expect(res.headers['access-control-allow-origin']).toBe('http://localhost:5173');
  });

  it('does not allow an unlisted origin', async () => {
    const res = await request(makeApp()).get('/api/health').set('Origin', 'https://evil.example');
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });
});

describe('origin check', () => {
  it('rejects a state-changing request from an untrusted origin', async () => {
    const res = await request(makeApp())
      .post('/api/auth/logout')
      .set('Origin', 'https://evil.example');
    expect(res.status).toBe(403);
  });

  it('allows a configured origin to reach the route', async () => {
    const res = await request(makeApp())
      .post('/api/health')
      .set('Origin', 'http://localhost:5173');
    expect(res.status).toBe(404);
  });
});

describe('auth without a session', () => {
  it('returns 401 from /api/auth/me', async () => {
    const res = await request(makeApp()).get('/api/auth/me');
    expect(res.status).toBe(401);
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('rejects an invalid login body with 400 before touching the database', async () => {
    const res = await request(makeApp())
      .post('/api/auth/login')
      .send({ email: 'not-an-email', password: 'x' });
    expect(res.status).toBe(400);
  });
});

describe('errors', () => {
  it('returns JSON 404 for unknown routes', async () => {
    const res = await request(makeApp()).get('/nope');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Not found' });
  });

  it('rejects bodies over the size limit', async () => {
    const res = await request(makeApp({ BODY_LIMIT: '10b' }))
      .post('/api/health')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ data: 'x'.repeat(100) }));
    expect(res.status).toBe(413);
  });

  it('rejects malformed JSON with 400', async () => {
    const res = await request(makeApp())
      .post('/api/health')
      .set('Content-Type', 'application/json')
      .send('{bad');
    expect(res.status).toBe(400);
  });

  it('hides internal error details', async () => {
    const app = express();
    const { errorHandler } = await import('./middleware/errors.js');
    const { pinoHttp } = await import('pino-http');
    app.use(pinoHttp({ logger: silentLogger }));
    app.get('/boom', () => {
      throw new Error('secret internal detail');
    });
    app.use(errorHandler);
    const res = await request(app).get('/boom');
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'Internal server error' });
  });
});

describe('rate limiting', () => {
  it('returns 429 after the limit', async () => {
    const app = makeApp({ RATE_LIMIT_MAX: '2' });
    await request(app).get('/api/health').expect(200);
    await request(app).get('/api/health').expect(200);
    const res = await request(app).get('/api/health');
    expect(res.status).toBe(429);
    expect(res.body).toEqual({ error: 'Too many requests' });
  });
});

describe('loadConfig', () => {
  it('applies defaults', () => {
    const config = loadConfig({ DATABASE_URL });
    expect(config.port).toBe(4000);
    expect(config.corsOrigins).toEqual([]);
    expect(config.session.cookieSecure).toBe(false);
    expect(config.session.cookieName).toBe('opsagent_session');
  });

  it('requires DATABASE_URL', () => {
    expect(() => loadConfig({})).toThrow(/DATABASE_URL/);
    expect(() => loadConfig({ DATABASE_URL: 'mysql://x' })).toThrow(/DATABASE_URL/);
  });

  it('uses a Secure __Host- cookie in production', () => {
    const config = loadConfig({ DATABASE_URL, NODE_ENV: 'production' });
    expect(config.session.cookieSecure).toBe(true);
    expect(config.session.cookieName).toBe('__Host-opsagent_session');
  });

  it('rejects a wildcard CORS origin', () => {
    expect(() => loadConfig({ DATABASE_URL, CORS_ORIGINS: '*' })).toThrow(/CORS_ORIGINS/);
  });

  it('rejects an origin with a path', () => {
    expect(() => loadConfig({ DATABASE_URL, CORS_ORIGINS: 'https://a.example/path' })).toThrow(
      /CORS_ORIGINS/,
    );
  });

  it('rejects an invalid port', () => {
    expect(() => loadConfig({ DATABASE_URL, PORT: 'abc' })).toThrow(/PORT/);
  });
});

describe('AI routes in the app', () => {
  it('are mounted behind authentication', async () => {
    const res = await request(makeApp({ NVIDIA_API_KEY: 'nvapi-test-key-0123456789abcdef' })).get(
      '/api/ai/status',
    );
    expect(res.status).toBe(401);
  });
});
