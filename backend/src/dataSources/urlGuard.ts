import { BlockList, isIP } from 'node:net';

/**
 * SSRF protection for user-supplied endpoint URLs.
 *
 * Two layers: `parseEndpointUrl` checks the URL itself when it is saved and
 * before every fetch, and `isBlockedAddress` is applied by the fetcher to
 * every address the hostname resolves to at connect time, so DNS rebinding
 * cannot swap in a private address after validation.
 */
export class EndpointUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EndpointUrlError';
  }
}

const MAX_URL_LENGTH = 2048;

// Non-public ranges (RFC 6890 special-purpose registries, plus cloud metadata
// at 169.254.169.254 via link-local).
const blocked = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  blocked.addSubnet(network, prefix, 'ipv4');
}
for (const [network, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
] as const) {
  blocked.addSubnet(network, prefix, 'ipv6');
}

/** Extracts the IPv4 address from an IPv4-mapped/compatible IPv6 address. */
function embeddedIpv4(address: string): string | undefined {
  const match = /^::(?:ffff:)?(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address);
  if (match) return match[1];
  // ::ffff:7f00:1 style (hex form of a mapped address).
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(address);
  if (hex) {
    const high = Number.parseInt(hex[1]!, 16);
    const low = Number.parseInt(hex[2]!, 16);
    return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
  }
  return undefined;
}

/** True for any address that is not a normal public unicast address. */
export function isBlockedAddress(address: string): boolean {
  const bare = address.replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  const family = isIP(bare);
  if (family === 4) return blocked.check(bare, 'ipv4');
  if (family === 6) {
    const v4 = embeddedIpv4(bare);
    if (v4) return blocked.check(v4, 'ipv4');
    return blocked.check(bare, 'ipv6');
  }
  return true; // Not an IP address at all: refuse.
}

const LOCAL_HOST_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa', '.lan'];

/**
 * Validates an endpoint URL. Returns the normalized URL (fragment removed).
 * Hostnames are only checked by name here; their addresses are checked when
 * the fetcher connects.
 */
export function parseEndpointUrl(
  raw: string,
  options: { allowPrivateHosts: boolean; maxLength?: number },
): URL {
  if (raw.length > (options.maxLength ?? MAX_URL_LENGTH)) throw new EndpointUrlError('The URL is too long');
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new EndpointUrlError('Enter a full URL starting with https://');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new EndpointUrlError('The URL must start with https:// or http://');
  }
  if (url.username || url.password) {
    throw new EndpointUrlError('Do not put credentials in the URL; use an auth header instead');
  }
  url.hash = '';
  if (options.allowPrivateHosts) return url;

  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  const literal = host.replace(/^\[|\]$/g, '');
  if (isIP(literal)) {
    if (isBlockedAddress(literal)) {
      throw new EndpointUrlError('Private, loopback and internal addresses are not allowed');
    }
    return url;
  }
  if (
    host === 'localhost' ||
    !host.includes('.') ||
    LOCAL_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))
  ) {
    throw new EndpointUrlError('Private, loopback and internal addresses are not allowed');
  }
  return url;
}
