import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Engine, MockProvider, ProviderRegistry, Store, type MockOptions, type PageRenderer, type Provider, type SuiteRunner } from '../src/index.ts';

export function setup(opts: { mock?: MockOptions; extra?: Provider[]; renderer?: PageRenderer | null; suiteRunner?: SuiteRunner | null } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'pg-test-'));
  const store = new Store(join(home, 'state.db'));
  const mock = new MockProvider({ latencyMs: 0, ...opts.mock });
  const providers = new ProviderRegistry([mock, ...(opts.extra ?? [])]);
  // Test projects live in the temp folder, not the home folder.
  const engine = new Engine({ store, providers, home, pollMs: 20, renderer: opts.renderer ?? null, projectRoots: [tmpdir()], ...(opts.suiteRunner !== undefined ? { suiteRunner: opts.suiteRunner } : {}) });
  return {
    home,
    store,
    mock,
    providers,
    engine,
    cleanup: async () => {
      await engine.shutdown();
      store.close();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

export const types = (store: Store, runId: string) => store.eventsAfter(runId, 0, 10_000).map((e) => e.type);
