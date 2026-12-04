import { describe, expect, it, vi } from 'vitest';
import type { AiProviderConfig } from '../config.js';
import { loadConfig } from '../config.js';
import { AiError } from './client.js';
import { NvidiaClient, OpenAiCompatibleClient } from './nvidia.js';
import { createAiClient } from './providers.js';

const KEY = 'nvapi-test-key-0123456789abcdef';

const baseConfig: AiProviderConfig & { apiKey: string } = {
  provider: 'nvidia',
  label: 'NVIDIA',
  tokenParam: 'max_tokens',
  apiKey: KEY,
  baseUrl: 'https://integrate.api.nvidia.com/v1',
  model: 'nvidia/nemotron-3.5-lightning-30b-a3b',
  timeoutMs: 1_000,
  maxRetries: 1,
  maxTokens: 256,
};

const okBody = {
  id: 'x',
  model: 'nvidia/nemotron-3.5-lightning-30b-a3b',
  choices: [{ index: 0, message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 },
};

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

function makeClient(fetchFn: typeof fetch, overrides: Partial<AiProviderConfig> = {}) {
  return new NvidiaClient({ ...baseConfig, ...overrides }, fetchFn);
}

describe('NvidiaClient.chat', () => {
  it('sends an OpenAI-compatible request and parses the reply', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(okBody));
    const result = await makeClient(fetchFn).chat([{ role: 'user', content: 'ping' }], {
      maxTokens: 8,
      temperature: 0,
    });

    expect(result).toEqual({
      content: 'pong',
      model: 'nvidia/nemotron-3.5-lightning-30b-a3b',
      provider: 'nvidia',
      finishReason: 'stop',
      usage: { promptTokens: 10, completionTokens: 1, totalTokens: 11 },
    });
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(url).toBe('https://integrate.api.nvidia.com/v1/chat/completions');
    expect((init!.headers as Record<string, string>).Authorization).toBe(`Bearer ${KEY}`);
    expect(JSON.parse(init!.body as string)).toEqual({
      model: 'nvidia/nemotron-3.5-lightning-30b-a3b',
      messages: [{ role: 'user', content: 'ping' }],
      max_tokens: 8,
      temperature: 0,
      stream: false,
    });
  });

  it('uses the configured default max_tokens and a hard ceiling', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async () => jsonResponse(okBody));
    await makeClient(fetchFn).chat([{ role: 'user', content: 'x' }]);
    await makeClient(fetchFn).chat([{ role: 'user', content: 'x' }], { maxTokens: 100_000 });
    expect(JSON.parse(fetchFn.mock.calls[0]![1]!.body as string).max_tokens).toBe(256);
    expect(JSON.parse(fetchFn.mock.calls[1]![1]!.body as string).max_tokens).toBe(32_768);
  });

  it('rejects an empty message list without calling the API', async () => {
    const fetchFn = vi.fn<typeof fetch>();
    await expect(makeClient(fetchFn).chat([])).rejects.toMatchObject({ kind: 'invalid_request' });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('maps 401 to an auth error without retrying', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({}, 401));
    await expect(makeClient(fetchFn).chat([{ role: 'user', content: 'x' }])).rejects.toMatchObject({
      kind: 'auth',
      upstreamStatus: 401,
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('maps 410 (retired model) to invalid_request without retrying', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({}, 410));
    await expect(makeClient(fetchFn).chat([{ role: 'user', content: 'x' }])).rejects.toMatchObject({
      kind: 'invalid_request',
      upstreamStatus: 410,
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('retries a 503 once and then succeeds', async () => {
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({}, 503, { 'Retry-After': '0' }))
      .mockResolvedValueOnce(jsonResponse(okBody));
    const result = await makeClient(fetchFn).chat([{ role: 'user', content: 'x' }]);
    expect(result.content).toBe('pong');
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('gives up after the configured retries', async () => {
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => jsonResponse({}, 429, { 'Retry-After': '0' }));
    await expect(
      makeClient(fetchFn, { maxRetries: 2 }).chat([{ role: 'user', content: 'x' }]),
    ).rejects.toMatchObject({ kind: 'rate_limited' });
    expect(fetchFn).toHaveBeenCalledTimes(3);
  });

  it('maps a network failure to unavailable after retrying', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockRejectedValue(new TypeError('fetch failed'));
    await expect(
      makeClient(fetchFn, { maxRetries: 0 }).chat([{ role: 'user', content: 'x' }]),
    ).rejects.toMatchObject({ kind: 'unavailable' });
  });

  it('times out using one deadline for all attempts', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason));
        }),
    );
    await expect(
      makeClient(fetchFn, { timeoutMs: 50 }).chat([{ role: 'user', content: 'x' }]),
    ).rejects.toMatchObject({ kind: 'timeout' });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('reports a caller cancellation as aborted', async () => {
    const controller = new AbortController();
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason));
          controller.abort();
        }),
    );
    await expect(
      makeClient(fetchFn).chat([{ role: 'user', content: 'x' }], { signal: controller.signal }),
    ).rejects.toMatchObject({ kind: 'aborted' });
  });

  it('rejects a response with an unexpected shape', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({ choices: [] }));
    const err = await makeClient(fetchFn)
      .chat([{ role: 'user', content: 'x' }])
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AiError);
    expect((err as AiError).kind).toBe('bad_response');
  });

  it('never puts the API key in error messages', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({}, 403));
    const err = (await makeClient(fetchFn)
      .chat([{ role: 'user', content: 'x' }])
      .catch((e: unknown) => e)) as AiError;
    expect(err.message).not.toContain(KEY);
  });
});

