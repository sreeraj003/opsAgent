import type { Logger } from 'pino';
import { AiError, type AiClient, type ChatOptions, type ChatResult } from '../ai/client.js';

/**
 * In-memory operational metrics for AI calls and data questions: counts
 * since start, plus percentiles and rates over the most recent events. Holds
 * no questions, SQL or rows. Per process; resets on restart.
 */

const RECENT = 500;

type QuestionStatus = 'answered' | 'no_query' | 'rejected' | 'failed' | 'error';

export type QuestionEvent = {
  status: QuestionStatus;
  latencyMs: number;
  aiCalls: number;
  queryOrigin?: string;
  answerOrigin?: string;
  /** Error kind when the question failed with an error (timeout, auth, ...). */
  errorKind?: string;
};

export type AiCallEvent = {
  provider: string;
  model: string;
  purpose: string;
  latencyMs: number;
  outcome: 'ok' | 'error';
  finishReason?: string | null;
  errorKind?: string;
  promptTokens?: number;
  completionTokens?: number;
  attempts?: number;
  providersTried?: number;
  streamed: boolean;
};

/** Thresholds that raise an alert (shown in the admin view and logged once). */
export const ALERT_RULES = {
  minQuestions: 10,
  minAnswerRate: 0.7,
  maxP95Ms: 30_000,
  maxCutOffRate: 0.1,
  maxAiErrorRate: 0.2,
} as const;

/** Fixed-size ring of the newest values. */
class Recent<T> {
  private readonly items: T[] = [];
  private next = 0;
  constructor(private readonly size: number) {}
  push(item: T): void {
    if (this.items.length < this.size) this.items.push(item);
    else this.items[this.next] = item;
    this.next = (this.next + 1) % this.size;
  }
  all(): readonly T[] {
    return this.items;
  }
}

function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!;
}

const rate = (part: number, whole: number) => (whole === 0 ? null : Math.round((part / whole) * 1000) / 1000);

function increment(map: Record<string, number>, key: string | undefined): void {
  if (!key) return;
  map[key] = (map[key] ?? 0) + 1;
}

export class Metrics {
  private readonly startedAt: number;
  private readonly questions = new Recent<QuestionEvent>(RECENT);
  private readonly calls = new Recent<AiCallEvent>(RECENT);
  private readonly totals = {
    questions: {} as Record<string, number>,
    queryOrigin: {} as Record<string, number>,
    answerOrigin: {} as Record<string, number>,
    aiCalls: 0,
    aiErrors: {} as Record<string, number>,
    cutOff: 0,
    failovers: 0,
    tokens: { prompt: 0, completion: 0 },
    feedback: { up: 0, down: 0 },
  };
  private activeAlerts = new Set<string>();

  constructor(
    private readonly logger?: Pick<Logger, 'warn' | 'info'>,
    private readonly now: () => number = Date.now,
  ) {
    this.startedAt = now();
  }

  recordQuestion(event: QuestionEvent): void {
    this.questions.push(event);
    increment(this.totals.questions, event.status);
    increment(this.totals.queryOrigin, event.queryOrigin);
    increment(this.totals.answerOrigin, event.answerOrigin);
    this.checkAlerts();
  }

  recordAiCall(event: AiCallEvent): void {
    this.calls.push(event);
    this.totals.aiCalls++;
    if (event.outcome === 'error') increment(this.totals.aiErrors, event.errorKind ?? 'unknown');
    if (event.finishReason === 'length') this.totals.cutOff++;
    if ((event.providersTried ?? 1) > 1) this.totals.failovers++;
    this.totals.tokens.prompt += event.promptTokens ?? 0;
    this.totals.tokens.completion += event.completionTokens ?? 0;
  }

  recordFeedback(rating: 'up' | 'down'): void {
    this.totals.feedback[rating]++;
  }

