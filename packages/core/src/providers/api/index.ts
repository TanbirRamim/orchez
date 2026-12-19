import type { ApiProviderOptions } from './common.ts';
import { AnthropicProvider } from './anthropic.ts';
import { GeminiProvider } from './gemini.ts';
import { OPENAI_PRESETS, OpenAIChatProvider } from './openai.ts';

export { ApiKeyProvider, redact, scrubSecrets, displayUrl, SECRET_ENV, classifyStatus, parseRetryAfter, type ApiProviderOptions, type Failure, type FailureKind } from './common.ts';
export { AnthropicProvider } from './anthropic.ts';
export { GeminiProvider } from './gemini.ts';
export { OpenAIChatProvider, OPENAI_PRESETS, type OpenAIPreset } from './openai.ts';

/** All API-key providers, in the order the UI lists them. */
export function apiKeyProviders(opts: ApiProviderOptions = {}) {
  return [
    new AnthropicProvider(opts),
    new OpenAIChatProvider(OPENAI_PRESETS.openai, opts),
    new GeminiProvider(opts),
    new OpenAIChatProvider(OPENAI_PRESETS.openrouter, opts),
    new OpenAIChatProvider(OPENAI_PRESETS.nebius, opts),
    new OpenAIChatProvider(OPENAI_PRESETS.compatible, opts),
  ];
}
