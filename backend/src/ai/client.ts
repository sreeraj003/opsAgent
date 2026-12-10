/**
 * Provider-agnostic AI client contract. Routes and services depend on this
 * type, never on the NVIDIA implementation, so the provider can be swapped
 * or faked in tests.
 */
export type ChatRole = 'system' | 'user' | 'assistant';

export type ChatMessage = { role: ChatRole; content: string };

/** What a call is for; picks the configured model and token budget. */
export type ChatPurpose = 'chat' | 'sql' | 'answer';

/** A JSON Schema the reply must follow (structured output). */
export type JsonSchema = { name: string; schema: Record<string, unknown> };

export type ChatOptions = {
  /** Overrides the configured default model for this call. */
  model?: string;
  purpose?: ChatPurpose;
  /** Upper bound on generated tokens (default: the provider setting). */
  maxTokens?: number;
  temperature?: number;
  topP?: number;
  /** Ask for JSON matching this schema, where the provider supports it. */
  jsonSchema?: JsonSchema;
  /** Provider reasoning control (e.g. "low"); only sent when set. */
  reasoningEffort?: string;
  /** Prefer the fallback provider, e.g. after an empty or cut-off reply. */
  preferFallback?: boolean;
  /** Lets the caller cancel, e.g. when the HTTP client disconnects. */
  signal?: AbortSignal;
  /**
   * Streams the reply: called with each piece of text as it arrives. Once a
   * piece has been passed on, the call is never retried or failed over, so
   * the caller never sees the same text twice.
   */
  onDelta?: (text: string) => void;
};

export type ChatResult = {
  content: string;
  model: string;
  /** Which provider answered ("xai", "nvidia", ...). */
  provider?: string;
  finishReason: string | null;
  usage: { promptTokens: number; completionTokens: number; totalTokens: number } | null;
  /** HTTP attempts the provider needed (1 = no retry), when known. */
  attempts?: number;
  /** Providers tried for this call (2 = it failed over), when known. */
  providersTried?: number;
};

export interface AiClient {
  readonly provider: string;
  readonly defaultModel: string;
  chat(messages: readonly ChatMessage[], options?: ChatOptions): Promise<ChatResult>;
  /** Provider and model names for display; never secrets. */
  describe?(): { provider: string; model: string; fallback: { provider: string; model: string } | null };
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
