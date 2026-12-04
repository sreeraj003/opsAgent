import type { AiConfig } from '../config.js';
import type { AiClient } from './client.js';
import { OpenAiCompatibleClient } from './nvidia.js';
import { ResilientAiClient } from './resilient.js';

/**
 * Builds the app's AI client from config: the main provider, with the
 * fallback provider and circuit breakers around it. Undefined when no
 * provider has an API key (AI routes then answer 503).
 */
export function createAiClient(config: AiConfig): ResilientAiClient | undefined {
  if (!config.primary) return undefined;
  const build = (name: NonNullable<AiConfig['fallback']>): AiClient => {
    const provider = config.providers[name];
    return new OpenAiCompatibleClient({ ...provider, apiKey: provider.apiKey! });
  };
  return new ResilientAiClient(build(config.primary), config.fallback ? build(config.fallback) : undefined, {
    models: config.models,
    fallbackModel: config.fallbackModel,
    breaker: config.breaker,
  });
}
