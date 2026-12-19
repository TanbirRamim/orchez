import { sse } from './fake-server.ts';

/*
 * Gemini API fixtures, transcribed from the official docs:
 * - streamGenerateContent (?alt=sse) and GenerateContentResponse:
 *   https://ai.google.dev/api/generate-content#method:-models.streamgeneratecontent
 * - FinishReason values (STOP, MAX_TOKENS, SAFETY...): https://ai.google.dev/api/generate-content#FinishReason
 * - Error statuses (INVALID_ARGUMENT, RESOURCE_EXHAUSTED...) and bodies:
 *   https://ai.google.dev/gemini-api/docs/troubleshooting
 * - Models list: https://ai.google.dev/api/models#method:-models.list
 */

export const KEY = 'AIzaSyTESTKEY0123456789abcdefghijklmnop';

const candidate = (text: string, finishReason?: string) => ({
  content: { parts: [{ text }], role: 'model' },
  index: 0,
  ...(finishReason ? { finishReason } : {}),
});

export function stream(parts: string[], opts: { finish?: string; thought?: string } = {}) {
  return sse([
    ...(opts.thought
      ? [{ data: { candidates: [{ content: { parts: [{ text: opts.thought, thought: true }], role: 'model' }, index: 0 }], modelVersion: 'gemini-3.8-flash' } }]
      : []),
    ...parts.map((t, i) => ({
      data: {
        candidates: [candidate(t, i === parts.length - 1 ? (opts.finish ?? 'STOP') : undefined)],
        ...(i === parts.length - 1 ? { usageMetadata: { promptTokenCount: 431, candidatesTokenCount: 77, totalTokenCount: 508 } } : {}),
        modelVersion: 'gemini-3.8-flash',
        responseId: 'mAitaJGkDvuMqtsPx6TH6Ac',
      },
    })),
  ]);
}

export const partialStream = sse([{ data: { candidates: [candidate('<file path="a.txt">\nhalf')], modelVersion: 'gemini-3.8-flash' } }]);

export const malformedStream = 'data: {"candidates":[{"content":{"parts":[{"text":"Hi"}\n\n';

export const blockedPrompt = sse([{ data: { promptFeedback: { blockReason: 'PROHIBITED_CONTENT' }, modelVersion: 'gemini-3.8-flash' } }]);

const err = (code: number, status: string, message: string, details: unknown[] = []) => ({ error: { code, message, status, details } });

export const errors = {
  // A bad key is a 400 INVALID_ARGUMENT with reason API_KEY_INVALID, not a 401.
  badKey: err(400, 'INVALID_ARGUMENT', 'API key not valid. Please pass a valid API key.', [
    {
      '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
      reason: 'API_KEY_INVALID',
      domain: 'googleapis.com',
      metadata: { service: 'generativelanguage.googleapis.com' },
    },
  ]),
  429: err(429, 'RESOURCE_EXHAUSTED', 'You exceeded your current quota, please check your plan and billing details.', [
    { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '0s' },
  ]),
  rate: err(429, 'RESOURCE_EXHAUSTED', 'Resource has been exhausted (e.g. check quota).', [
    { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '0s' },
  ]),
  500: err(500, 'INTERNAL', 'An internal error has occurred. Please retry or report in https://developers.generativeai.google/guide/troubleshooting'),
  503: err(503, 'UNAVAILABLE', 'The model is overloaded. Please try again later.'),
  context: err(400, 'INVALID_ARGUMENT', 'The input token count (1200000) exceeds the maximum number of tokens allowed (1048576).'),
  404: err(404, 'NOT_FOUND', 'models/gemini-nonexistent is not found for API version v1beta, or is not supported for generateContent.'),
};

export const models = {
  models: [
    { name: 'models/gemini-3.8-flash', displayName: 'Gemini 3.8 Flash', supportedGenerationMethods: ['generateContent', 'countTokens'] },
    { name: 'models/gemini-3.1-pro-preview', displayName: 'Gemini 3.1 Pro Preview', supportedGenerationMethods: ['generateContent'] },
  ],
  nextPageToken: '',
};
