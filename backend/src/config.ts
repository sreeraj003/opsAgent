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
});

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
  };
}
