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

/** One server-sent event of a streamed chat completion. */
const streamChunkSchema = z.object({
  model: z.string().optional(),
  choices: z
    .array(
      z.object({
        delta: z.object({ content: z.string().nullable().optional() }).optional(),
        finish_reason: z.string().nullable().optional(),
      }),
    )
    .optional(),
  usage: completionSchema.shape.usage,
  error: z.unknown().optional(),
});

/** Streamed replies longer than this are cut off (protects memory). */
const MAX_STREAM_CHARS = 200_000;
/** A server-sent event line longer than this is treated as a broken stream. */
const MAX_STREAM_LINE_CHARS = 1_000_000;
const DEFAULT_FIRST_TOKEN_MS = 20_000;
const DEFAULT_STREAM_IDLE_MS = 15_000;

/**
 * Aborts a streamed call that goes quiet: no first piece within
 * `firstTokenMs`, or nothing for `idleMs` between pieces.
 */
class StallTimer {
  private readonly controller = new AbortController();
  private timer: ReturnType<typeof setTimeout> | undefined;
  reason: string | undefined;
  readonly signal = this.controller.signal;

  arm(ms: number, reason: string): void {
    this.clear();
    this.timer = setTimeout(() => {
      this.reason = reason;
      this.controller.abort(new Error(reason));
    }, ms);
  }

