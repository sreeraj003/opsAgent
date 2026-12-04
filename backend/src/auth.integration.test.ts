/**
 * End-to-end auth tests against a real PostgreSQL database.
 *
 * Set TEST_DATABASE_URL to a throwaway database (its tables are truncated).
 * CI provides one; locally: `docker compose up -d db` and see README.
 */
import { runner } from 'node-pg-migrate';
import { pino } from 'pino';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from './app.js';
import { hashPassword } from './auth/passwords.js';
import { createUser } from './auth/store.js';
import { loadConfig } from './config.js';
import { createPool, type Pool } from './db/pool.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
const silentLogger = pino({ level: 'silent' });
const EMAIL = 'Admin@Example.com';
const PASSWORD = 'correct horse battery staple';

describe.skipIf(!databaseUrl)('auth flow (PostgreSQL)', () => {
  let pool: Pool;

  function makeApp(env: NodeJS.ProcessEnv = {}) {
    const config = loadConfig({
      NODE_ENV: 'test',
      CORS_ORIGINS: 'http://localhost:5173',
      DATABASE_URL: databaseUrl,
      ...env,
    });
    return createApp(config, silentLogger, pool);
  }

  function sessionCookie(res: request.Response): string {
    const cookies = res.headers['set-cookie'] as unknown as string[] | undefined;
    const cookie = cookies?.find((c) => c.startsWith('opsagent_session='));
    if (!cookie) throw new Error('No session cookie set');
    return cookie.split(';')[0]!;
  }

  async function login(app = makeApp(), password = PASSWORD) {
    return request(app).post('/api/auth/login').send({ email: EMAIL, password });
  }

  beforeAll(async () => {
    await runner({
      databaseUrl: databaseUrl!,
      dir: 'migrations',
      direction: 'up',
      migrationsTable: 'pgmigrations',
      log: () => {},
    });
    pool = createPool({ databaseUrl: databaseUrl!, max: 2 }, silentLogger);
  });

  afterAll(async () => {
    await pool?.end();
  });

  beforeEach(async () => {
    await pool.query('TRUNCATE users CASCADE');
    await createUser(pool, EMAIL, await hashPassword(PASSWORD));
  });

  it('signs in, reports the session, and signs out', async () => {
    const app = makeApp();
    const res = await login(app);
    expect(res.status).toBe(200);
    expect(res.body.user.email).toBe('admin@example.com');
    expect(res.body.user).not.toHaveProperty('passwordHash');

    const setCookie = (res.headers['set-cookie'] as unknown as string[])[0]!;
    expect(setCookie).toMatch(/HttpOnly/);
    expect(setCookie).toMatch(/SameSite=Strict/);
    expect(setCookie).toMatch(/Path=\//);

    const cookie = sessionCookie(res);
    const me = await request(app).get('/api/auth/me').set('Cookie', cookie);
    expect(me.status).toBe(200);
    expect(me.body.user.email).toBe('admin@example.com');

    const out = await request(app).post('/api/auth/logout').set('Cookie', cookie);
    expect(out.status).toBe(204);

    const after = await request(app).get('/api/auth/me').set('Cookie', cookie);
    expect(after.status).toBe(401);
  });

  it('stores only a hash of the session token', async () => {
    const res = await login();
    const token = sessionCookie(res).split('=')[1]!;
    const { rows } = await pool.query<{ token_hash: Buffer }>('SELECT token_hash FROM sessions');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.token_hash.toString('base64url')).not.toBe(token);
  });

  it('gives the same error for a wrong password and an unknown email', async () => {
    const wrong = await login(makeApp(), 'wrong password here');
    const unknown = await request(makeApp())
      .post('/api/auth/login')
      .send({ email: 'nobody@example.com', password: PASSWORD });
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrong.body).toEqual(unknown.body);
    expect(wrong.headers['set-cookie']).toBeUndefined();
  });

  it('issues a new token on each login and revokes the previous one', async () => {
    const app = makeApp();
    const first = sessionCookie(await login(app));
    const second = sessionCookie(
      await request(app)
        .post('/api/auth/login')
        .set('Cookie', first)
        .send({ email: EMAIL, password: PASSWORD }),
    );
    expect(second).not.toBe(first);
    expect((await request(app).get('/api/auth/me').set('Cookie', first)).status).toBe(401);
    expect((await request(app).get('/api/auth/me').set('Cookie', second)).status).toBe(200);
  });

  it('rejects an expired session', async () => {
    const app = makeApp();
    const cookie = sessionCookie(await login(app));
    await pool.query("UPDATE sessions SET expires_at = now() - interval '1 second'");
    const res = await request(app).get('/api/auth/me').set('Cookie', cookie);
    expect(res.status).toBe(401);
  });

  it('rejects an idle session', async () => {
    const app = makeApp({ SESSION_IDLE_MINUTES: '5' });
    const cookie = sessionCookie(await login(app));
    await pool.query("UPDATE sessions SET last_seen_at = now() - interval '6 minutes'");
    const res = await request(app).get('/api/auth/me').set('Cookie', cookie);
    expect(res.status).toBe(401);
  });

  it('rate-limits failed logins', async () => {
    const app = makeApp({ LOGIN_RATE_LIMIT_MAX: '2' });
    await login(app, 'wrong password 1');
    await login(app, 'wrong password 2');
    const res = await login(app, 'wrong password 3');
    expect(res.status).toBe(429);
  });

  it('blocks login from an untrusted origin', async () => {
    const res = await request(makeApp())
      .post('/api/auth/login')
      .set('Origin', 'https://evil.example')
      .send({ email: EMAIL, password: PASSWORD });
    expect(res.status).toBe(403);
  });
});
