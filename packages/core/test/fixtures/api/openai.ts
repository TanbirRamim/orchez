import { sse } from './fake-server.ts';

/*
 * OpenAI Chat Completions fixtures, transcribed from the official docs:
 * - Streaming chunk object: https://platform.openai.com/docs/api-reference/chat-streaming/streaming
 * - Create (stream_options.include_usage, finish_reason): https://platform.openai.com/docs/api-reference/chat/create
 * - Error codes and bodies: https://platform.openai.com/docs/guides/error-codes
 * - Models list: https://platform.openai.com/docs/api-reference/models/list
 * Nebius Token Factory and OpenRouter use the same shapes; their specifics live in
 * openrouter.ts and nebius.ts.
 */

export const KEY = 'sk-proj-TESTKEY0123456789abcdefghijklmnopqrstuv';

export function chunk(delta: Record<string, unknown>, finish: string | null = null, model = 'gpt-6.2-sol', extra: Record<string, unknown> = {}) {
  return {
    id: 'chatcmpl-123',
    object: 'chat.completion.chunk',
    created: 1694268190,
    model,
    system_fingerprint: 'fp_44709d6fcb',
    choices: [{ index: 0, delta, logprobs: null, finish_reason: finish }],
    ...extra,
  };
}

export function stream(parts: string[], opts: { finish?: string; model?: string; usage?: Record<string, unknown>; preamble?: string[] } = {}) {
  const model = opts.model ?? 'gpt-6.2-sol';
  return sse([
    ...(opts.preamble ?? []),
    { data: chunk({ role: 'assistant', content: '' }, null, model) },
    ...parts.map((content) => ({ data: chunk({ content }, null, model) })),
    { data: chunk({}, opts.finish ?? 'stop', model) },
    // With stream_options.include_usage the last chunk has empty choices and the usage.
    {
      data: {
        id: 'chatcmpl-123',
        object: 'chat.completion.chunk',
        created: 1694268190,
        model,
        choices: [],
        usage: opts.usage ?? { prompt_tokens: 512, completion_tokens: 96, total_tokens: 608 },
      },
    },
    'data: [DONE]',
  ]);
}

export const partialStream = sse([{ data: chunk({ role: 'assistant', content: '' }) }, { data: chunk({ content: '<file path="a.txt">\nhalf' }) }]);

export const malformedStream = 'data: {"id":"chatcmpl-123","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"Hi"\n\n';

const err = (message: string, type: string, code: string | null, param: string | null = null) => ({ error: { message, type, param, code } });

export const errors = {
  401: err(
    'Incorrect API key provided: sk-proj-****uv. You can find your API key at https://platform.openai.com/account/api-keys.',
    'invalid_request_error',
    'invalid_api_key',
  ),
  429: err(
    'Rate limit reached for gpt-6.2-sol in organization org-abc on requests per min (RPM): Limit 500, Used 500, Requested 1.',
    'requests',
    'rate_limit_exceeded',
  ),
  quota: err('You exceeded your current quota, please check your plan and billing details.', 'insufficient_quota', 'insufficient_quota'),
  500: err('The server had an error while processing your request. Sorry about that!', 'server_error', null),
  context: err(
    "This model's maximum context length is 128000 tokens. However, your messages resulted in 131072 tokens. Please reduce the length of the messages.",
    'invalid_request_error',
    'context_length_exceeded',
    'messages',
  ),
  404: err('The model `gpt-nonexistent` does not exist or you do not have access to it.', 'invalid_request_error', 'model_not_found'),
};

export const models = {
  object: 'list',
  data: [
    { id: 'gpt-6.2-sol', object: 'model', created: 1763337600, owned_by: 'openai' },
    { id: 'gpt-6-luna', object: 'model', created: 1763337600, owned_by: 'openai' },
  ],
};
