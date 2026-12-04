import { describe, expect, it } from 'vitest';
import { EndpointUrlError, isBlockedAddress, parseEndpointUrl } from './urlGuard.js';

const strict = { allowPrivateHosts: false };

describe('isBlockedAddress', () => {
  it.each([
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.1',
    '192.168.1.10',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '224.0.0.1',
    '::1',
    '::',
    'fe80::1',
    'fd00::1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:a9fe:a9fe',
    'not-an-ip',
  ])('blocks %s', (address) => {
    expect(isBlockedAddress(address)).toBe(true);
  });

  it.each(['8.8.8.8', '93.184.215.14', '2606:4700:4700::1111', '::ffff:8.8.8.8'])(
    'allows public %s',
    (address) => {
      expect(isBlockedAddress(address)).toBe(false);
    },
  );
});

describe('parseEndpointUrl', () => {
  it('accepts public http(s) URLs and drops the fragment', () => {
    expect(parseEndpointUrl('https://api.example.com/v1/orders?limit=50#x', strict).toString()).toBe(
      'https://api.example.com/v1/orders?limit=50',
    );
    expect(parseEndpointUrl('http://8.8.8.8/data', strict).hostname).toBe('8.8.8.8');
  });

  it.each([
    'ftp://example.com/x',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'not a url',
    'https://user:pass@example.com/',
    'http://localhost:3000/rows',
    'http://api.localhost/rows',
    'http://printer.local/',
    'http://metadata.google.internal/',
    'http://intranet/',
    'http://127.0.0.1/',
    'http://0x7f.1/',
    'http://2130706433/',
    'http://169.254.169.254/latest/meta-data/',
    'http://[::1]/',
    'http://[::ffff:127.0.0.1]/',
    'http://10.0.0.8/',
  ])('rejects %s', (raw) => {
    expect(() => parseEndpointUrl(raw, strict)).toThrow(EndpointUrlError);
  });

  it('allows private hosts only when the dev setting is on', () => {
    const url = parseEndpointUrl('http://localhost:3000/rows', { allowPrivateHosts: true });
    expect(url.host).toBe('localhost:3000');
    // Credentials and odd schemes stay refused even then.
    expect(() =>
      parseEndpointUrl('http://u:p@localhost/', { allowPrivateHosts: true }),
    ).toThrow(EndpointUrlError);
    expect(() => parseEndpointUrl('file:///etc/passwd', { allowPrivateHosts: true })).toThrow(
      EndpointUrlError,
    );
  });

  it('rejects overly long URLs', () => {
    expect(() => parseEndpointUrl(`https://example.com/${'a'.repeat(2100)}`, strict)).toThrow(
      'too long',
    );
  });
});