  snapshot() {
    const recentQuestions = this.questions.all();
    const recentCalls = this.calls.all();
    const latencies = recentQuestions.map((q) => q.latencyMs);
    const count = (status: QuestionStatus) => recentQuestions.filter((q) => q.status === status).length;
    const byPurpose: Record<string, { calls: number; p50Ms: number | null; p95Ms: number | null; errors: number }> = {};
    for (const purpose of new Set(recentCalls.map((c) => c.purpose))) {
      const calls = recentCalls.filter((c) => c.purpose === purpose);
      const ms = calls.map((c) => c.latencyMs);
      byPurpose[purpose] = {
        calls: calls.length,
        p50Ms: percentile(ms, 50),
        p95Ms: percentile(ms, 95),
        errors: calls.filter((c) => c.outcome === 'error').length,
      };
    }
    const byProvider: Record<string, number> = {};
    for (const call of recentCalls) if (call.outcome === 'ok') increment(byProvider, `${call.provider}/${call.model}`);

    const recent = {
      questions: recentQuestions.length,
      answerRate: rate(count('answered'), recentQuestions.length),
      blockedRate: rate(count('rejected'), recentQuestions.length),
      noQueryRate: rate(count('no_query'), recentQuestions.length),
      failedRate: rate(count('failed') + count('error'), recentQuestions.length),
      p50Ms: percentile(latencies, 50),
      p95Ms: percentile(latencies, 95),
      aiCalls: recentCalls.length,
      aiCallsPerQuestion: recentQuestions.length
        ? Math.round((recentQuestions.reduce((sum, q) => sum + q.aiCalls, 0) / recentQuestions.length) * 100) / 100
        : null,
      cutOffRate: rate(recentCalls.filter((c) => c.finishReason === 'length').length, recentCalls.length),
      aiErrorRate: rate(recentCalls.filter((c) => c.outcome === 'error').length, recentCalls.length),
      byPurpose,
      byProvider,
    };
    return {
      startedAt: new Date(this.startedAt).toISOString(),
      uptimeSeconds: Math.round((this.now() - this.startedAt) / 1000),
      windowSize: RECENT,
      recent,
      totals: structuredClone(this.totals),
      alerts: this.alerts(recent),
    };
  }

  private alerts(recent: {
    questions: number;
    answerRate: number | null;
    p95Ms: number | null;
    cutOffRate: number | null;
    aiErrorRate: number | null;
    aiCalls: number;
  }): string[] {
    const alerts: string[] = [];
    if (recent.questions >= ALERT_RULES.minQuestions) {
      if (recent.answerRate !== null && recent.answerRate < ALERT_RULES.minAnswerRate) {
        alerts.push(`Answer rate is ${Math.round(recent.answerRate * 100)}% (below ${ALERT_RULES.minAnswerRate * 100}%)`);
      }
      if (recent.p95Ms !== null && recent.p95Ms > ALERT_RULES.maxP95Ms) {
        alerts.push(`95% of questions take up to ${Math.round(recent.p95Ms / 1000)} s (over ${ALERT_RULES.maxP95Ms / 1000} s)`);
      }
    }
    if (recent.aiCalls >= ALERT_RULES.minQuestions) {
      if (recent.cutOffRate !== null && recent.cutOffRate > ALERT_RULES.maxCutOffRate) {
        alerts.push(`${Math.round(recent.cutOffRate * 100)}% of AI replies are cut off at the token limit`);
      }
      if (recent.aiErrorRate !== null && recent.aiErrorRate > ALERT_RULES.maxAiErrorRate) {
        alerts.push(`${Math.round(recent.aiErrorRate * 100)}% of AI calls fail`);
      }
    }
    return alerts;
  }

  /** Logs an alert when it starts and when it clears, not on every event. */
  private checkAlerts(): void {
    const current = new Set(this.snapshot().alerts.map((a) => a.replace(/\d+/g, '#')));
    for (const alert of current) if (!this.activeAlerts.has(alert)) this.logger?.warn({ alert }, 'AI quality alert raised');
    for (const alert of this.activeAlerts) if (!current.has(alert)) this.logger?.info({ alert }, 'AI quality alert cleared');
    this.activeAlerts = current;
  }
}

/**
 * Wraps the app's AI client so every call is logged and counted: provider,
 * model, purpose, latency, tokens, finish reason, retries and failure kind.
 * Never the messages or the reply.
 */
export function observeAiClient(client: AiClient, logger: Pick<Logger, 'info' | 'warn'>, metrics: Metrics): AiClient {
  return {
    provider: client.provider,
    defaultModel: client.defaultModel,
    ...(client.describe ? { describe: () => client.describe!() } : {}),
    async chat(messages, options: ChatOptions = {}): Promise<ChatResult> {
      const started = Date.now();
      const purpose = options.purpose ?? 'chat';
      const streamed = Boolean(options.onDelta);
      try {
        const result = await client.chat(messages, options);
        const event: AiCallEvent = {
          provider: result.provider ?? client.provider,
          model: result.model,
          purpose,
          latencyMs: Date.now() - started,
          outcome: 'ok',
          finishReason: result.finishReason,
          promptTokens: result.usage?.promptTokens,
          completionTokens: result.usage?.completionTokens,
          attempts: result.attempts,
          providersTried: result.providersTried,
          streamed,
        };
        metrics.recordAiCall(event);
        logger.info(event, 'AI call');
        return result;
      } catch (err) {
        if (err instanceof AiError && err.kind !== 'aborted') {
          const event: AiCallEvent = {
            provider: client.provider,
            model: options.model ?? client.defaultModel,
            purpose,
            latencyMs: Date.now() - started,
            outcome: 'error',
            errorKind: err.kind,
            streamed,
          };
          metrics.recordAiCall(event);
          logger.warn({ ...event, upstreamStatus: err.upstreamStatus }, 'AI call failed');
        }
        throw err;
      }
    },
  };
}
