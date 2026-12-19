import type { Provider, ProviderAvailability, ProviderRequest, ProviderResult } from './types.ts';
import { ProviderError } from './types.ts';

/**
 * Ollama on this machine. Free, private, no account. Small models follow the <file>
 * and <report> protocol less reliably than large ones, so expect more review rounds.
 */
export class OllamaProvider implements Provider {
  id = 'ollama';
  label = 'Ollama (local models)';
  kind = 'chat' as const;
  experimental = true;
  billing = 'local' as const;
  defaultModel: string;

  constructor(
    private host = process.env.OLLAMA_HOST?.startsWith('http') ? process.env.OLLAMA_HOST : 'http://127.0.0.1:11434',
    private fetchImpl: typeof fetch = globalThis.fetch,
  ) {
    this.defaultModel = process.env.ORCHEZ_OLLAMA_MODEL || 'qwen2.5-coder:3b';
  }

  async available(): Promise<ProviderAvailability> {
    try {
      const r = await this.fetchImpl(`${this.host}/api/tags`, { signal: AbortSignal.timeout(2000) });
      if (!r.ok) return { ok: false, detail: `Ollama answered ${r.status}` };
      const body = (await r.json()) as { models?: { name: string }[] };
      const names = (body.models ?? []).map((m) => m.name);
      if (!names.length) return { ok: false, detail: `Ollama is running but has no models. Try \`ollama pull ${this.defaultModel}\`.` };
      return { ok: true, detail: `${names.length} local model${names.length === 1 ? '' : 's'}: ${names.slice(0, 3).join(', ')}` };
    } catch {
      return { ok: false, detail: 'Ollama is not running on this machine.' };
    }
  }

  async run(req: ProviderRequest): Promise<ProviderResult> {
    const model = req.model || this.defaultModel;
    req.onActivity?.({ kind: 'status', summary: `Thinking with ${model}` });
    let r: Response;
    try {
      r = await this.fetchImpl(`${this.host}/api/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model,
          stream: false,
          options: { num_ctx: 16384 },
          messages: [
            { role: 'system', content: req.system },
            { role: 'user', content: req.prompt },
          ],
        }),
        signal: req.signal,
      });
    } catch (err) {
      if (req.signal?.aborted) throw new ProviderError('Stopped', this.id);
      throw new ProviderError(`Could not reach Ollama: ${(err as Error).message}`, this.id, true);
    }
    if (!r.ok) throw new ProviderError(`Ollama returned ${r.status}: ${(await r.text()).slice(0, 300)}`, this.id, r.status >= 500);
    const body = (await r.json()) as { message?: { content?: string }; prompt_eval_count?: number; eval_count?: number };
    return {
      text: body.message?.content ?? '',
      usage: { inputTokens: body.prompt_eval_count, outputTokens: body.eval_count, costUsd: 0 },
    };
  }
}
