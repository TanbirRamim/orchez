import { ApiError, GoogleGenAI } from '@google/genai';
import { ApiKeyProvider, ReplyProblem, classifyStatus, type ApiProviderOptions, type CallContext, type CallResult, type Failure } from './common.ts';

const BLOCKED = new Set(['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'IMAGE_SAFETY', 'LANGUAGE']);

/**
 * Gemini through the Gemini API (Google AI Studio keys), with the official
 * `@google/genai` SDK. Vertex AI is switched off explicitly, so a stray
 * GOOGLE_GENAI_USE_VERTEXAI can't send requests (and bills) somewhere else.
 */
export class GeminiProvider extends ApiKeyProvider {
  readonly id = 'google';
  readonly label = 'Google Gemini API';
  defaultModel: string;
  protected keyEnv = ['GEMINI_API_KEY', 'GOOGLE_API_KEY'];
  protected keyHelp = 'Create one at aistudio.google.com/apikey.';
  private maxTokens?: number;

  constructor(opts: ApiProviderOptions = {}) {
    super(opts);
    this.defaultModel = this.env.ORCHEZ_GEMINI_MODEL?.trim() || 'gemini-3.8-flash';
    const mt = Number(this.env.ORCHEZ_GEMINI_MAX_TOKENS);
    this.maxTokens = mt > 0 ? mt : undefined;
  }

  private client(key: string) {
    return new GoogleGenAI({
      apiKey: key,
      vertexai: false,
      httpOptions: {
        ...(this.baseURL ? { baseUrl: this.baseURL } : {}),
        ...(this.fetchImpl ? { fetch: this.fetchImpl } : {}),
      },
    });
  }

  protected async call({ model, key, req, signal, onText, alive }: CallContext): Promise<CallResult> {
    const stream = await this.client(key).models.generateContentStream({
      model,
      contents: [{ role: 'user', parts: [{ text: req.prompt }] }],
      config: {
        systemInstruction: req.system,
        abortSignal: signal,
        ...(this.maxTokens ? { maxOutputTokens: this.maxTokens } : {}),
      },
    });
    let text = '';
    let finish: string | undefined;
    let usage: CallResult['usage'];
    for await (const chunk of stream) {
      alive();
      const block = chunk.promptFeedback?.blockReason;
      if (block) throw new ReplyProblem({ kind: 'refused', message: `prompt blocked: ${block}` });
      const cand = chunk.candidates?.[0];
      // Read parts ourselves: `chunk.text` warns on stderr when thought parts are present.
      for (const part of cand?.content?.parts ?? []) {
        if (typeof part.text === 'string' && part.text && !part.thought) {
          text += part.text;
          onText(part.text);
        }
      }
      if (cand?.finishReason) finish = String(cand.finishReason);
      if (chunk.usageMetadata) usage = { inputTokens: chunk.usageMetadata.promptTokenCount, outputTokens: chunk.usageMetadata.candidatesTokenCount };
    }
    if (signal.aborted) throw new ReplyProblem({ kind: 'aborted' });
    if (!finish) throw new ReplyProblem({ kind: 'malformed', message: 'The reply stream ended before the model said it was finished.' });
    if (finish === 'MAX_TOKENS') throw new ReplyProblem({ kind: 'truncated' });
    if (finish && BLOCKED.has(finish)) throw new ReplyProblem({ kind: 'refused', message: `finish reason ${finish}` });
    if (finish === 'MALFORMED_FUNCTION_CALL' || finish === 'OTHER') throw new ReplyProblem({ kind: 'malformed', message: `finish reason ${finish}` });
    return { text, usage };
  }

  protected async ping(key: string, signal: AbortSignal): Promise<string> {
    const pager = await this.client(key).models.list({ config: { pageSize: 100, abortSignal: signal } });
    const names = pager.page.map((m) => (m.name ?? '').replace(/^models\//, ''));
    const has = names.includes(this.defaultModel);
    return `Connected. The key works${has ? ` and ${this.defaultModel} is available` : ''}.`;
  }

  protected classify(err: unknown): Failure {
    const e = err as Error;
    // Only a real abort is a stop. An API error that merely says "aborted" (status ABORTED,
    // a 409 for a conflict) is the service's answer and is reported as one. Our own stop
    // and timeout are told apart from this before classify() is called.
    if (err instanceof ApiError) {
      // Message is the JSON body: {"error":{"code":429,"message":"...","status":"RESOURCE_EXHAUSTED"}}
      let message = err.message;
      let status = err.status;
      const json = /\{[\s\S]*\}$/.exec(err.message)?.[0];
      if (json) {
        try {
          const body = JSON.parse(json) as { error?: { message?: string; status?: string; code?: number } };
          message = body.error?.message ?? message;
          if (body.error?.status) message = `${body.error.status}: ${message}`;
          status = status || body.error?.code || 500;
        } catch {
          // keep the raw message
        }
      }
      // 429s carry google.rpc.RetryInfo, e.g. "retryDelay": "17s"
      const delay = /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/.exec(err.message)?.[1];
      return { ...classifyStatus(status, message), ...(delay ? { retryAfterMs: Number(delay) * 1000 } : {}) };
    }
    if (e?.name === 'AbortError') return { kind: 'aborted' };
    if (e instanceof TypeError && /fetch failed|ECONNREFUSED|ENOTFOUND|network/i.test(`${e.message} ${String((e as { cause?: unknown }).cause ?? '')}`)) {
      return { kind: 'network', message: e.message };
    }
    return { kind: 'malformed', message: e?.message ?? String(err) };
  }
}
