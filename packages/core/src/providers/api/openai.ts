import OpenAI from 'openai';
import {
  ApiKeyProvider,
  ReplyProblem,
  classifyStatus,
  retryAfterFrom,
  type ApiProviderOptions,
  type CallContext,
  type CallResult,
  type Failure,
} from './common.ts';

/**
 * Everything that speaks the OpenAI Chat Completions API, through the official `openai`
 * SDK: OpenAI itself, OpenRouter, Nebius Token Factory and any other OpenAI-compatible
 * server (vLLM, LM Studio, Together, Groq...). Chat Completions rather than the newer
 * Responses API, because it is the one every compatible server implements.
 */
export interface OpenAIPreset {
  id: string;
  label: string;
  /** null: the endpoint comes from `baseUrlEnv` and must be set. */
  baseURL: string | null;
  baseUrlEnv?: string;
  keyEnv: string[];
  keyHelp: string;
  modelEnv: string;
  defaultModel: string | null;
  /** Compatible local servers often need no key at all. */
  keyOptional?: boolean;
  /** How the key is checked for free. OpenRouter's /models is public, so it has /key. */
  pingPath: '/models' | '/key';
  headers?: Record<string, string>;
  /** Send OpenAI's organisation/project env headers. Only for OpenAI itself. */
  openaiAccountHeaders?: boolean;
}

export const OPENAI_PRESETS = {
  openai: {
    id: 'openai',
    label: 'OpenAI API',
    baseURL: 'https://api.openai.com/v1',
    baseUrlEnv: 'OPENAI_BASE_URL',
    keyEnv: ['OPENAI_API_KEY'],
    keyHelp: 'Create one at platform.openai.com.',
    modelEnv: 'ORCHEZ_OPENAI_MODEL',
    defaultModel: 'gpt-6.2-sol',
    pingPath: '/models',
    openaiAccountHeaders: true,
  },
  openrouter: {
    id: 'openrouter',
    label: 'OpenRouter',
    // https://openrouter.ai/docs/quickstart
    baseURL: 'https://openrouter.ai/api/v1',
    keyEnv: ['OPENROUTER_API_KEY'],
    keyHelp: 'Create one at openrouter.ai/keys.',
    modelEnv: 'ORCHEZ_OPENROUTER_MODEL',
    defaultModel: 'openrouter/auto',
    pingPath: '/key',
    headers: { 'X-Title': 'Orchez' },
  },
  nebius: {
    id: 'nebius',
    label: 'Nebius Token Factory',
    // https://docs.tokenfactory.nebius.com/quickstart
    baseURL: 'https://api.tokenfactory.nebius.com/v1/',
    keyEnv: ['NEBIUS_API_KEY'],
    keyHelp: 'Create one in the Nebius Token Factory console under API keys.',
    modelEnv: 'ORCHEZ_NEBIUS_MODEL',
    defaultModel: 'meta-llama/Llama-3.3-70B-Instruct',
    pingPath: '/models',
  },
  compatible: {
    id: 'openai-compatible',
    label: 'OpenAI-compatible server',
    baseURL: null,
    baseUrlEnv: 'ORCHEZ_OPENAI_COMPAT_BASE_URL',
    keyEnv: ['ORCHEZ_OPENAI_COMPAT_API_KEY'],
    keyHelp: 'Use the key your server or provider gave you; local servers often need none.',
    modelEnv: 'ORCHEZ_OPENAI_COMPAT_MODEL',
    defaultModel: null,
    keyOptional: true,
    pingPath: '/models',
  },
} satisfies Record<string, OpenAIPreset>;

export class OpenAIChatProvider extends ApiKeyProvider {
  readonly id: string;
  readonly label: string;
  defaultModel: string | null;
  protected keyEnv: string[];
  protected keyHelp: string;
  private maxTokens?: number;

  constructor(
    private preset: OpenAIPreset,
    opts: ApiProviderOptions = {},
  ) {
    super(opts);
    this.id = preset.id;
    this.label = preset.label;
    this.keyEnv = preset.keyEnv;
    this.keyHelp = preset.keyHelp;
    this.defaultModel = this.env[preset.modelEnv]?.trim() || preset.defaultModel;
    const envUrl = preset.baseUrlEnv ? this.env[preset.baseUrlEnv]?.trim() : undefined;
    this.baseURL = opts.baseURL ?? (envUrl || preset.baseURL || undefined);
    const mt = Number(this.env[`ORCHEZ_${preset.id.toUpperCase().replace(/-/g, '_')}_MAX_TOKENS`]);
    this.maxTokens = mt > 0 ? mt : undefined;
  }

  protected override key(): string | undefined {
    return super.key() ?? (this.preset.keyOptional && this.baseURL ? 'not-needed' : undefined);
  }

  protected override missingSetup(): string | null {
    if (this.baseURL) {
      try {
        const u = new URL(this.baseURL);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('bad protocol');
      } catch {
        return `${this.preset.baseUrlEnv ?? 'The base URL'} is not a valid http(s) URL.`;
      }
      return null;
    }
    return `Set ${this.preset.baseUrlEnv} to the server's address (for example http://localhost:8000/v1)${this.preset.keyOptional ? `, and ${this.keyEnv[0]} if it needs a key` : ''}, then restart Orchez.`;
  }

