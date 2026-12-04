import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import http, { type IncomingMessage } from 'node:http';
import https from 'node:https';
import type { LookupFunction } from 'node:net';
import { EndpointUrlError, isBlockedAddress, parseEndpointUrl } from './urlGuard.js';

export type FetchErrorKind =
  | 'invalid_url'
  | 'blocked_host'
  | 'timeout'
  | 'too_large'
  | 'auth'
  | 'not_found'
  | 'rate_limited'
  | 'server_error'
  | 'http_status'
  | 'redirect'
  | 'not_json'
  | 'network'
  | 'aborted'
  | 'config'
  | 'source_rate_limited';

/** Failures worth another attempt for an idempotent GET. */
export const RETRYABLE_KINDS: ReadonlySet<FetchErrorKind> = new Set([
  'network',
  'rate_limited',
  'server_error',
]);

/**
 * A failed data source fetch. `message` is written for the data source's
 * owner and is safe to show them: it never includes the response body or
 * the auth header.
 */
export class DataFetchError extends Error {
  readonly kind: FetchErrorKind;
  readonly upstreamStatus: number | undefined;
  /** Server-requested wait (Retry-After), when it sent one. */
  readonly retryAfterMs: number | undefined;
  /** The endpoint's own short explanation of a rejected request, when it gave one. */
  readonly detail: string | undefined;

  constructor(kind: FetchErrorKind, message: string, status?: number, retryAfterMs?: number, detail?: string) {
    super(message);
    this.name = 'DataFetchError';
    this.kind = kind;
    this.upstreamStatus = status;
    this.retryAfterMs = retryAfterMs;
    this.detail = detail;
  }
}

function parseRetryAfter(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined;
}

const MAX_ERROR_BODY_BYTES = 4_096;
export const MAX_ERROR_DETAIL_CHARS = 300;

/**
 * Pulls a short, printable reason out of an error body: `error`, `message`
 * or `detail` from JSON (string or { message }), otherwise the text itself.
 */
export function errorDetail(body: string): string | undefined {
  let text = body.replace(/^\uFEFF/, '').trim();
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === 'object') {
      const record = parsed as Record<string, unknown>;
      const value = [record.error, record.message, record.detail, record.title].find(
        (v) => typeof v === 'string' || (v && typeof v === 'object' && typeof (v as { message?: unknown }).message === 'string'),
      );
      if (value === undefined) return undefined;
      text = typeof value === 'string' ? value : String((value as { message: string }).message);
    } else if (typeof parsed === 'string') text = parsed;
  } catch {
    // Not JSON: an HTML page carries no useful reason.
    if (/^<(!doctype|html)/i.test(text)) return undefined;
  }
  // oxlint-disable-next-line no-control-regex -- stripping them is the point.
  text = text.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!text) return undefined;
  return text.length > MAX_ERROR_DETAIL_CHARS ? `${text.slice(0, MAX_ERROR_DETAIL_CHARS)}…` : text;
}

/** Maps a non-2xx status to an error that says what to check. */
export function errorForStatus(status: number, retryAfter?: string, detail?: string): DataFetchError {
  const wait = parseRetryAfter(retryAfter);
  if (status === 401 || status === 403) {
    return new DataFetchError(
      'auth',
      `The server rejected the credentials (HTTP ${status}). Check the auth header and secret parameters`,
      status,
    );
  }
  if (status === 404 || status === 410) {
    return new DataFetchError('not_found', `The endpoint was not found (HTTP ${status}). Check the URL`, status);
  }
  if (status === 429) {
    return new DataFetchError(
      'rate_limited',
      'The server is rate limiting requests (HTTP 429). Try again shortly, or raise the cache time',
      status,
      wait,
    );
  }
  if (status >= 500) {
    return new DataFetchError('server_error', `The server had an error (HTTP ${status})`, status, wait);
  }
  return new DataFetchError(
    'http_status',
    detail
      ? `The server rejected the query (HTTP ${status}): ${detail}`
      : `The server rejected the request (HTTP ${status})`,
    status,
    undefined,
    detail,
  );
}

export type FetchOptions = {
  allowPrivateHosts: boolean;
  timeoutMs: number;
  maxResponseBytes: number;
  headers?: Record<string, string>;
  signal?: AbortSignal;
};

export type FetchResult = {
  status: number;
  bytes: number;
  data: unknown;
};

/**
 * Resolves like dns.lookup, but fails if any resolved address is non-public.
 * Node calls this at connect time, so the address that is checked is the
 * address that is used.
 */
function guardedLookup(allowPrivateHosts: boolean): LookupFunction {
  return (hostname, options, callback) => {
    dnsLookup(hostname, { ...options, all: true }, (err, addresses: LookupAddress[]) => {
      if (err) {
        callback(err, '', 0);
        return;
      }
      if (!allowPrivateHosts && addresses.some((a) => isBlockedAddress(a.address))) {
        callback(new EndpointUrlError('blocked address'), '', 0);
        return;
      }
      if (options.all) {
        callback(null, addresses);
        return;
      }
      const first = addresses[0];
      if (!first) {
        callback(new Error('No address found'), '', 0);
        return;
      }
      callback(null, first.address, first.family);
    });
  };
}

