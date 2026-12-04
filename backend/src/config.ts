import { z } from 'zod';

function isBareOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      url.origin === value.replace(/\/$/, '')
    );
  } catch {
    return false;
  }
}

const originList = z
  .string()
  .default('')
  .transform((value) =>
    value
      .split(',')
      .map((origin) => origin.trim())
      .filter((origin) => origin.length > 0),
  )
  .pipe(
    z.array(
      z.string().refine(isBareOrigin, {
        message: 'CORS origin must be http(s)://host[:port] with no path or wildcard',
      }),
    ),
  );

function isPostgresUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'postgres:' || url.protocol === 'postgresql:';
  } catch {
    return false;
  }
}

/**
 * The AI provider endpoint receives the API key, so it must be https. Plain
 * http is only accepted for a self-hosted NIM on the local machine.
 */
function isSafeAiBaseUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.username || url.password || url.search || url.hash) return false;
    if (url.protocol === 'https:') return true;
    return (
      url.protocol === 'http:' &&
      (url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]')
    );
  } catch {
    return false;
  }
}

const booleanString = z.enum(['true', 'false']).transform((value) => value === 'true');

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  CORS_ORIGINS: originList,
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
  RATE_LIMIT_MAX: z.coerce.number().int().positive().default(100),
  BODY_LIMIT: z
    .string()
    .regex(/^\d+(b|kb|mb)$/i, 'BODY_LIMIT must look like 100kb')
    .default('100kb'),
  TRUST_PROXY: z.coerce.number().int().min(0).max(10).default(0),
  LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
    .default('info'),
  DATABASE_URL: z
    .string({ message: 'DATABASE_URL is required' })
    .refine(isPostgresUrl, { message: 'DATABASE_URL must be a postgres:// URL' }),
  DB_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
  SESSION_TTL_HOURS: z.coerce.number().int().min(1).max(24 * 30).default(12),
  SESSION_IDLE_MINUTES: z.coerce.number().int().min(5).max(24 * 60).default(60),
  // Defaults to true in production. Only set false for local http:// setups.
  COOKIE_SECURE: booleanString.optional(),
  LOGIN_RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(15 * 60_000),
  LOGIN_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(10),
  // NVIDIA NIM (OpenAI-compatible). AI features are off when the key is unset.
  NVIDIA_API_KEY: z
    .string()
    .trim()
    .optional()
    .transform((value) => (value ? value : undefined))
    .pipe(
      z
        .string()
        .regex(/^[\x21-\x7e]{20,512}$/, 'NVIDIA_API_KEY looks malformed')
        .optional(),
    ),
  NVIDIA_BASE_URL: z
    .string()
    .default('https://integrate.api.nvidia.com/v1')
    .refine(isSafeAiBaseUrl, {
      message: 'NVIDIA_BASE_URL must be https:// (http:// only for localhost)',
    }),
  NVIDIA_MODEL: z
    .string()
    .regex(/^[A-Za-z0-9._/:-]{1,128}$/, 'NVIDIA_MODEL must be a model id like nvidia/nemotron-3.5-lightning-30b-a3b')
    .default('nvidia/nemotron-3.5-lightning-30b-a3b'),
  // Large models can take 20 s or more on a long schema prompt. A data
  // question makes several calls, so keep this well under the browser's
  // 100 s and nginx's 120 s limits.
  NVIDIA_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(60_000).default(30_000),
  NVIDIA_MAX_RETRIES: z.coerce.number().int().min(0).max(3).default(1),
  NVIDIA_MAX_TOKENS: z.coerce.number().int().min(1).max(32_768).default(1024),
  AI_RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
  AI_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(10),
  // Chat turns per signed-in user per window (POST /api/ai/chat).
  AI_CHAT_RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
  AI_CHAT_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(20),
  // --- Data sources (Settings > Data sources) ---
  // 32 random bytes, base64 (`openssl rand -base64 32`). Encrypts stored auth
  // header values. Without it, data sources can only be saved without auth.
  DATA_SOURCE_ENCRYPTION_KEY: z
    .string()
    .trim()
    .optional()
    .transform((value) => (value ? value : undefined))
    .pipe(
      z
        .string()
        .refine((value) => decodeKey(value) !== undefined, {
          message: 'DATA_SOURCE_ENCRYPTION_KEY must be 32 bytes, base64-encoded',
        })
        .optional(),
    ),
  // SSRF guard: endpoints on loopback, private, link-local and other
  // non-public addresses are refused unless this is true. Development only.
  DATA_SOURCE_ALLOW_PRIVATE_HOSTS: booleanString.default(false),
  // Default deadline for one data API call, retries included. Each source
  // can set its own (up to 30 s).
  DATA_SOURCE_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(30_000).default(15_000),
  // Retries for failed GETs (network errors, 429, 5xx), with backoff.
  DATA_SOURCE_MAX_RETRIES: z.coerce.number().int().min(0).max(3).default(2),
  // Max JSON body for saving a data source with its imported schema.
  DATA_SOURCE_BODY_LIMIT: z
    .string()
    .regex(/^\d+(b|kb|mb)$/i, 'DATA_SOURCE_BODY_LIMIT must look like 2mb')
    .default('2mb'),
  // In-memory cache of query results across all sources.
  DATA_SOURCE_CACHE_MAX_MB: z.coerce.number().int().min(1).max(1_024).default(50),
  DATA_SOURCE_MAX_RESPONSE_BYTES: z.coerce
    .number()
    .int()
    .min(1_024)
    .max(10_000_000)
    .default(5_000_000),
  // How much of the fetched data (as JSON text) is put in front of the AI.
  DATA_SOURCE_MAX_PROMPT_CHARS: z.coerce.number().int().min(1_000).max(200_000).default(60_000),
  DATA_SOURCE_TEST_RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
  DATA_SOURCE_TEST_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(10),
});

