import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { createProviderRegistry, customProvider } from 'ai';
import { normalizeEnrichConfig } from '../config.mjs';
import { createAppleFmProvider } from './apple-fm.mjs';
export { formatEnrichError, sanitizeUrlForError, wrapEnrichError } from './errors.mjs';

function buildOpenAICompatProvider(
  name,
  { baseURL, apiKey, headers, supportsStructuredOutputs = true, defaultModel = '' },
  fetchFn,
) {
  // Note: @ai-sdk/openai-compatible@3.0.99 createOpenAICompatible does not support
  // an errorStructure setting; non-OpenAI error payloads (e.g. LM Studio {"error":"..."})
  // are parsed by formatEnrichError() from APICallError.responseBody / statusCode / url.
  const baseProvider = createOpenAICompatible({
    name,
    baseURL,
    ...(apiKey ? { apiKey } : {}),
    ...(headers && Object.keys(headers).length > 0 ? { headers } : {}),
    supportsStructuredOutputs,
    ...(fetchFn ? { fetch: fetchFn } : {}),
  });

  if (defaultModel && defaultModel !== 'default') {
    return customProvider({
      languageModels: {
        default: baseProvider.languageModel(defaultModel),
      },
      fallbackProvider: baseProvider,
    });
  }

  return baseProvider;
}

export function parseModelSpec(modelSpec) {
  if (typeof modelSpec !== 'string' || !modelSpec.trim()) {
    throw new Error('Model specification must be a non-empty string like "local:default".');
  }
  const trimmed = modelSpec.trim();
  const sepIdx = trimmed.indexOf(':');
  if (sepIdx <= 0 || sepIdx === trimmed.length - 1) {
    throw new Error(
      `Invalid model specification "${modelSpec}": expected "<provider>:<modelId>" (e.g. "local:default" or "apple:system").`,
    );
  }
  return {
    providerId: trimmed.slice(0, sepIdx),
    modelId: trimmed.slice(sepIdx + 1),
  };
}

/**
 * Create an AI SDK v7 ProviderRegistry covering:
 * - `local` (default OpenAI-compatible LM Studio / local server at http://127.0.0.1:1234/v1)
 * - custom OpenAI-compatible providers under `config.providers.custom`
 * - `google`, `anthropic`, `openai`
 * - `apple` (`apple:system` macOS FoundationModels LanguageModelV4 bridge)
 */
export function createMeetingProviderRegistry(rawConfig = {}, options = {}) {
  const config =
    rawConfig && rawConfig.providers && rawConfig.minutes && rawConfig.summarize
      ? rawConfig
      : normalizeEnrichConfig(rawConfig);

  const fetchFn = options.fetch;
  const providers = {};

  providers.local = buildOpenAICompatProvider('local', config.providers.local, fetchFn);

  for (const [id, customSpec] of Object.entries(config.providers.custom || {})) {
    providers[id] = buildOpenAICompatProvider(id, customSpec, fetchFn);
  }

  providers.google = createGoogleGenerativeAI({
    ...(config.providers.google.apiKey ? { apiKey: config.providers.google.apiKey } : {}),
    ...(config.providers.google.baseURL ? { baseURL: config.providers.google.baseURL } : {}),
    ...(fetchFn ? { fetch: fetchFn } : {}),
  });

  providers.anthropic = createAnthropic({
    ...(config.providers.anthropic.apiKey ? { apiKey: config.providers.anthropic.apiKey } : {}),
    ...(config.providers.anthropic.baseURL ? { baseURL: config.providers.anthropic.baseURL } : {}),
    ...(fetchFn ? { fetch: fetchFn } : {}),
  });

  providers.openai = createOpenAI({
    ...(config.providers.openai.apiKey ? { apiKey: config.providers.openai.apiKey } : {}),
    ...(config.providers.openai.baseURL ? { baseURL: config.providers.openai.baseURL } : {}),
    ...(fetchFn ? { fetch: fetchFn } : {}),
  });

  if (config.providers.apple?.enabled !== false) {
    providers.apple = createAppleFmProvider({
      cacheDir: config.cacheDir,
      ...options.apple,
    });
  }

  return createProviderRegistry(providers, { separator: ':' });
}

export function resolveRegistryModel(registry, modelSpec) {
  parseModelSpec(modelSpec);
  return registry.languageModel(modelSpec.trim());
}
