import { createHash } from 'node:crypto';
import type { Logger } from 'pino';
import type { AiClient } from '../ai/client.js';
import { buildChatMessages, type ChatRequest } from '../ai/chat.js';
import type { AiConfig, DataSourceConfig } from '../config.js';
import type { Pool } from '../db/pool.js';
import type { QueryExecutor } from './executor.js';
import { TtlCache } from './cache.js';
import { examplesForSource, questionKey, recordExample, similarExamples, touchExample, type Example } from './examples.js';
import { answerFromData, type DataAnswer, type KnownQuery, type PipelineMemory } from './pipeline.js';
import { connectionForRecord } from './service.js';
import { getDataSource, type DataSourceRecord } from './store.js';

export type DataQuestion = DataAnswer & { sourceName: string };

/** Answers a chat turn from the user's data source; null when they have no such source. */
export type DataQuestionHandler = (
  userId: string,
  sourceId: string,
  request: ChatRequest,
  ai: AiClient,
  signal: AbortSignal,
  /** Streams the written answer as it arrives (see PipelineInput). */
  streaming?: AnswerStream,
) => Promise<DataQuestion | null>;

export type AnswerStream = { onDelta: (text: string) => void; onReset: () => void };

// Spoken answers should stay short.
const VOICE_MAX_TOKENS = 300;

// In-memory caches: bounded by entries and size. Per process.
const SQL_CACHE_ENTRIES = 2_000;
const SQL_CACHE_BYTES = 8 * 1024 * 1024;
const ANSWER_CACHE_ENTRIES = 2_000;
const ANSWER_CACHE_BYTES = 8 * 1024 * 1024;

const sha256 = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** Changes whenever the tables, columns, dialect or row limit change. */
function schemaVersion(record: DataSourceRecord): string {
  return sha256([record.sqlDialect, record.maxRows, record.tables]);
}

/**
 * What a data source remembers between questions: the approved SQL for the
 * same conversation (memory), the answer for the same rows (memory), and
 * answered questions with their SQL (database, when learning is on).
 */
function memoryFor(
  pool: Pool,
  config: DataSourceConfig,
  caches: { sql: TtlCache<KnownQuery>; answers: TtlCache<string> },
  userId: string,
  record: DataSourceRecord,
  request: ChatRequest,
  logger: Pick<Logger, 'warn'> | undefined,
): PipelineMemory {
  const scope = `${userId}:${record.id}:${schemaVersion(record)}`;
  const sqlKey = `${scope}:${sha256(request.messages.map((m) => [m.role, m.role === 'user' ? questionKey(m.content) : m.content]))}`;
  // Only a question asked on its own stands for itself; a follow-up depends on the conversation.
  const standalone = request.messages.length === 1 ? request.messages[0]!.content : undefined;
  let examples: Promise<Example[]> | undefined;
  const loadExamples = () => {
    examples ??= examplesForSource(pool, record.id).catch((err: unknown) => {
      logger?.warn({ err, dataSourceId: record.id }, 'Could not load saved questions');
      return [];
    });
    return examples;
  };

  return {
    knownQuery: async () => {
      if (config.sqlCacheTtlSeconds > 0) {
        const cached = caches.sql.get(sqlKey);
        if (cached) return cached;
      }
      if (!config.learnExamples || !standalone) return undefined;
      const key = questionKey(standalone);
      const verified = (await loadExamples()).find((e) => e.verified && questionKey(e.question) === key);
      return verified ? { sql: verified.sql, explanation: verified.explanation, origin: 'verified', exampleId: verified.id } : undefined;
    },
    examples: async () => {
      if (!config.learnExamples) return [];
      return similarExamples(request.messages.at(-1)!.content, await loadExamples(), 3);
    },
    remember: async (query) => {
      if (config.sqlCacheTtlSeconds > 0) {
        caches.sql.set(sqlKey, { sql: query.sql, explanation: query.explanation, origin: 'cache' }, config.sqlCacheTtlSeconds * 1000, query.sql.length + query.explanation.length + sqlKey.length);
      }
      if (!config.learnExamples || !standalone) return undefined;
      try {
        const key = questionKey(standalone);
        const verified = (await loadExamples()).find((e) => e.verified && questionKey(e.question) === key);
        if (verified) {
          await touchExample(pool, verified.id);
          return verified.id;
        }
        return await recordExample(pool, record.id, { question: standalone, sql: query.sql, explanation: query.explanation });
      } catch (err) {
        logger?.warn({ err, dataSourceId: record.id }, 'Could not save the answered question');
        return undefined;
      }
    },
    cachedAnswer: (key) => (config.answerCacheTtlSeconds > 0 ? caches.answers.get(`${scope}:${key}`) : undefined),
    rememberAnswer: (key, reply) => {
      if (config.answerCacheTtlSeconds > 0) {
        caches.answers.set(`${scope}:${key}`, reply, config.answerCacheTtlSeconds * 1000, reply.length + key.length);
      }
    },
  };
}

export function createDataQuestionHandler(
  pool: Pool,
  config: DataSourceConfig,
  executor: QueryExecutor,
  aiConfig?: Pick<AiConfig, 'sqlMaxTokens' | 'answerMaxTokens' | 'sqlReasoningEffort'>,
  logger?: Pick<Logger, 'warn'>,
): DataQuestionHandler {
  const caches = {
    sql: new TtlCache<KnownQuery>(SQL_CACHE_ENTRIES, SQL_CACHE_BYTES),
    answers: new TtlCache<string>(ANSWER_CACHE_ENTRIES, ANSWER_CACHE_BYTES),
  };
  const budgets = aiConfig
    ? { sqlMaxTokens: aiConfig.sqlMaxTokens, answerMaxTokens: aiConfig.answerMaxTokens, sqlReasoningEffort: aiConfig.sqlReasoningEffort }
    : undefined;
  return async (userId, sourceId, request, ai, signal, streaming) => {
    const record = await getDataSource(pool, userId, sourceId);
    if (!record) return null;
    const answer = await answerFromData({
      ai,
      executor,
      connection: connectionForRecord(record, config),
      source: record,
      request,
      systemPrompt: buildChatMessages(request)[0]!.content,
      maxPromptChars: config.maxPromptChars,
      ...(request.mode === 'voice' ? { maxAnswerTokens: VOICE_MAX_TOKENS } : {}),
      ...(budgets ? { budgets } : {}),
      ...(streaming ? { onAnswerDelta: streaming.onDelta, onAnswerReset: streaming.onReset } : {}),
      memory: memoryFor(pool, config, caches, userId, record, request, logger),
      templates: config.answerTemplates,
      signal,
    });
    return { ...answer, sourceName: record.name };
  };
}
