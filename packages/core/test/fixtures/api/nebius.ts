import { stream as openaiStream } from './openai.ts';

/*
 * Nebius Token Factory fixtures, transcribed from the official docs:
 * - Base URL https://api.tokenfactory.nebius.com/v1/ and NEBIUS_API_KEY:
 *   https://docs.tokenfactory.nebius.com/quickstart
 * - Chat completions (stream, stream_options.include_usage, response example):
 *   https://docs.tokenfactory.nebius.com/api-reference/inference/create-chat-completion
 * - List models GET /v1/models (bearer auth; 401 "Couldn't authenticate..."):
 *   https://docs.tokenfactory.nebius.com/api-reference/models/list-models
 */

export const KEY = 'nebius-TESTKEY-0123456789abcdefghij';

export const stream = (parts: string[]) =>
  openaiStream(parts, { model: 'meta-llama/Llama-3.3-70B-Instruct', usage: { completion_tokens: 26, prompt_tokens: 13, total_tokens: 39 } });

export const errors = {
  401: { detail: "Couldn't authenticate. Reason: token is not present" },
};

export const models = {
  object: 'list',
  data: [{ id: 'meta-llama/Llama-3.3-70B-Instruct', created: 1717511223, object: 'model', owned_by: 'system' }],
};
