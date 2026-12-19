import { sse } from './fake-server.ts';

/*
 * Anthropic Messages API fixtures, transcribed from the official docs:
 * - Streaming event flow:  https://platform.claude.com/docs/en/build-with-claude/streaming
 * - Error shapes:          https://platform.claude.com/docs/en/api/errors
 * - Models list:           https://platform.claude.com/docs/en/api/models/list
 * - Stop reasons:          https://platform.claude.com/docs/en/build-with-claude/handling-stop-reasons
 */

export const KEY = 'sk-ant-api03-TESTKEY0123456789abcdefghijklmnop';

export function stream(chunks: string[], opts: { stopReason?: string; model?: string; stopDetails?: unknown } = {}) {
  return sse([
    {
      event: 'message_start',
      data: {
        type: 'message_start',
        message: {
          id: 'msg_01XFDUDYJgAACzvnptvVoYEL',
          type: 'message',
          role: 'assistant',
          content: [],
          model: opts.model ?? 'claude-sonnet-5-5',
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 472, output_tokens: 1 },
        },
      },
    },
    { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
    { event: 'ping', data: { type: 'ping' } },
    ...chunks.map((text) => ({ event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } })),
    { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
    {
      event: 'message_delta',
      data: {
        type: 'message_delta',
        delta: { stop_reason: opts.stopReason ?? 'end_turn', stop_sequence: null, ...(opts.stopDetails ? { stop_details: opts.stopDetails } : {}) },
        usage: { output_tokens: 89 },
      },
    },
    { event: 'message_stop', data: { type: 'message_stop' } },
  ]);
}

/** The first events of a stream, used for "went silent mid-reply". */
export const partialStream = stream(['<file path="a.txt">\nhalf']).split('event: content_block_stop')[0];

/** An `error` event after the stream started, as documented for overloaded_error. */
export const midStreamOverloaded =
  stream(['Hel']).split('event: content_block_stop')[0] +
  sse([{ event: 'error', data: { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } } }]);

export const malformedStream = sse([
  {
    event: 'message_start',
    data: '{"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","content":[],"model":"claude-sonnet-5-5"',
  },
]);

export const error = (type: string, message: string) => ({ type: 'error', error: { type, message }, request_id: 'req_011CSHoEeqs5C35K2UUqR7Fy' });

export const errors = {
  401: error('authentication_error', 'invalid x-api-key'),
  429: error('rate_limit_error', 'Number of request tokens has exceeded your per-minute rate limit'),
  500: error('api_error', 'Internal server error'),
  529: error('overloaded_error', 'Overloaded'),
  context: error('invalid_request_error', 'prompt is too long: 215443 tokens > 200000 maximum'),
  billing: error(
    'invalid_request_error',
    'Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.',
  ),
  404: error('not_found_error', 'model: claude-nonexistent'),
};

export const models = {
  data: [
    { type: 'model', id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5', created_at: '2026-11-24T00:00:00Z' },
    { type: 'model', id: 'claude-sonnet-5-5', display_name: 'Claude Sonnet 5.5', created_at: '2026-11-24T00:00:00Z' },
  ],
  has_more: false,
  first_id: 'claude-opus-5-5',
  last_id: 'claude-sonnet-5-5',
};
