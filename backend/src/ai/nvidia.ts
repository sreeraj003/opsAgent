import { z } from 'zod';
import type { AiProviderConfig } from '../config.js';
import {
  AiError,
  type AiClient,
  type ChatMessage,
  type ChatOptions,
  type ChatResult,
} from './client.js';

/** Subset of the OpenAI-compatible chat completion response we rely on. */
const completionSchema = z.object({
  model: z.string().optional(),
  choices: z
    .array(
      z.object({
        message: z.object({ content: z.string().nullable().optional() }),
        finish_reason: z.string().nullable().optional(),
      }),
    )
    .min(1),
  usage: z
    .object({
      prompt_tokens: z.number(),
      completion_tokens: z.number(),
      total_tokens: z.number(),
    })
    .nullable()
    .optional(),
});

const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);
const BASE_BACKOFF_MS = 500;
const MAX_BACKOFF_MS = 4_000;
/** Hard upper bound on max tokens for any call. */
const MAX_TOKENS_CEILING = 32_768;

type FetchFn = typeof fetch;

function errorForStatus(status: number, label: string): AiError {
  if (status === 401 || status === 403) {
    return new AiError('auth', `${label} API rejected the API key (HTTP ${status})`, { status });
  }
  if (status === 429) return new AiError('rate_limited', `${label} API rate limit hit`, { status });
  if (status === 410) {
    // NVIDIA answers 410 Gone for models that have reached end of life.
    return new AiError('invalid_request', `${label} API says the model is retired (HTTP 410)`, {
      status,
    });
  }
  if (status === 400 || status === 404 || status === 413 || status === 422) {
    // 404 here usually means the model id is unknown to the account.
    return new AiError('invalid_request', `${label} API rejected the request (HTTP ${status})`, {
      status,
    });
  }
  return new AiError('unavailable', `${label} API returned HTTP ${status}`, { status });
}

function retryDelayMs(attempt: number, retryAfter: string | null): number {
  const seconds = retryAfter ? Number(retryAfter) : Number.NaN;
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, MAX_BACKOFF_MS);
  const backoff = Math.min(BASE_BACKOFF_MS * 2 ** attempt, MAX_BACKOFF_MS);
  // Full jitter so concurrent callers do not retry in lockstep.
  return Math.round(Math.random() * backoff);
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Client for an OpenAI-compatible chat completions API: xAI (Grok), NVIDIA
 * NIM (hosted on build.nvidia.com or self-hosted via its base URL), and
 * similar. Uses Node's built-in fetch, so no SDK dependency is needed.
 *
 * One deadline (the provider timeout) covers all attempts, so retries can
 * never stretch a call past it. Only safe failures are retried (network
 * errors, 429 and 5xx), with exponential backoff and full jitter.
 */
export class OpenAiCompatibleClient implements AiClient {
  readonly provider: string;
  readonly defaultModel: string;
  private readonly label: string;
  private readonly tokenParam: 'max_tokens' | 'max_completion_tokens';
  /** Turned off after the provider refuses a response_format once. */
  private jsonSchemaSupported = true;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly maxTokens: number;
  private readonly fetchFn: FetchFn;

  constructor(config: AiProviderConfig & { apiKey: string }, fetchFn: FetchFn = fetch) {
    this.provider = config.provider;
    this.label = config.label;
    this.tokenParam = config.tokenParam;
    this.apiKey = config.apiKey;
    this.baseUrl = config.baseUrl;
    this.defaultModel = config.model;
    this.timeoutMs = config.timeoutMs;
    this.maxRetries = config.maxRetries;
    this.maxTokens = config.maxTokens;
    this.fetchFn = fetchFn;
  }