/** Decodes a base64 AES-256 key; undefined unless it is exactly 32 bytes. */
function decodeKey(value: string): Buffer | undefined {
  if (!/^[A-Za-z0-9+/]{43}=?$/.test(value)) return undefined;
  const key = Buffer.from(value, 'base64');
  return key.length === 32 ? key : undefined;
}

export type Config = {
  nodeEnv: 'development' | 'test' | 'production';
  port: number;
  corsOrigins: string[];
  rateLimit: { windowMs: number; max: number };
  bodyLimit: string;
  trustProxy: number;
  logLevel: string;
  databaseUrl: string;
  dbPoolMax: number;
  session: {
    ttlMs: number;
    idleMs: number;
    cookieSecure: boolean;
    cookieName: string;
  };
  loginRateLimit: { windowMs: number; max: number };
  ai: AiConfig;
  dataSources: DataSourceConfig;
};

export type DataSourceConfig = {
  /** AES-256-GCM key for stored auth headers; undefined disables them. */
  encryptionKey: Buffer | undefined;
  allowPrivateHosts: boolean;
  timeoutMs: number;
  maxRetries: number;
  bodyLimit: string;
  cacheMaxBytes: number;
  maxResponseBytes: number;
  maxPromptChars: number;
  testRateLimit: { windowMs: number; max: number };
};

export type AiConfig = {
  /** Undefined when NVIDIA_API_KEY is unset: AI routes then answer 503. */
  apiKey: string | undefined;
  baseUrl: string;
  model: string;
  timeoutMs: number;
  maxRetries: number;
  maxTokens: number;
  rateLimit: { windowMs: number; max: number };
  chatRateLimit: { windowMs: number; max: number };
};

/**
 * Reads and validates configuration from environment variables.
 * Throws with a readable message (never echoing values) when invalid.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid environment configuration: ${issues}`);
  }
  const e = parsed.data;
  const cookieSecure = e.COOKIE_SECURE ?? e.NODE_ENV === 'production';
  return {
    nodeEnv: e.NODE_ENV,
    port: e.PORT,
    corsOrigins: e.CORS_ORIGINS.map((origin) => origin.replace(/\/$/, '')),
    rateLimit: { windowMs: e.RATE_LIMIT_WINDOW_MS, max: e.RATE_LIMIT_MAX },
    bodyLimit: e.BODY_LIMIT,
    trustProxy: e.TRUST_PROXY,
    logLevel: e.LOG_LEVEL,
    databaseUrl: e.DATABASE_URL,
    dbPoolMax: e.DB_POOL_MAX,
    session: {
      ttlMs: e.SESSION_TTL_HOURS * 60 * 60_000,
      idleMs: e.SESSION_IDLE_MINUTES * 60_000,
      cookieSecure,
      // The __Host- prefix makes browsers refuse the cookie unless it is
      // Secure, has Path=/ and no Domain, so it cannot be set by subdomains.
      cookieName: cookieSecure ? '__Host-opsagent_session' : 'opsagent_session',
    },
    loginRateLimit: { windowMs: e.LOGIN_RATE_LIMIT_WINDOW_MS, max: e.LOGIN_RATE_LIMIT_MAX },
    ai: {
      apiKey: e.NVIDIA_API_KEY,
      baseUrl: e.NVIDIA_BASE_URL.replace(/\/+$/, ''),
      model: e.NVIDIA_MODEL,
      timeoutMs: e.NVIDIA_TIMEOUT_MS,
      maxRetries: e.NVIDIA_MAX_RETRIES,
      maxTokens: e.NVIDIA_MAX_TOKENS,
      rateLimit: { windowMs: e.AI_RATE_LIMIT_WINDOW_MS, max: e.AI_RATE_LIMIT_MAX },
      chatRateLimit: { windowMs: e.AI_CHAT_RATE_LIMIT_WINDOW_MS, max: e.AI_CHAT_RATE_LIMIT_MAX },
    },
    dataSources: {
      encryptionKey: e.DATA_SOURCE_ENCRYPTION_KEY
        ? decodeKey(e.DATA_SOURCE_ENCRYPTION_KEY)
        : undefined,
      allowPrivateHosts: e.DATA_SOURCE_ALLOW_PRIVATE_HOSTS,
      timeoutMs: e.DATA_SOURCE_TIMEOUT_MS,
      maxRetries: e.DATA_SOURCE_MAX_RETRIES,
      bodyLimit: e.DATA_SOURCE_BODY_LIMIT,
      cacheMaxBytes: e.DATA_SOURCE_CACHE_MAX_MB * 1024 * 1024,
      maxResponseBytes: e.DATA_SOURCE_MAX_RESPONSE_BYTES,
      maxPromptChars: e.DATA_SOURCE_MAX_PROMPT_CHARS,
      testRateLimit: {
        windowMs: e.DATA_SOURCE_TEST_RATE_LIMIT_WINDOW_MS,
        max: e.DATA_SOURCE_TEST_RATE_LIMIT_MAX,
      },
    },
  };
}