describe('AI config', () => {
  const env = { NODE_ENV: 'test', DATABASE_URL: 'postgres://u:p@127.0.0.1:1/db' } as const;

  it('leaves AI disabled when no key is set', () => {
    const config = loadConfig({ ...env, NVIDIA_API_KEY: '' });
    expect(config.ai.primary).toBeUndefined();
    expect(createAiClient(config.ai)).toBeUndefined();
    expect(config.ai.providers.nvidia.baseUrl).toBe('https://integrate.api.nvidia.com/v1');
  });

  it('creates a client when a key is set', () => {
    const config = loadConfig({ ...env, NVIDIA_API_KEY: KEY });
    expect(createAiClient(config.ai)?.defaultModel).toBe('nvidia/nemotron-3.5-lightning-30b-a3b');
  });

  it('refuses a plain-http base URL except on localhost', () => {
    expect(() => loadConfig({ ...env, NVIDIA_BASE_URL: 'http://example.com/v1' })).toThrow(
      /NVIDIA_BASE_URL/,
    );
    expect(loadConfig({ ...env, NVIDIA_BASE_URL: 'http://localhost:8000/v1/' }).ai.providers.nvidia.baseUrl).toBe(
      'http://localhost:8000/v1',
    );
  });

  it('does not echo a malformed key in the error', () => {
    const bad = 'short key';
    expect(() => loadConfig({ ...env, NVIDIA_API_KEY: bad })).toThrow(/NVIDIA_API_KEY/);
    try {
      loadConfig({ ...env, NVIDIA_API_KEY: bad });
    } catch (err) {
      expect((err as Error).message).not.toContain(bad);
    }
  });

  it('keeps the timeout below the server request timeout', () => {
    expect(() => loadConfig({ ...env, NVIDIA_TIMEOUT_MS: '90000' })).toThrow(/NVIDIA_TIMEOUT_MS/);
  });
});

describe('xAI (Grok) provider', () => {
  const env = { NODE_ENV: 'test', DATABASE_URL: 'postgres://u:p@127.0.0.1:1/db' } as const;
  const XAI = 'xai-test-key-0123456789abcdef0123';

  it('prefers xAI when its key is set, accepts GROK_AI_API_KEY, and falls back to NVIDIA', () => {
    const config = loadConfig({ ...env, GROK_AI_API_KEY: XAI, NVIDIA_API_KEY: KEY });
    expect(config.ai.primary).toBe('xai');
    expect(config.ai.fallback).toBe('nvidia');
    expect(config.ai.providers.xai).toMatchObject({ baseUrl: 'https://api.x.ai/v1', model: 'grok-4.7', tokenParam: 'max_completion_tokens' });
    expect(createAiClient(config.ai)?.describe()).toEqual({
      provider: 'xai',
      model: 'grok-4.7',
      fallback: { provider: 'nvidia', model: 'nvidia/nemotron-3.5-lightning-30b-a3b' },
    });
    expect(loadConfig({ ...env, XAI_API_KEY: XAI, NVIDIA_API_KEY: KEY, AI_FALLBACK_PROVIDER: 'none' }).ai.fallback).toBeUndefined();
    expect(() => loadConfig({ ...env, AI_PROVIDER: 'xai', NVIDIA_API_KEY: KEY })).toThrow(/AI_PROVIDER=xai needs XAI_API_KEY/);
    // docker compose passes unset variables as empty strings.
    const blank = loadConfig({ ...env, NVIDIA_API_KEY: KEY, AI_PROVIDER: '', AI_SQL_MODEL: ' ', AI_TIMEOUT_MS: '' });
    expect(blank.ai.primary).toBe('nvidia');
    expect(blank.ai.models.sql).toBeUndefined();
  });

  it('sends max_completion_tokens, reasoning effort and a JSON schema, and drops the schema if refused', async () => {
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ error: 'response_format not supported' }, 400))
      .mockImplementation(async () => jsonResponse(okBody));
    const client = new OpenAiCompatibleClient(
      { ...baseConfig, provider: 'xai', label: 'xAI', tokenParam: 'max_completion_tokens', baseUrl: 'https://api.x.ai/v1', apiKey: XAI },
      fetchFn,
    );
    const schema = { name: 'sql_draft', schema: { type: 'object' } };
    const result = await client.chat([{ role: 'user', content: 'q' }], { maxTokens: 4096, jsonSchema: schema, reasoningEffort: 'low' });
    expect(result.provider).toBe('xai');
    const first = JSON.parse(fetchFn.mock.calls[0]![1]!.body as string);
    expect(first).toMatchObject({ max_completion_tokens: 4096, reasoning_effort: 'low', response_format: { type: 'json_schema' } });
    expect(first.max_tokens).toBeUndefined();
    const second = JSON.parse(fetchFn.mock.calls[1]![1]!.body as string);
    expect(second.response_format).toBeUndefined();
    // Remembered: later calls do not try the schema again.
    await client.chat([{ role: 'user', content: 'q' }], { jsonSchema: schema });
    expect(JSON.parse(fetchFn.mock.calls[2]![1]!.body as string).response_format).toBeUndefined();
  });
});

