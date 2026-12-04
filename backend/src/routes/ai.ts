import { Router, type Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import { AiError, type AiClient, type AiErrorKind } from '../ai/client.js';
import { requireAuth } from '../auth/session.js';
import type { Config } from '../config.js';
import { asyncHandler } from '../middleware/asyncHandler.js';

/** Fixed public messages: upstream details stay in the server log. */
const PUBLIC_ERRORS: Record<Exclude<AiErrorKind, 'aborted'>, { status: number; error: string }> = {
  not_configured: { status: 503, error: 'AI is not configured on this server' },
  auth: { status: 502, error: 'AI provider rejected the server credentials' },
  rate_limited: { status: 429, error: 'AI provider is busy. Try again shortly.' },
  timeout: { status: 504, error: 'AI provider timed out' },
  invalid_request: { status: 502, error: 'AI provider rejected the request' },
  unavailable: { status: 502, error: 'AI provider is unavailable' },
  bad_response: { status: 502, error: 'AI provider returned an unexpected response' },
};

export function sendAiError(res: Response, err: AiError): void {
  if (err.kind === 'aborted') return; // The client is gone; nothing to send.
  const { status, error } = PUBLIC_ERRORS[err.kind];
  res.req.log.warn(
    { aiErrorKind: err.kind, upstreamStatus: err.upstreamStatus, detail: err.message },
    'AI request failed',
  );
  res.status(status).json({ error });
}

/** Cancels the upstream call when the HTTP client disconnects early. */
function abortOnClose(res: Response): AbortSignal {
  const controller = new AbortController();
  res.on('close', () => {
    if (!res.writableFinished) controller.abort();
  });
  return controller.signal;
}

/**
 * Integration endpoints only: they show whether the AI provider is wired up.
 * Product features add their own routes and reuse the AiClient.
 */
export function aiRouter(aiClient: AiClient | undefined, config: Config): Router {
  const router = Router();

  router.use(requireAuth);
  router.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  // Calls cost money and quota, so they get a tighter per-IP limit.
  const aiLimiter = rateLimit({
    windowMs: config.ai.rateLimit.windowMs,
    limit: config.ai.rateLimit.max,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { error: 'Too many AI requests. Try again later.' },
  });

  /** Configuration status. Makes no upstream call. */
  router.get('/status', (_req, res) => {
    res.json({
      configured: aiClient !== undefined,
      provider: 'nvidia',
      model: aiClient?.defaultModel ?? config.ai.model,
    });
  });

  /** Sends a tiny prompt to prove the key, model and network path work. */
  router.post(
    '/ping',
    aiLimiter,
    asyncHandler(async (req, res) => {
      if (!aiClient) {
        sendAiError(res, new AiError('not_configured', 'NVIDIA_API_KEY is not set'));
        return;
      }
      const started = Date.now();
      try {
        const result = await aiClient.chat(
          [{ role: 'user', content: 'Reply with exactly one word: pong' }],
          { maxTokens: 8, temperature: 0, signal: abortOnClose(res) },
        );
        const latencyMs = Date.now() - started;
        req.log.info({ model: result.model, latencyMs, usage: result.usage }, 'AI ping succeeded');
        res.json({
          ok: true,
          provider: aiClient.provider,
          model: result.model,
          reply: result.content.trim().slice(0, 50),
          latencyMs,
        });
      } catch (err) {
        if (err instanceof AiError) {
          sendAiError(res, err);
          return;
        }
        throw err;
      }
    }),
  );

  return router;
}
