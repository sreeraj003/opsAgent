import { describe, expect, it, vi } from 'vitest';
import { AiError, type AiClient, type ChatOptions } from './client.js';
import { CircuitBreaker, ResilientAiClient } from './resilient.js';

function fake(provider: string, behave: (options: ChatOptions) => Promise<string>): AiClient & { calls: ChatOptions[] } {
  const calls: ChatOptions[] = [];
  return {
    provider,
    defaultModel: `${provider}-default`,
    calls,
    chat: vi.fn(async (_messages, options = {}) => {
      calls.push(options);
      const content = await behave(options);
      return { content, model: options.model ?? `${provider}-default`, provider, finishReason: 'stop', usage: null };
    }),
  };
}

const breaker = { failureThreshold: 2, cooldownMs: 1_000 };

describe('CircuitBreaker', () => {
  it('opens after repeated failures and lets one trial through after the cooldown', () => {
    let now = 0;
    const b = new CircuitBreaker(2, 1_000, () => now);
    expect(b.allow()).toBe(true);
    b.failure();
    expect(b.allow()).toBe(true);
    b.failure();
    expect(b.isOpen).toBe(true);
    expect(b.allow()).toBe(false);
    now = 1_000;
    expect(b.allow()).toBe(true);
    expect(b.allow()).toBe(false);
    b.success();
    expect(b.allow()).toBe(true);
  });
});

describe('ResilientAiClient', () => {
  it('uses the model configured for each purpose on the primary', async () => {
    const primary = fake('xai', async () => 'ok');
    const client = new ResilientAiClient(primary, undefined, { models: { sql: 'grok-sql', answer: 'grok-fast' }, breaker });
    await client.chat([{ role: 'user', content: 'q' }], { purpose: 'sql' });
    await client.chat([{ role: 'user', content: 'q' }], { purpose: 'answer' });
    await client.chat([{ role: 'user', content: 'q' }]);
    expect(primary.calls.map((c) => c.model)).toEqual(['grok-sql', 'grok-fast', undefined]);
  });

  it('fails over to the fallback when the primary times out, and skips it while its circuit is open', async () => {
    const primary = fake('xai', async () => {
      throw new AiError('timeout', 'xAI API timed out');
    });
    const fallback = fake('nvidia', async () => 'from fallback');
    const client = new ResilientAiClient(primary, fallback, { fallbackModel: 'nv-model', breaker });
    for (let i = 0; i < 3; i++) {
      const result = await client.chat([{ role: 'user', content: 'q' }]);
      expect(result).toMatchObject({ content: 'from fallback', provider: 'nvidia', model: 'nv-model' });
    }
    // Two failures opened the primary's circuit, so the third call went straight to the fallback.
    expect(primary.calls).toHaveLength(2);
    expect(fallback.calls).toHaveLength(3);
  });

  it('tries the fallback first when asked, and fails fast when every provider is down', async () => {
    const primary = fake('xai', async () => 'primary');
    const fallback = fake('nvidia', async () => 'fallback');
    const client = new ResilientAiClient(primary, fallback, { breaker });
    expect((await client.chat([{ role: 'user', content: 'q' }], { preferFallback: true })).content).toBe('fallback');

    const down = fake('xai', async () => {
      throw new AiError('unavailable', 'down');
    });
    const only = new ResilientAiClient(down, undefined, { breaker });
    await expect(only.chat([{ role: 'user', content: 'q' }])).rejects.toMatchObject({ kind: 'unavailable' });
    await expect(only.chat([{ role: 'user', content: 'q' }])).rejects.toMatchObject({ kind: 'unavailable' });
    await expect(only.chat([{ role: 'user', content: 'q' }])).rejects.toMatchObject({ message: /skipped for a short while/ });
    expect(down.calls).toHaveLength(2);
  });

  it('does not fail over a cancelled request', async () => {
    const primary = fake('xai', async () => {
      throw new AiError('aborted', 'cancelled');
    });
    const fallback = fake('nvidia', async () => 'fallback');
    const client = new ResilientAiClient(primary, fallback, { breaker });
    await expect(client.chat([{ role: 'user', content: 'q' }])).rejects.toMatchObject({ kind: 'aborted' });
    expect(fallback.calls).toHaveLength(0);
  });
});

describe('ResilientAiClient with streaming', () => {
  it('fails over before any text was streamed, but not after', async () => {
    const quietFail = fake('xai', async () => {
      throw new AiError('timeout', 'nothing yet');
    });
    const backup = fake('nvidia', async (options) => {
      options.onDelta?.('from backup');
      return 'from backup';
    });
    const pieces: string[] = [];
    const client = new ResilientAiClient(quietFail, backup, { breaker });
    const result = await client.chat([{ role: 'user', content: 'q' }], { onDelta: (t) => pieces.push(t) });
    expect(result.content).toBe('from backup');
    expect(pieces).toEqual(['from backup']);

    const midStreamFail = fake('xai', async (options) => {
      options.onDelta?.('partial');
      throw new AiError('unavailable', 'broke off');
    });
    const unused = fake('nvidia', async () => 'never');
    const strict = new ResilientAiClient(midStreamFail, unused, { breaker });
    await expect(strict.chat([{ role: 'user', content: 'q' }], { onDelta: () => undefined })).rejects.toMatchObject({
      kind: 'unavailable',
    });
    expect(unused.calls).toHaveLength(0);
  });
});