  async chat(messages: readonly ChatMessage[], options: ChatOptions = {}): Promise<ChatResult> {
    if (messages.length === 0) {
      throw new AiError('invalid_request', 'At least one message is required');
    }
    const useSchema = Boolean(options.jsonSchema) && this.jsonSchemaSupported;
    const makeBody = (withSchema: boolean) =>
      JSON.stringify({
        model: options.model ?? this.defaultModel,
        messages,
        [this.tokenParam]: Math.min(options.maxTokens ?? this.maxTokens, MAX_TOKENS_CEILING),
        ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
        ...(options.topP === undefined ? {} : { top_p: options.topP }),
        ...(options.reasoningEffort ? { reasoning_effort: options.reasoningEffort } : {}),
        ...(withSchema && options.jsonSchema
          ? {
              response_format: {
                type: 'json_schema',
                json_schema: { name: options.jsonSchema.name, schema: options.jsonSchema.schema, strict: true },
              },
            }
          : {}),
        stream: false,
      });
    let body = makeBody(useSchema);
    let schemaSent = useSchema;

    const deadline = AbortSignal.timeout(this.timeoutMs);
    const signal = options.signal ? AbortSignal.any([deadline, options.signal]) : deadline;

    for (let attempt = 0; ; attempt++) {
      let response: Response;
      try {
        response = await this.fetchFn(`${this.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${this.apiKey}`,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body,
          signal,
          redirect: 'error',
        });
      } catch (err) {
        if (deadline.aborted) throw new AiError('timeout', `${this.label} API timed out`, { cause: err });
        if (signal.aborted)
          throw new AiError('aborted', 'AI request was cancelled', { cause: err });
        if (attempt < this.maxRetries) {
          await this.waitBeforeRetry(attempt, null, signal, deadline);
          continue;
        }
        throw new AiError('unavailable', `Could not reach the ${this.label} API`, { cause: err });
      }

      if (response.ok) return this.parse(response, signal, deadline);

      // Drain the body so the connection can be reused; its content may echo
      // the request, so it is not logged.
      await response.body?.cancel().catch(() => undefined);
      // Some models or deployments do not support structured output: send
      // the same request once more without it (the reply is still validated).
      if (schemaSent && (response.status === 400 || response.status === 422)) {
        this.jsonSchemaSupported = false;
        schemaSent = false;
        body = makeBody(false);
        attempt--;
        continue;
      }
      if (RETRYABLE_STATUSES.has(response.status) && attempt < this.maxRetries) {
        await this.waitBeforeRetry(attempt, response.headers.get('retry-after'), signal, deadline);
        continue;
      }
      throw errorForStatus(response.status, this.label);
    }
  }

  private async waitBeforeRetry(
    attempt: number,
    retryAfter: string | null,
    signal: AbortSignal,
    deadline: AbortSignal,
  ): Promise<void> {
    try {
      await sleep(retryDelayMs(attempt, retryAfter), signal);
    } catch (err) {
      if (deadline.aborted) throw new AiError('timeout', `${this.label} API timed out`, { cause: err });
      throw new AiError('aborted', 'AI request was cancelled', { cause: err });
    }
  }

  private async parse(
    response: Response,
    signal: AbortSignal,
    deadline: AbortSignal,
  ): Promise<ChatResult> {
    let json: unknown;
    try {
      json = await response.json();
    } catch (err) {
      if (deadline.aborted) throw new AiError('timeout', `${this.label} API timed out`, { cause: err });
      if (signal.aborted) throw new AiError('aborted', 'AI request was cancelled', { cause: err });
      throw new AiError('bad_response', `${this.label} API returned invalid JSON`, { cause: err });
    }
    const parsed = completionSchema.safeParse(json);
    if (!parsed.success) {
      throw new AiError('bad_response', `${this.label} API response had an unexpected shape`);
    }
    const data = parsed.data;
    const choice = data.choices[0]!;
    return {
      content: choice.message.content ?? '',
      model: data.model ?? this.defaultModel,
      provider: this.provider,
      finishReason: choice.finish_reason ?? null,
      usage: data.usage
        ? {
            promptTokens: data.usage.prompt_tokens,
            completionTokens: data.usage.completion_tokens,
            totalTokens: data.usage.total_tokens,
          }
        : null,
    };
  }
}

/** The NVIDIA NIM flavour, kept for existing imports and tests. */
export class NvidiaClient extends OpenAiCompatibleClient {}