  clear(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }
}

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
  private readonly firstTokenMs: number;
  private readonly streamIdleMs: number;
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
    this.firstTokenMs = config.streamFirstTokenMs ?? DEFAULT_FIRST_TOKEN_MS;
    this.streamIdleMs = config.streamIdleMs ?? DEFAULT_STREAM_IDLE_MS;
    this.fetchFn = fetchFn;
  }

  async chat(messages: readonly ChatMessage[], options: ChatOptions = {}): Promise<ChatResult> {
    if (messages.length === 0) {
      throw new AiError('invalid_request', 'At least one message is required');
    }
    const useSchema = Boolean(options.jsonSchema) && this.jsonSchemaSupported;
    const streaming = Boolean(options.onDelta);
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
        stream: streaming,
      });
    let body = makeBody(useSchema);
    let schemaSent = useSchema;

    const deadline = AbortSignal.timeout(this.timeoutMs);
    const stall = new StallTimer();
    const signal = AbortSignal.any([deadline, stall.signal, ...(options.signal ? [options.signal] : [])]);

    try {
      return await this.send(() => body, signal, deadline, stall, streaming, options.onDelta, () => {
        if (!schemaSent) return false;
        // Some models or deployments do not support structured output: send
        // the same request once more without it (the reply is still validated).
        this.jsonSchemaSupported = false;
        schemaSent = false;
        body = makeBody(false);
        return true;
      });
    } finally {
      stall.clear();
    }
  }

  private async send(
    body: () => string,
    signal: AbortSignal,
    deadline: AbortSignal,
    stall: StallTimer,
    streaming: boolean,
    onDelta: ((text: string) => void) | undefined,
    dropSchema: () => boolean,
  ): Promise<ChatResult> {
    for (let attempt = 0; ; attempt++) {
      let response: Response;
      if (streaming) stall.arm(this.firstTokenMs, `${this.label} API sent nothing within ${this.firstTokenMs} ms`);
      try {
        response = await this.fetchFn(`${this.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${this.apiKey}`,
            'Content-Type': 'application/json',
            Accept: streaming ? 'text/event-stream' : 'application/json',
          },
          body: body(),
          signal,
          redirect: 'error',
        });
      } catch (err) {
        if (deadline.aborted) throw new AiError('timeout', `${this.label} API timed out`, { cause: err });
        if (stall.reason) throw new AiError('timeout', stall.reason, { cause: err });
        if (signal.aborted)
          throw new AiError('aborted', 'AI request was cancelled', { cause: err });
        if (attempt < this.maxRetries) {
          await this.waitBeforeRetry(attempt, null, signal, deadline);
          continue;
        }
        throw new AiError('unavailable', `Could not reach the ${this.label} API`, { cause: err });
      }

      if (response.ok) {
        const result = await (streaming && onDelta
          ? this.parseStream(response, signal, deadline, stall, onDelta)
          : this.parse(response, signal, deadline));
        return { ...result, attempts: attempt + 1 };
      }

      stall.clear();
      // Drain the body so the connection can be reused; its content may echo
      // the request, so it is not logged.
      await response.body?.cancel().catch(() => undefined);
      if ((response.status === 400 || response.status === 422) && dropSchema()) {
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

  /**
   * Reads a server-sent event stream, passing each piece of text on as it
   * arrives. Any event (also a keep-alive comment) counts as activity.
   */
  private async parseStream(
    response: Response,
    signal: AbortSignal,
    deadline: AbortSignal,
    stall: StallTimer,
    onDelta: (text: string) => void,
  ): Promise<ChatResult> {
    if (!response.body) throw new AiError('bad_response', `${this.label} API sent an empty stream`);
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    let content = '';
    let model: string | undefined;
    let finishReason: string | null = null;
    let usage: ChatResult['usage'] = null;
    let done = false;

    /** Handles one line; true once the stream is finished. */
    const handle = (line: string): boolean => {
      if (!line.startsWith('data:')) return false;
      const data = line.slice(5).trim();
      if (data === '[DONE]') return true;
      let json: unknown;
      try {
        json = JSON.parse(data);
      } catch (err) {
        throw new AiError('bad_response', `${this.label} API sent invalid JSON in its stream`, { cause: err });
      }
      const chunk = streamChunkSchema.safeParse(json);
      if (!chunk.success) throw new AiError('bad_response', `${this.label} API stream had an unexpected shape`);
      if (chunk.data.error !== undefined) throw new AiError('unavailable', `${this.label} API reported an error mid-stream`);
      model = chunk.data.model ?? model;
      if (chunk.data.usage) {
        usage = {
          promptTokens: chunk.data.usage.prompt_tokens,
          completionTokens: chunk.data.usage.completion_tokens,
          totalTokens: chunk.data.usage.total_tokens,
        };
      }
      const choice = chunk.data.choices?.[0];
      if (!choice) return false;
      if (choice.finish_reason) finishReason = choice.finish_reason;
      const piece = choice.delta?.content;
      if (!piece) return false;
      const room = MAX_STREAM_CHARS - content.length;
      if (room <= 0) {
        finishReason = 'length';
        return true;
      }
      const kept = piece.slice(0, room);
      content += kept;
      onDelta(kept);
      return false;
    };

    try {
      while (!done) {
        const { value, done: ended } = await reader.read();
        if (ended) break;
        stall.arm(this.streamIdleMs, `${this.label} API stream went quiet for ${this.streamIdleMs} ms`);
        buffer += value;
        let newline: number;
        while (!done && (newline = buffer.indexOf('\n')) >= 0) {
          done = handle(buffer.slice(0, newline).replace(/\r$/, ''));
          buffer = buffer.slice(newline + 1);
        }
        if (buffer.length > MAX_STREAM_LINE_CHARS) {
          throw new AiError('bad_response', `${this.label} API sent an oversized stream event`);
        }
      }
      if (!done && buffer) done = handle(buffer.replace(/\r$/, ''));
    } catch (err) {
      if (err instanceof AiError) throw err;
      if (deadline.aborted) throw new AiError('timeout', `${this.label} API timed out`, { cause: err });
      if (stall.reason) throw new AiError('timeout', stall.reason, { cause: err });
      if (signal.aborted) throw new AiError('aborted', 'AI request was cancelled', { cause: err });
      throw new AiError('unavailable', `${this.label} API stream broke off`, { cause: err });
    } finally {
      stall.clear();
      await reader.cancel().catch(() => undefined);
    }
    if (!done && finishReason === null) {
      // The connection closed without the end marker: the reply may be cut.
      throw new AiError('unavailable', `${this.label} API stream ended early`);
    }
    return {
      content,
      model: model ?? this.defaultModel,
      provider: this.provider,
      finishReason,
      usage,
    };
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