function readBody(response: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    response.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new DataFetchError('too_large', `The response is larger than ${maxBytes} bytes`));
        response.destroy();
        return;
      }
      chunks.push(chunk);
    });
    response.on('end', () => resolve(Buffer.concat(chunks)));
    response.on('error', reject);
    response.on('aborted', () => reject(new Error('Response aborted')));
  });
}

/**
 * GETs a user-registered endpoint and parses the JSON it returns.
 *
 * Safeguards: URL and resolved-address SSRF checks, no redirects, no
 * compression (so the size cap holds), one deadline for the whole exchange,
 * and a byte cap on the body.
 */
export async function fetchDataSource(rawUrl: string, options: FetchOptions): Promise<FetchResult> {
  let url: URL;
  try {
    // Generous: the SQL travels in the query string.
    url = parseEndpointUrl(rawUrl, { allowPrivateHosts: options.allowPrivateHosts, maxLength: 32_768 });
  } catch (err) {
    throw new DataFetchError('invalid_url', err instanceof Error ? err.message : 'Invalid URL');
  }

  const deadline = AbortSignal.timeout(options.timeoutMs);
  const signal = options.signal ? AbortSignal.any([deadline, options.signal]) : deadline;
  const transport = url.protocol === 'https:' ? https : http;

  const fail = (err: unknown): DataFetchError => {
    if (err instanceof DataFetchError) return err;
    if (deadline.aborted) return new DataFetchError('timeout', 'The endpoint did not answer in time');
    if (signal.aborted) return new DataFetchError('aborted', 'The request was cancelled');
    if (err instanceof EndpointUrlError) {
      return new DataFetchError(
        'blocked_host',
        'The endpoint resolves to a private or internal address, which is not allowed',
      );
    }
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
      return new DataFetchError('network', 'The endpoint host name could not be found');
    }
    if (code === 'ECONNREFUSED') {
      return new DataFetchError('network', 'The endpoint refused the connection. Is the server running?');
    }
    if (code === 'ECONNRESET' || code === 'EPIPE') {
      return new DataFetchError('network', 'The connection to the endpoint was reset');
    }
    if (typeof code === 'string' && (code.startsWith('ERR_TLS') || code.includes('CERT'))) {
      return new DataFetchError('network', 'The endpoint has an invalid TLS certificate');
    }
    return new DataFetchError('network', 'Could not reach the endpoint');
  };

  let response: IncomingMessage;
  try {
    response = await new Promise<IncomingMessage>((resolve, reject) => {
      const request = transport.request(url, {
        method: 'GET',
        headers: {
          ...options.headers,
          Accept: 'application/json',
          // No compression: keeps maxResponseBytes meaningful (no zip bombs).
          'Accept-Encoding': 'identity',
          'User-Agent': 'OpsAgent-DataSource/1.0',
        },
        lookup: guardedLookup(options.allowPrivateHosts),
        // A fresh connection per request, so no pooled socket skips the lookup.
        agent: false,
        signal,
      });
      request.on('response', resolve);
      request.on('error', reject);
      request.end();
    });
  } catch (err) {
    throw fail(err);
  }

  try {
    const status = response.statusCode ?? 0;
    if (status >= 300 && status < 400) {
      throw new DataFetchError(
        'redirect',
        `The endpoint redirected (HTTP ${status}). Use the final URL instead`,
        status,
      );
    }
    if (status < 200 || status >= 300) {
      const retryAfter = response.headers['retry-after'];
      // A 4xx usually means the query itself was refused; the endpoint's
      // reason (e.g. "no such column") tells the user and the AI what to fix.
      let detail: string | undefined;
      if (status >= 400 && status < 500 && ![401, 403, 404, 410, 429].includes(status)) {
        detail = await readBody(response, MAX_ERROR_BODY_BYTES)
          .then((body) => errorDetail(body.toString('utf8')))
          .catch(() => undefined);
      }
      throw errorForStatus(status, Array.isArray(retryAfter) ? retryAfter[0] : retryAfter, detail);
    }
    const declared = Number(response.headers['content-length']);
    if (Number.isFinite(declared) && declared > options.maxResponseBytes) {
      throw new DataFetchError(
        'too_large',
        `The response is larger than ${options.maxResponseBytes} bytes`,
      );
    }
    const encoding = response.headers['content-encoding'];
    if (encoding && encoding !== 'identity') {
      throw new DataFetchError('not_json', 'The endpoint sent a compressed response');
    }
    const body = await readBody(response, options.maxResponseBytes);
    let data: unknown;
    try {
      data = JSON.parse(body.toString('utf8').replace(/^﻿/, ''));
    } catch {
      throw new DataFetchError('not_json', 'The endpoint did not return valid JSON');
    }
    return { status, bytes: body.length, data };
  } catch (err) {
    throw fail(err);
  } finally {
    if (!response.complete) response.destroy();
  }
}
