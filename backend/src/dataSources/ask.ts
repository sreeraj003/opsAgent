import type { AiClient } from '../ai/client.js';
import { buildChatMessages, type ChatRequest } from '../ai/chat.js';
import type { AiConfig, DataSourceConfig } from '../config.js';
import type { Pool } from '../db/pool.js';
import type { QueryExecutor } from './executor.js';
import { answerFromData, type DataAnswer } from './pipeline.js';
import { connectionForRecord } from './service.js';
import { getDataSource } from './store.js';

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

export function createDataQuestionHandler(
  pool: Pool,
  config: DataSourceConfig,
  executor: QueryExecutor,
  aiConfig?: Pick<AiConfig, 'sqlMaxTokens' | 'answerMaxTokens' | 'sqlReasoningEffort'>,
): DataQuestionHandler {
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
      signal,
    });
    return { ...answer, sourceName: record.name };
  };
}
