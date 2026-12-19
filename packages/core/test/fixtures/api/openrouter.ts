import { sse } from './fake-server.ts';
import { chunk, stream as openaiStream } from './openai.ts';

/*
 * OpenRouter fixtures, transcribed from the official docs:
 * - OpenAI-compatible chat completions: https://openrouter.ai/docs/api/reference/overview
 * - Streaming, ": OPENROUTER PROCESSING" comments and mid-stream errors:
 *   https://openrouter.ai/docs/api/reference/streaming
 * - Error codes and body {"error":{"code","message","metadata"}}:
 *   https://openrouter.ai/docs/api/reference/errors-and-debugging
 * - Usage accounting (usage.cost in credits/USD): https://openrouter.ai/docs/use-cases/usage-accounting
 * - Current key: GET /api/v1/key https://openrouter.ai/docs/api/api-reference/api-keys/get-current-key
 */

export const KEY = 'sk-or-v1-TESTKEY0123456789abcdefghijklmnopqrstuvwxyz';

export const stream = (parts: string[]) =>
  openaiStream(parts, {
    model: 'openai/gpt-6.2-sol',
    preamble: [': OPENROUTER PROCESSING', ': OPENROUTER PROCESSING'],
    usage: { prompt_tokens: 512, completion_tokens: 96, total_tokens: 608, cost: 0.00123 },
  });

/** After a 200, OpenRouter sends the error as a chunk with finish_reason "error". */
export const midStreamError = sse([
  { data: chunk({ role: 'assistant', content: '' }, null, 'openai/gpt-6.2-sol') },
  {
    data: chunk({ content: '' }, 'error', 'openai/gpt-6.2-sol', {
      provider: 'openai',
      error: { code: 'server_error', message: 'Provider disconnected unexpectedly' },
    }),
  },
]);

const err = (code: number, message: string, metadata?: Record<string, unknown>) => ({ error: { code, message, ...(metadata ? { metadata } : {}) } });

export const errors = {
  401: err(401, 'No cookie auth credentials found'),
  402: err(402, 'Insufficient credits. Add more using https://openrouter.ai/credits'),
  429: err(429, 'Rate limit exceeded: free-models-per-min.'),
  502: err(502, 'Provider returned error', { provider_name: 'OpenAI', raw: 'upstream error' }),
  500: err(500, 'Internal Server Error'),
  context: err(
    400,
    'This endpoint\'s maximum context length is 128000 tokens. However, you requested about 140000 tokens. Please reduce the length of either one, or use the "middle-out" transform to compress your prompt automatically.',
  ),
};

export const key = {
  data: { label: 'sk-or-v1-abc...xyz', limit: 10, limit_remaining: 7.5, usage: 2.5, is_free_tier: false, is_management_key: false },
};
