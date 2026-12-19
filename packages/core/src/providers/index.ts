import type { Provider, ProviderAvailability } from './types.ts';
import { ClaudeCliProvider } from './claude-cli.ts';
import { CodexCliProvider } from './codex-cli.ts';
import { AgyCliProvider } from './agy-cli.ts';
import { OllamaProvider } from './http.ts';
import { apiKeyProviders } from './api/index.ts';
import { MockProvider, type MockOptions } from './mock.ts';

export * from './types.ts';
export { ClaudeCliProvider, bwrapWorks, claudeSandboxAvailable, describeToolUse } from './claude-cli.ts';
export { CodexCliProvider, explainCodexError, type CliProviderOptions } from './codex-cli.ts';
export { AgyCliProvider, explainAgyError } from './agy-cli.ts';
export { sweepTempDirs, TEMP_PREFIXES } from './cli-shared.ts';
export { OllamaProvider } from './http.ts';
export * from './api/index.ts';
export { MockProvider, PLANNER_MARKER, type MockOptions } from './mock.ts';

export interface ProviderInfo {
  id: string;
  label: string;
  kind: Provider['kind'];
  billing: Provider['billing'];
  defaultModel: string | null;
  experimental: boolean;
  /** Has a "Test connection" check (a free request that proves the key works). */
  testable: boolean;
  availability: ProviderAvailability;
}

export class ProviderRegistry {
  private map = new Map<string, Provider>();

  constructor(providers: Provider[] = []) {
    for (const p of providers) this.register(p);
  }

  register(p: Provider) {
    this.map.set(p.id, p);
    return this;
  }

  get(id: string): Provider {
    const p = this.map.get(id);
    if (!p) throw new Error(`Unknown provider "${id}". Known: ${[...this.map.keys()].join(', ')}`);
    return p;
  }

  has(id: string) {
    return this.map.has(id);
  }

  list(): Provider[] {
    return [...this.map.values()];
  }

  /** Run a provider's connection test; providers without one report their availability. */
  async test(id: string): Promise<ProviderAvailability> {
    const p = this.get(id);
    const check = p.testConnection ? p.testConnection() : p.available();
    return check.catch((e: Error) => ({ ok: false, detail: e.message }));
  }

  async describe(): Promise<ProviderInfo[]> {
    return Promise.all(
      this.list().map(async (p) => ({
        id: p.id,
        label: p.label,
        kind: p.kind,
        billing: p.billing,
        defaultModel: p.defaultModel,
        experimental: !!p.experimental,
        testable: typeof p.testConnection === 'function',
        availability: await p.available().catch((e: Error) => ({ ok: false, detail: e.message })),
      })),
    );
  }
}

export function defaultRegistry(opts: { mock?: MockOptions } = {}): ProviderRegistry {
  return new ProviderRegistry([
    new ClaudeCliProvider(),
    new CodexCliProvider(),
    new AgyCliProvider(),
    new OllamaProvider(),
    ...apiKeyProviders(),
    new MockProvider({ latencyMs: 600, ...opts.mock }),
  ]);
}
