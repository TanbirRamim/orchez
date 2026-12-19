import Anthropic from '@anthropic-ai/sdk';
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
 * Claude through the Anthropic API, with the official `@anthropic-ai/sdk`.
 * Billed to the user's API key (ANTHROPIC_API_KEY), not to a Claude subscription; for
 * the subscription use the Claude Code provider instead.
 *
 * Requests are streamed (`client.beta.messages.stream`), which the SDK recommends for
 * long outputs and which lets the feed show progress while files are being written.
 * Server-side refusal fallback is requested with `fallbacks: "default"`: if the model
 * declines for policy reasons, Anthropic may finish the turn on its designated fallback
 * model, billed at that model's rate. Set ORCHEZ_ANTHROPIC_FALLBACKS=off to turn it off.
 */
export class AnthropicProvider extends ApiKeyProvider {
  readonly id = 'anthropic';
  readonly label = 'Anthropic API';
  defaultModel: string;
  protected keyEnv = ['ANTHROPIC_API_KEY'];
  protected keyHelp = 'Create one at console.anthropic.com.';
  private maxTokens: number;

  constructor(opts: ApiProviderOptions = {}) {
    super(opts);
    this.defaultModel = this.env.ORCHEZ_ANTHROPIC_MODEL?.trim() || 'claude-sonnet-5-5';
    this.maxTokens = Number(this.env.ORCHEZ_ANTHROPIC_MAX_TOKENS) || 64_000;
  }

  private client(key: string, timeoutMs: number) {
    return new Anthropic({
      apiKey: key,
      authToken: null,
      // undefined lets the SDK honour ANTHROPIC_BASE_URL, as it does everywhere else
      baseURL: this.baseURL,
      maxRetries: 0,
      timeout: timeoutMs,
      logLevel: 'off',
      ...(this.fetchImpl ? { fetch: this.fetchImpl } : {}),
    });
  }

  protected async call({ model, key, req, signal, timeoutMs, onText, alive }: CallContext): Promise<CallResult> {
    const fallbacks = this.env.ORCHEZ_ANTHROPIC_FALLBACKS?.toLowerCase() !== 'off';
    const stream = this.client(key, timeoutMs).beta.messages.stream(
      {
        model,
        max_tokens: this.maxTokens,
        system: req.system,
        messages: [{ role: 'user', content: req.prompt }],
        ...(fallbacks ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const } : {}),
      },
      { signal },
    );
    for await (const ev of stream) {
      alive();
      if (ev.type === 'content_block_delta' && ev.delta.type === 'text_delta') onText(ev.delta.text);
    }
    const msg = await stream.finalMessage();
    const text = msg.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
    switch (msg.stop_reason) {
      case 'max_tokens':
        throw new ReplyProblem({ kind: 'truncated' });
      case 'model_context_window_exceeded':
        throw new ReplyProblem({ kind: 'context', message: 'The model ran out of context window while answering.' });
      case 'refusal': {
        const details = (msg as { stop_details?: { category?: string | null } | null }).stop_details;
        throw new ReplyProblem({ kind: 'refused', message: details?.category ? `safety category: ${details.category}` : undefined });
      }
    }
    return {
      text,
      usage: { inputTokens: msg.usage?.input_tokens, outputTokens: msg.usage?.output_tokens },
    };
  }

  protected async ping(key: string, signal: AbortSignal): Promise<string> {
    const page = await this.client(key, 15_000).models.list({ limit: 100 }, { signal });
    const ids = page.data.map((m) => m.id);
    const has = ids.includes(this.defaultModel);
    return `Connected. The key works${has ? ` and ${this.defaultModel} is available` : ''}.`;
  }

  protected classify(err: unknown): Failure {
    if (err instanceof Anthropic.APIUserAbortError) return { kind: 'aborted' };
    if (err instanceof Anthropic.APIConnectionTimeoutError) return { kind: 'timeout' };
    if (err instanceof Anthropic.APIConnectionError) return { kind: 'network', message: err.message };
    if (err instanceof Anthropic.APIError) {
      // Body shape: {"type":"error","error":{"type":"rate_limit_error","message":"..."}}
      const body = err.error as { error?: { type?: string; message?: string } } | undefined;
      const type = body?.error?.type;
      const message = body?.error?.message ?? err.message;
      // Errors sent inside the stream after a 200 have no status; map them by type.
      const status =
        err.status ??
        (
          {
            overloaded_error: 529,
            api_error: 500,
            rate_limit_error: 429,
            authentication_error: 401,
            permission_error: 403,
            not_found_error: 404,
            invalid_request_error: 400,
            request_too_large: 413,
          } as Record<string, number>
        )[type ?? ''] ??
        500;
      const f = classifyStatus(status, message, type);
      return { ...f, retryAfterMs: retryAfterFrom(err.headers) };
    }
    return { kind: 'malformed', message: (err as Error)?.message ?? String(err) };
  }
}
