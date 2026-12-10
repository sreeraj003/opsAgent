import { Router, type Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import { buildChatMessages, chatRequestSchema } from '../ai/chat.js';
import { AiError, type AiClient, type AiErrorKind } from '../ai/client.js';
import { requireAuth } from '../auth/session.js';
import type { Config } from '../config.js';
import type { DataQuestionHandler } from '../dataSources/ask.js';
import { DataFetchError } from '../dataSources/fetcher.js';
import { feedbackSchema, recordFeedback } from '../dataSources/feedback.js';
import type { Pool } from '../db/pool.js';
import type { Metrics } from '../observability/metrics.js';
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

/** Logs an AI failure and returns its fixed public status and message. */
function publicAiError(res: Response, err: AiError): { status: number; error: string } | null {
  if (err.kind === 'aborted') return null; // The client is gone; nothing to send.
  res.req.log.warn(
    { aiErrorKind: err.kind, upstreamStatus: err.upstreamStatus, detail: err.message },
    'AI request failed',
  );
  return PUBLIC_ERRORS[err.kind];
}

export function sendAiError(res: Response, err: AiError): void {
  const failure = publicAiError(res, err);
  if (failure) res.status(failure.status).json({ error: failure.error });
}

/**
 * Answers one chat turn as plain JSON, or as server-sent events when the
 * client asked for text/event-stream:
 *   event: delta  data: {"text": "..."}   a piece of the answer
 *   event: reset  data: {}                drop the text so far (answer retried)
 *   event: done   data: <the JSON reply>  the final reply, same as non-streamed
 *   event: error  data: {"status": 504, "error": "..."}
 * The stream only starts with the first event, so failures before any text
 * still get a normal HTTP status.
 */
type Responder = {
  readonly streaming: boolean;
  delta(text: string): void;
  reset(): void;
  done(body: unknown): void;
  fail(status: number, error: string): void;
};

function responder(res: Response, streaming: boolean): Responder {
  let started = false;
  const write = (event: string, data: unknown) => {
    if (res.writableEnded || res.destroyed) return;
    if (!started) {
      started = true;
      res.status(200);
      res.set({
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        // Tells nginx not to buffer the stream.
        'X-Accel-Buffering': 'no',
      });
      res.flushHeaders();
    }
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  return {
    streaming,
    delta(text) {
      if (streaming && text) write('delta', { text });
    },
    reset() {
      if (streaming && started) write('reset', {});
    },
    done(body) {
      if (!streaming) {
        res.json(body);
        return;
      }
      write('done', body);
      res.end();
    },
    fail(status, error) {
      if (!streaming || !started) {
        res.status(status).json({ error });
        return;
      }
      write('error', { status, error });
      res.end();
    },
  };
}

function wantsStream(accept: string | undefined): boolean {
  return /(^|,)\s*text\/event-stream\b/i.test(accept ?? '');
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
  options: { metrics?: Metrics; pool?: Pool } = {},
): Router {
  const { metrics, pool } = options;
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
    const info = aiClient?.describe?.();
    res.json({
      configured: aiClient !== undefined,
      provider: info?.provider ?? aiClient?.provider ?? config.ai.primary ?? 'none',
      model: aiClient?.defaultModel ?? config.ai.model,
      fallback: info?.fallback ?? null,
    });
  });

  /** Sends a tiny prompt to prove the key, model and network path work. */
  router.post(
    '/ping',
    aiLimiter,
    asyncHandler(async (req, res) => {
      if (!aiClient) {
        sendAiError(res, new AiError('not_configured', 'No AI provider key is set'));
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

  /** Data questions in flight per user (per process). */
  const runningQuestions = new Map<string, number>();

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
        sendAiError(res, new AiError('not_configured', 'No AI provider key is set'));
        return;
      }
      const started = Date.now();
      const signal = abortOnClose(res);
      const out = responder(res, wantsStream(req.get('accept')));
      const failAi = (err: AiError) => {
        const failure = publicAiError(res, err);
        if (failure) out.fail(failure.status, failure.error);
        else if (out.streaming && res.headersSent) res.end();
      };

      const { dataSourceId } = parsed.data;
      if (dataSourceId) {
        if (!askData) {
          res.status(404).json({ error: 'Data source not found' });
          return;
        }
        // Each user may have only a few data questions running at once, and
        // every step of a question shares one deadline.
        const userId = req.user!.id;
        const running = runningQuestions.get(userId) ?? 0;
        if (running >= config.ai.maxConcurrentQuestions) {
          res.status(429).json({ error: 'You already have a question running. Wait for its answer, then ask again.' });
          return;
        }
        runningQuestions.set(userId, running + 1);
        const deadline = AbortSignal.timeout(config.ai.questionDeadlineMs);
        const questionSignal = AbortSignal.any([signal, deadline]);
        const tooSlow = () => {
          req.log.warn({ dataSourceId, latencyMs: Date.now() - started }, 'Data question deadline reached');
          out.fail(504, 'That question took too long to answer. Try again, or ask something simpler.');
        };
        try {
          const answer = await askData(
            userId,
            dataSourceId.toLowerCase(),
            parsed.data,
            aiClient,
            questionSignal,
            out.streaming ? { onDelta: (text) => out.delta(text), onReset: () => out.reset() } : undefined,
          );
          if (!answer) {
            out.fail(404, 'Data source not found');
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
              queryOrigin: answer.queryOrigin,
              answerOrigin: answer.answerOrigin,
              latencyMs: Date.now() - started,
              streamed: out.streaming,
            },
            'AI data question',
          );
          metrics?.recordQuestion({
            status: answer.status,
            latencyMs: Date.now() - started,
            aiCalls: answer.aiCalls,
            queryOrigin: answer.queryOrigin,
            answerOrigin: answer.answerOrigin,
          });
          out.done({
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
              queryOrigin: answer.queryOrigin ?? 'ai',
              answerOrigin: answer.answerOrigin ?? 'ai',
              exampleId: answer.exampleId ?? null,
            },
          });
        } catch (err) {
          if (!signal.aborted) {
            const errorKind = deadline.aborted ? 'deadline' : err instanceof AiError || err instanceof DataFetchError ? err.kind : 'internal';
            metrics?.recordQuestion({ status: 'error', latencyMs: Date.now() - started, aiCalls: 0, errorKind });
          }
          if (deadline.aborted && !signal.aborted && (err instanceof AiError || err instanceof DataFetchError)) {
            tooSlow();
            return;
          }
          if (err instanceof AiError) {
            failAi(err);
            return;
          }
          if (err instanceof DataFetchError) {
            if (err.kind === 'aborted') return;
            req.log.warn({ dataSourceId, fetchErrorKind: err.kind }, 'Data source unavailable');
            out.fail(424, `Could not use the data source: ${err.message}`);
            return;
          }
          throw err;
        } finally {
          const left = (runningQuestions.get(userId) ?? 1) - 1;
          if (left > 0) runningQuestions.set(userId, left);
          else runningQuestions.delete(userId);
        }
        return;
      }

      try {
        const result = await aiClient.chat(buildChatMessages(parsed.data), {
          ...(parsed.data.mode === 'voice' ? { maxTokens: VOICE_MAX_TOKENS } : {}),
          temperature: 0.5,
          signal,
          ...(out.streaming ? { onDelta: (text: string) => out.delta(text) } : {}),
        });
        const reply = result.content.trim();
        if (!reply) {
          failAi(new AiError('bad_response', 'AI returned an empty reply'));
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
            streamed: out.streaming,
          },
          'AI chat reply',
        );
        out.done({ reply, model: result.model, finishReason: result.finishReason });
      } catch (err) {
        if (err instanceof AiError) {
          failAi(err);
          return;
        }
        throw err;
      }
    }),
  );

  /**
   * Thumbs up/down on a data answer. The rating, question and SQL are kept
   * per source as its regression set (see npm run regression).
   */
  router.post(
    '/feedback',
    chatLimiter,
    asyncHandler(async (req, res) => {
      if (!pool) {
        res.status(404).json({ error: 'Not found' });
        return;
      }
      const parsed = feedbackSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid feedback' });
        return;
      }
      const saved = await recordFeedback(pool, req.user!.id, parsed.data);
      if (!saved) {
        res.status(404).json({ error: 'Data source not found' });
        return;
      }
      metrics?.recordFeedback(saved.rating);
      req.log.info({ dataSourceId: parsed.data.dataSourceId, rating: saved.rating, feedbackId: saved.id }, 'Answer feedback');
      res.status(201).json({ feedback: { id: saved.id, rating: saved.rating } });
    }),
  );

  return router;
}
