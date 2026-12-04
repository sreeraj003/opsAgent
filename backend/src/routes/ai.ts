import { Router, type Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import { buildChatMessages, chatRequestSchema } from '../ai/chat.js';
import { AiError, type AiClient, type AiErrorKind } from '../ai/client.js';
import { requireAuth } from '../auth/session.js';
import type { Config } from '../config.js';
import type { DataQuestionHandler } from '../dataSources/ask.js';
import { DataFetchError } from '../dataSources/fetcher.js';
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

// Spoken replies should be short; this caps cost and read-aloud time.
const VOICE_MAX_TOKENS = 300;

/**
 * Integration endpoints (status, ping) and the assistant chat endpoint.
 */
export function aiRouter(
  aiClient: AiClient | undefined,
  config: Config,
  askData?: DataQuestionHandler,
): Router {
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

  // Per signed-in user rather than per IP, so people behind one NAT do not
  // share a budget and one user cannot spread calls across addresses.
  // requireAuth runs first, so req.user is always set here.
  const chatLimiter = rateLimit({
    windowMs: config.ai.chatRateLimit.windowMs,
    limit: config.ai.chatRateLimit.max,
    keyGenerator: (req) => `user:${req.user!.id}`,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { error: 'You are sending messages too quickly. Wait a moment and try again.' },
  });

  /**
   * One assistant turn. The browser keeps the conversation and sends the
   * recent history each time; nothing is stored on the server.
   */
  router.post(
    '/chat',
    chatLimiter,
    asyncHandler(async (req, res) => {
      const parsed = chatRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid request' });
        return;
      }
      if (!aiClient) {
        sendAiError(res, new AiError('not_configured', 'NVIDIA_API_KEY is not set'));
        return;
      }
      const started = Date.now();
      const signal = abortOnClose(res);

      const { dataSourceId } = parsed.data;
      if (dataSourceId) {
        if (!askData) {
          res.status(404).json({ error: 'Data source not found' });
          return;
        }
        try {
          const answer = await askData(req.user!.id, dataSourceId.toLowerCase(), parsed.data, aiClient, signal);
          if (!answer) {
            res.status(404).json({ error: 'Data source not found' });
            return;
          }
          // Never log the question, SQL or rows: only the outcome and sizes.
          req.log.info(
            {
              dataSourceId,
              mode: parsed.data.mode,
              status: answer.status,
              aiCalls: answer.aiCalls,
              sqlChars: answer.sql?.length ?? 0,
              tables: answer.tablesUsed.length,
              rows: answer.result?.returnedRows,
              cache: answer.exec?.cache,
              attempts: answer.exec?.attempts,
              fetchMs: answer.exec?.durationMs,
              latencyMs: Date.now() - started,
            },
            'AI data question',
          );
          res.json({
            reply: answer.reply,
            model: aiClient.defaultModel,
            dataSource: { name: answer.sourceName },
            query: {
              status: answer.status,
              sql: answer.sql,
              interpretation: answer.interpretation ?? null,
              tables: answer.tablesUsed,
              result: answer.result,
              cached: answer.exec?.cache === 'hit',
            },
          });
        } catch (err) {
          if (err instanceof AiError) {
            sendAiError(res, err);
            return;
          }
          if (err instanceof DataFetchError) {
            if (err.kind === 'aborted') return;
            req.log.warn({ dataSourceId, fetchErrorKind: err.kind }, 'Data source unavailable');
            res.status(424).json({ error: `Could not use the data source: ${err.message}` });
            return;
          }
          throw err;
        }
        return;
      }

      try {
        const result = await aiClient.chat(buildChatMessages(parsed.data), {
          ...(parsed.data.mode === 'voice' ? { maxTokens: VOICE_MAX_TOKENS } : {}),
          temperature: 0.5,
          signal,
        });
        const reply = result.content.trim();
        if (!reply) {
          sendAiError(res, new AiError('bad_response', 'AI returned an empty reply'));
          return;
        }
        // Message content is never logged: only sizes and timings.
        req.log.info(
          {
            model: result.model,
            mode: parsed.data.mode,
            turns: parsed.data.messages.length,
            latencyMs: Date.now() - started,
            usage: result.usage,
          },
          'AI chat reply',
        );
        res.json({ reply, model: result.model, finishReason: result.finishReason });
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
