import { describe, expect, it, vi } from 'vitest';

// Simulates a public-looking host name that resolves to a private address
// (DNS rebinding / internal DNS): the connect-time check must refuse it.
vi.mock('node:dns', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:dns')>();
  const lookup = (
    hostname: string,
    options: unknown,
    callback: (err: Error | null, addresses: { address: string; family: number }[]) => void,
  ) => {
    if (hostname === 'rebind.example.com') {
      callback(null, [{ address: '10.0.0.5', family: 4 }]);
      return;
    }
    (actual.lookup as unknown as (...args: unknown[]) => void)(hostname, options, callback);
  };
  return { ...actual, default: { ...actual, lookup }, lookup };
});

const { fetchDataSource } = await import('./fetcher.js');

describe('fetchDataSource DNS check', () => {
  it('refuses host names that resolve to private addresses', async () => {
    await expect(
      fetchDataSource('http://rebind.example.com/rows', {
        allowPrivateHosts: false,
        timeoutMs: 2_000,
        maxResponseBytes: 1_000,
      }),
    ).rejects.toMatchObject({ kind: 'blocked_host' });
  });
});
