import { describe, expect, it, vi } from 'vitest';
import { AiError, type AiClient } from '../ai/client.js';
import { Metrics, observeAiClient } from './metrics.js';

describe('Metrics', () => {
  it('reports answer, blocked and cut-off rates, p95 and alerts', () => {
    const logger = { warn: vi.fn(), info: vi.fn() };
    const metrics = new Metrics(logger);
    for (let i = 0; i < 6; i++) metrics.recordQuestion({ status: 'answered', latencyMs: 1_000 * (i + 1), aiCalls: 2 });
    for (let i = 0; i < 4; i++) metrics.recordQuestion({ status: 'rejected', latencyMs: 40_000, aiCalls: 2 });
    for (let i = 0; i < 10; i++) {
      metrics.recordAiCall({ provider: 'xai', model: 'g', purpose: 'sql', latencyMs: 100, outcome: 'ok', finishReason: i < 2 ? 'length' : 'stop', streamed: false });
    }
    const snap = metrics.snapshot();
    expect(snap.recent).toMatchObject({ questions: 10, answerRate: 0.6, blockedRate: 0.4, p95Ms: 40_000, cutOffRate: 0.2, aiCallsPerQuestion: 2 });
    expect(snap.recent.byPurpose.sql).toMatchObject({ calls: 10, errors: 0 });
    expect(snap.totals.cutOff).toBe(2);
    expect(snap.alerts).toEqual([
      'Answer rate is 60% (below 70%)',
      '95% of questions take up to 40 s (over 30 s)',
      '20% of AI replies are cut off at the token limit',
    ]);
    // Raised once, when it starts.
    expect(logger.warn).toHaveBeenCalledWith({ alert: expect.stringMatching(/Answer rate/) }, 'AI quality alert raised');
    expect(logger.warn.mock.calls.filter(([arg]) => /Answer rate/.test(arg.alert))).toHaveLength(1);
  });
});

describe('observeAiClient', () => {
  it('logs and counts each call without its content', async () => {
    const logger = { warn: vi.fn(), info: vi.fn() };
    const metrics = new Metrics(logger);
    let fail = false;
    const client: AiClient = {
      provider: 'xai',
      defaultModel: 'grok',
      chat: async () => {
        if (fail) throw new AiError('timeout', 'slow');
        return { content: 'SECRET ANSWER', model: 'grok', provider: 'xai', finishReason: 'stop', usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 }, attempts: 2, providersTried: 1 };
      },
    };
    const observed = observeAiClient(client, logger, metrics);
    await observed.chat([{ role: 'user', content: 'SECRET QUESTION' }], { purpose: 'answer' });
    fail = true;
    await expect(observed.chat([{ role: 'user', content: 'SECRET QUESTION' }], { purpose: 'sql' })).rejects.toThrow(AiError);

    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'xai', model: 'grok', purpose: 'answer', outcome: 'ok', promptTokens: 5, completionTokens: 3, attempts: 2 }),
      'AI call',
    );
    expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ purpose: 'sql', outcome: 'error', errorKind: 'timeout' }), 'AI call failed');
    expect(JSON.stringify([logger.info.mock.calls, logger.warn.mock.calls])).not.toMatch(/SECRET/);
    expect(metrics.snapshot().totals).toMatchObject({ aiCalls: 2, aiErrors: { timeout: 1 }, tokens: { prompt: 5, completion: 3 } });
  });
});
