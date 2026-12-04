import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { errorDetail, fetchDataSource } from './fetcher.js';

let server: http.Server;
let base: string;
let lastHeaders: http.IncomingHttpHeaders = {};

beforeAll(async () => {
  server = http.createServer((req, res) => {
    lastHeaders = req.headers;
    switch (req.url) {
      case '/rows':
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ data: [{ id: 1 }, { id: 2 }] }));
        return;
      case '/redirect':
        res.writeHead(302, { Location: 'http://169.254.169.254/' }).end();
        return;
      case '/forbidden':
        res.writeHead(403).end('nope');
        return;
      case '/html':
        res.end('<html></html>');
        return;
      case '/big':
        res.end(JSON.stringify({ blob: 'x'.repeat(5_000) }));
        return;
      case '/stream': {
        // No Content-Length: the cap must hold while streaming.
        res.setHeader('Transfer-Encoding', 'chunked');
        let sent = 0;
        const timer = setInterval(() => {
          res.write('x'.repeat(1_000));
          if ((sent += 1_000) >= 20_000) {
            clearInterval(timer);
            res.end();
          }
        }, 1);
        return;
      }
      case '/slow':
        setTimeout(() => res.end('[]'), 3_000);
        return;
      default:
        res.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

const dev = { allowPrivateHosts: true, timeoutMs: 1_000, maxResponseBytes: 2_000 };

describe('fetchDataSource', () => {
  it('returns parsed JSON and sends the auth header', async () => {
    const result = await fetchDataSource(`${base}/rows`, {
      ...dev,
      headers: { 'X-Api-Key': 'k-123' },
    });
    expect(result.status).toBe(200);
    expect(result.data).toEqual({ data: [{ id: 1 }, { id: 2 }] });
    expect(lastHeaders['x-api-key']).toBe('k-123');
    expect(lastHeaders['accept-encoding']).toBe('identity');
  });

  it('refuses loopback addresses unless private hosts are allowed', async () => {
    await expect(
      fetchDataSource(`${base}/rows`, { ...dev, allowPrivateHosts: false }),
    ).rejects.toMatchObject({ kind: 'invalid_url' });
  });

  it('does not follow redirects', async () => {
    await expect(fetchDataSource(`${base}/redirect`, dev)).rejects.toMatchObject({
      kind: 'redirect',
      upstreamStatus: 302,
    });
  });

  it('reports HTTP errors without the body', async () => {
    const err = await fetchDataSource(`${base}/forbidden`, dev).catch((e: unknown) => e);
    expect(err).toMatchObject({ kind: 'auth', upstreamStatus: 403 });
    expect((err as Error).message).not.toContain('nope');
  });

  it('rejects non-JSON', async () => {
    await expect(fetchDataSource(`${base}/html`, dev)).rejects.toMatchObject({ kind: 'not_json' });
  });

  it('caps the response size by header and while streaming', async () => {
    await expect(fetchDataSource(`${base}/big`, dev)).rejects.toMatchObject({ kind: 'too_large' });
    await expect(fetchDataSource(`${base}/stream`, dev)).rejects.toMatchObject({
      kind: 'too_large',
    });
  });

  it('times out', async () => {
    await expect(fetchDataSource(`${base}/slow`, dev)).rejects.toMatchObject({ kind: 'timeout' });
  });
});

describe('errorDetail', () => {
  it('extracts a short, printable reason from an error body', () => {
    expect(errorDetail('{"error":"no such column: x"}')).toBe('no such column: x');
    expect(errorDetail('{"message":"bad\\nsql"}')).toBe('bad sql');
    expect(errorDetail('{"error":{"message":"syntax error"}}')).toBe('syntax error');
    expect(errorDetail('plain text reason')).toBe('plain text reason');
    expect(errorDetail('<!DOCTYPE html><html>500</html>')).toBeUndefined();
    expect(errorDetail('{"ok":false}')).toBeUndefined();
    expect(errorDetail('x'.repeat(500))).toHaveLength(301);
  });
});