  override async available() {
    const base = await super.available();
    if (base.ok && this.preset.keyOptional) {
      const host = new URL(this.baseURL!).host;
      return {
        ok: true,
        detail: `${host}${super.key() ? ', key set' : ', no key'}. ${this.defaultModel ? `Model ${this.defaultModel}.` : 'Pick a model when you start a job.'}`,
      };
    }
    return base;
  }

  private client(key: string, timeoutMs: number) {
    return new OpenAI({
      apiKey: key,
      baseURL: this.baseURL,
      maxRetries: 0,
      timeout: timeoutMs,
      logLevel: 'off',
      ...(this.preset.openaiAccountHeaders ? {} : { organization: null, project: null }),
      ...(this.preset.headers ? { defaultHeaders: this.preset.headers } : {}),
      ...(this.fetchImpl ? { fetch: this.fetchImpl } : {}),
    });
  }

  protected async call({ model, key, req, signal, timeoutMs, onText, alive }: CallContext): Promise<CallResult> {
    const limit = this.maxTokens ? (this.preset.id === 'openai' ? { max_completion_tokens: this.maxTokens } : { max_tokens: this.maxTokens }) : {};
    const stream = await this.client(key, timeoutMs).chat.completions.create(
      {
        model,
        stream: true,
        stream_options: { include_usage: true },
        messages: [
          { role: 'system', content: req.system },
          { role: 'user', content: req.prompt },
        ],
        ...limit,
      },
      { signal },
    );
    let text = '';
    let finish: string | null = null;
    let usage: CallResult['usage'];
    for await (const chunk of stream) {
      alive();
      // OpenRouter reports errors after a 200 as a chunk with `error` and finish_reason "error".
      const inlineError = (chunk as { error?: { code?: number | string; message?: string } }).error;
      if (inlineError) {
        const code = Number(inlineError.code);
        throw new ReplyProblem(classifyStatus(Number.isFinite(code) && code >= 400 ? code : 502, inlineError.message ?? 'error in stream'));
      }
      const choice = chunk.choices?.[0];
      const delta = choice?.delta?.content;
      if (typeof delta === 'string' && delta) {
        text += delta;
        onText(delta);
      }
      if (choice?.finish_reason) finish = choice.finish_reason;
      if (chunk.usage) {
        const u = chunk.usage as { prompt_tokens?: number; completion_tokens?: number; cost?: number };
        usage = { inputTokens: u.prompt_tokens, outputTokens: u.completion_tokens, ...(typeof u.cost === 'number' ? { costUsd: u.cost } : {}) };
      }
    }
    if (signal.aborted) throw new ReplyProblem({ kind: 'aborted' });
    if (!finish) throw new ReplyProblem({ kind: 'malformed', message: 'The reply stream ended before the model said it was finished.' });
    if (finish === 'length') throw new ReplyProblem({ kind: 'truncated' });
    if (finish === 'content_filter') throw new ReplyProblem({ kind: 'refused', message: 'content filter' });
    if (finish === 'error') throw new ReplyProblem({ kind: 'server', message: 'The model stopped with an error.' });
    return { text, usage };
  }

  protected async ping(key: string, signal: AbortSignal): Promise<string> {
    const client = this.client(key, 15_000);
    if (this.preset.pingPath === '/key') {
      const res = (await client.get('/key', { signal })) as { data?: { label?: string; limit_remaining?: number | null } };
      if (!res || typeof res !== 'object' || !('data' in res)) throw new ReplyProblem({ kind: 'malformed', message: 'unexpected /key reply' });
      const left = res.data?.limit_remaining;
      return `Connected. The key works${typeof left === 'number' ? ` ($${left.toFixed(2)} of its limit left)` : ''}.`;
    }
    const page = await client.models.list({ signal });
    const ids = page.data.map((m) => m.id);
    if (!Array.isArray(page.data)) throw new ReplyProblem({ kind: 'malformed', message: 'unexpected /models reply' });
    const has = this.defaultModel && ids.includes(this.defaultModel);
    const where = this.preset.keyOptional ? ` to ${new URL(this.baseURL!).host}` : '';
    return `Connected${where}. ${ids.length} model${ids.length === 1 ? '' : 's'} available${has ? `, including ${this.defaultModel}` : ''}.`;
  }

  protected classify(err: unknown): Failure {
    if (err instanceof OpenAI.APIUserAbortError) return { kind: 'aborted' };
    if (err instanceof OpenAI.APIConnectionTimeoutError) return { kind: 'timeout' };
    if (err instanceof OpenAI.APIConnectionError) return { kind: 'network', message: err.message };
    if (err instanceof OpenAI.APIError) {
      // Body shape: {"error":{"message":"...","type":"...","code":"..."}}; OpenRouter adds metadata.
      const body = err.error as { message?: string; code?: string | number; metadata?: { raw?: unknown } } | undefined;
      const message = body?.message ?? err.message;
      const status = err.status ?? (Number(body?.code) >= 400 ? Number(body?.code) : 502);
      const f = classifyStatus(status, message, typeof err.code === 'string' ? err.code : String(body?.code ?? ''));
      return { ...f, retryAfterMs: retryAfterFrom(err.headers) };
    }
    return { kind: 'malformed', message: (err as Error)?.message ?? String(err) };
  }
}
