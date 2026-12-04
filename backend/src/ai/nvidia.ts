import { z } from 'zod';
import type { AiConfig } from '../config.js';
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

type FetchFn = typeof fetch;

function errorForStatus(status: number): AiError {
  if (status === 401 || status === 403) {
    return new AiError('auth', `NVIDIA API rejected the API key (HTTP ${status})`, { status });
  }
  if (status === 429) return new AiError('rate_limited', 'NVIDIA API rate limit hit', { status });
  if (status === 410) {
    // NVIDIA answers 410 Gone for models that have reached end of life.
    return new AiError('invalid_request', 'NVIDIA API says the model is retired (HTTP 410)', {
      status,
    });
  }
  if (status === 400 || status === 404 || status === 413 || status === 422) {
    // 404 here usually means the model id is unknown to the account.
    return new AiError('invalid_request', `NVIDIA API rejected the request (HTTP ${status})`, {
      status,
    });
  }
  return new AiError('unavailable', `NVIDIA API returned HTTP ${status}`, { status });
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
 * Client for NVIDIA NIM's OpenAI-compatible API (build.nvidia.com hosted
 * endpoints, or a self-hosted NIM via NVIDIA_BASE_URL). Uses Node's built-in
 * fetch, so no SDK dependency is needed.
 *
 * One deadline (NVIDIA_TIMEOUT_MS) covers all attempts, so retries can never
 * push a request past the server's own request timeout.
 */
export class NvidiaClient implements AiClient {
  readonly provider = 'nvidia';
  readonly defaultModel: string;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly maxTokens: number;
  private readonly fetchFn: FetchFn;

  constructor(config: AiConfig & { apiKey: string }, fetchFn: FetchFn = fetch) {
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
    const body = JSON.stringify({
      model: options.model ?? this.defaultModel,
      messages,
      max_tokens: Math.min(options.maxTokens ?? this.maxTokens, this.maxTokens),
      ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
      ...(options.topP === undefined ? {} : { top_p: options.topP }),
      stream: false,
    });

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
        if (deadline.aborted) throw new AiError('timeout', 'NVIDIA API timed out', { cause: err });
        if (signal.aborted)
          throw new AiError('aborted', 'AI request was cancelled', { cause: err });
        if (attempt < this.maxRetries) {
          await this.waitBeforeRetry(attempt, null, signal, deadline);
          continue;
        }
        throw new AiError('unavailable', 'Could not reach the NVIDIA API', { cause: err });
      }

      if (response.ok) return this.parse(response, signal, deadline);

      // Drain the body so the connection can be reused; its content may echo
      // the request, so it is not logged.
      await response.body?.cancel().catch(() => undefined);
      if (RETRYABLE_STATUSES.has(response.status) && attempt < this.maxRetries) {
        await this.waitBeforeRetry(attempt, response.headers.get('retry-after'), signal, deadline);
        continue;
      }
      throw errorForStatus(response.status);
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
      if (deadline.aborted) throw new AiError('timeout', 'NVIDIA API timed out', { cause: err });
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
      if (deadline.aborted) throw new AiError('timeout', 'NVIDIA API timed out', { cause: err });
      if (signal.aborted) throw new AiError('aborted', 'AI request was cancelled', { cause: err });
      throw new AiError('bad_response', 'NVIDIA API returned invalid JSON', { cause: err });
    }
    const parsed = completionSchema.safeParse(json);
    if (!parsed.success) {
      throw new AiError('bad_response', 'NVIDIA API response had an unexpected shape');
    }
    const data = parsed.data;
    const choice = data.choices[0]!;
    return {
      content: choice.message.content ?? '',
      model: data.model ?? this.defaultModel,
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

/** Returns an NVIDIA client, or undefined when NVIDIA_API_KEY is not set. */
export function createAiClient(config: AiConfig): AiClient | undefined {
  const { apiKey } = config;
  return apiKey ? new NvidiaClient({ ...config, apiKey }) : undefined;
}
