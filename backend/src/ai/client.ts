/**
 * Provider-agnostic AI client contract. Routes and services depend on this
 * type, never on the NVIDIA implementation, so the provider can be swapped
 * or faked in tests.
 */
export type ChatRole = 'system' | 'user' | 'assistant';

export type ChatMessage = { role: ChatRole; content: string };

export type ChatOptions = {
  /** Overrides the configured default model for this call. */
  model?: string;
  /** Capped at the configured NVIDIA_MAX_TOKENS. */
  maxTokens?: number;
  temperature?: number;
  topP?: number;
  /** Lets the caller cancel, e.g. when the HTTP client disconnects. */
  signal?: AbortSignal;
};

export type ChatResult = {
  content: string;
  model: string;
  finishReason: string | null;
  usage: { promptTokens: number; completionTokens: number; totalTokens: number } | null;
};

export interface AiClient {
  readonly provider: string;
  readonly defaultModel: string;
  chat(messages: readonly ChatMessage[], options?: ChatOptions): Promise<ChatResult>;
}

export type AiErrorKind =
  | 'not_configured'
  | 'invalid_request'
  | 'auth'
  | 'rate_limited'
  | 'timeout'
  | 'aborted'
  | 'unavailable'
  | 'bad_response';

/**
 * A failed AI call. `message` is safe to log but is never sent to API
 * clients as-is: routes map `kind` to a fixed public message.
 */
export class AiError extends Error {
  readonly kind: AiErrorKind;
  readonly upstreamStatus: number | undefined;

  constructor(kind: AiErrorKind, message: string, options?: { status?: number; cause?: unknown }) {
    super(message, { cause: options?.cause });
    this.name = 'AiError';
    this.kind = kind;
    this.upstreamStatus = options?.status;
  }
}
