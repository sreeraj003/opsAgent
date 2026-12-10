import {
  AiError,
  type AiClient,
  type AiErrorKind,
  type ChatMessage,
  type ChatOptions,
  type ChatPurpose,
  type ChatResult,
} from './client.js';

/**
 * Stops calling a provider that keeps failing. After `failureThreshold`
 * consecutive failures it "opens" for `cooldownMs`: calls fail at once (or go
 * to the fallback) instead of making users wait for another timeout. After
 * the cooldown one trial call is let through; success closes it again.
 */
export class CircuitBreaker {
  private failures = 0;
  private openUntil = 0;
  private trialInFlight = false;

  constructor(
    private readonly failureThreshold: number,
    private readonly cooldownMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  /** True when a call may be made now. */
  allow(): boolean {
    if (this.failures < this.failureThreshold) return true;
    if (this.now() < this.openUntil || this.trialInFlight) return false;
    this.trialInFlight = true;
    return true;
  }

  success(): void {
    this.failures = 0;
    this.trialInFlight = false;
  }

  failure(): void {
    this.failures++;
    this.trialInFlight = false;
    if (this.failures >= this.failureThreshold) this.openUntil = this.now() + this.cooldownMs;
  }

  get isOpen(): boolean {
    return this.failures >= this.failureThreshold && this.now() < this.openUntil;
  }
}

/** Failures that say the provider (not the request) is in trouble. */
const PROVIDER_FAILURES: ReadonlySet<AiErrorKind> = new Set(['timeout', 'unavailable', 'rate_limited', 'bad_response']);
/** Failures worth trying on the fallback provider. */
const FAILOVER_KINDS: ReadonlySet<AiErrorKind> = new Set([...PROVIDER_FAILURES, 'auth', 'invalid_request']);

export type ResilientOptions = {
  /** Models of the primary provider for each purpose; unset means its default. */
  models?: Partial<Record<ChatPurpose, string>>;
  /** Model of the fallback provider; unset means its default. */
  fallbackModel?: string;
  breaker: { failureThreshold: number; cooldownMs: number };
  now?: () => number;
};

type Lane = { client: AiClient; breaker: CircuitBreaker };

/**
 * Wraps a primary provider and an optional fallback. Picks the model by
 * purpose (SQL vs answer), fails over when the primary errors or its circuit
 * is open, and fails fast with a clear error when both are down.
 */
export class ResilientAiClient implements AiClient {
  readonly provider: string;
  readonly defaultModel: string;
  private readonly primary: Lane;
  private readonly fallback: Lane | undefined;

  constructor(
    primary: AiClient,
    fallback: AiClient | undefined,
    private readonly options: ResilientOptions,
  ) {
    const make = (client: AiClient): Lane => ({
      client,
      breaker: new CircuitBreaker(options.breaker.failureThreshold, options.breaker.cooldownMs, options.now),
    });
    this.primary = make(primary);
    this.fallback = fallback ? make(fallback) : undefined;
    this.provider = primary.provider;
    this.defaultModel = options.models?.chat ?? primary.defaultModel;
  }

  /** Model names for display, e.g. on the status endpoint. */
  describe(): { provider: string; model: string; fallback: { provider: string; model: string } | null } {
    return {
      provider: this.primary.client.provider,
      model: this.defaultModel,
      fallback: this.fallback
        ? { provider: this.fallback.client.provider, model: this.options.fallbackModel ?? this.fallback.client.defaultModel }
        : null,
    };
  }

  async chat(messages: readonly ChatMessage[], options: ChatOptions = {}): Promise<ChatResult> {
    const { preferFallback, purpose = 'chat', ...rest } = options;
    const lanes = [this.primary, this.fallback].filter((lane): lane is Lane => Boolean(lane));
    if (preferFallback && lanes.length > 1) lanes.reverse();

    // Once text has been streamed to the caller, switching provider would
    // repeat or contradict it, so failures after that point are final.
    let streamed = false;
    const onDelta = rest.onDelta
      ? (text: string) => {
          streamed = true;
          rest.onDelta!(text);
        }
      : undefined;

    let lastError: unknown;
    let tried = 0;
    for (const lane of lanes) {
      if (!lane.breaker.allow()) {
        lastError = new AiError('unavailable', `${lane.client.provider} is failing; skipped for a short while`);
        continue;
      }
      tried++;
      const isPrimary = lane === this.primary;
      const model = rest.model ?? (isPrimary ? this.options.models?.[purpose] : this.options.fallbackModel);
      try {
        const result = await lane.client.chat(messages, {
          ...rest,
          purpose,
          ...(model ? { model } : {}),
          ...(onDelta ? { onDelta } : {}),
        });
        lane.breaker.success();
        return { ...result, providersTried: tried };
      } catch (err) {
        if (!(err instanceof AiError)) throw err;
        if (err.kind === 'aborted') throw err;
        if (PROVIDER_FAILURES.has(err.kind)) lane.breaker.failure();
        else lane.breaker.success();
        lastError = err;
        if (!FAILOVER_KINDS.has(err.kind) || options.signal?.aborted || streamed) throw err;
      }
    }
    throw lastError instanceof AiError
      ? lastError
      : new AiError('unavailable', 'No AI provider is available');
  }
}
