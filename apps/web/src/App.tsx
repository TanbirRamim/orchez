import { useCallback, useEffect, useRef, useState } from 'react';
import type { Run } from '@orchez/core/types';
import { api, type ProviderInfo } from './api.ts';
import { BrandMark, runDotTone } from './ui.tsx';
import { NewJob } from './NewJob.tsx';
import { RunView } from './RunView.tsx';
import { useToast } from './hooks.ts';

function readRoute(): string | null {
  const m = /^#\/run\/([\w-]+)/.exec(window.location.hash);
  return m ? m[1] : null;
}

export function App() {
  const [runs, setRuns] = useState<Run[] | null>(null);
  const [providers, setProviders] = useState<ProviderInfo[]>([]);
  const [allowShell, setAllowShell] = useState(false);
  const [offline, setOffline] = useState(false);
  const [runId, setRunId] = useState<string | null>(readRoute());
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const sidebarRef = useRef<HTMLElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const toast = useToast();

  const loadRuns = useCallback(async () => {
    try {
      setRuns(await api.runs());
      setOffline(false);
    } catch {
      setOffline(true);
    }
  }, []);

  const loadProviders = useCallback(() => api.providers().then(setProviders, () => undefined), []);

  useEffect(() => {
    loadRuns();
    loadProviders();
    api.health().then((h) => setAllowShell(!!h.allowShell), () => undefined);
    const onHash = () => setRunId(readRoute());
    window.addEventListener('hashchange', onHash);
    const poll = window.setInterval(loadRuns, 4000);
    return () => {
      window.removeEventListener('hashchange', onHash);
      window.clearInterval(poll);
    };
  }, [loadRuns, loadProviders]);

  // On narrow screens the sidebar is an overlay: move focus into it when it opens,
  // and give focus back to the menu button when it's dismissed.
  const closeSidebar = useCallback(() => {
    setSidebarOpen(false);
    returnFocus.current?.focus();
    returnFocus.current = null;
  }, []);
  const toggleSidebar = useCallback(() => {
    if (sidebarOpen) return closeSidebar();
    returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setSidebarOpen(true);
  }, [sidebarOpen, closeSidebar]);

  useEffect(() => {
    if (!sidebarOpen) return;
    sidebarRef.current?.querySelector<HTMLElement>('button')?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeSidebar();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [sidebarOpen, closeSidebar]);

  const open = (id: string | null) => {
    window.location.hash = id ? `#/run/${id}` : '#/new';
    setRunId(id);
    setSidebarOpen(false);
    returnFocus.current = null;
  };

  if (offline && !runs) {
    return (
      <div className="offline">
        <h2>Orchez is not running</h2>
        <p>This page is a window onto the Orchez daemon on your computer, and it isn't answering. Start it, then reload:</p>
        <p>
          <code>npx orchez serve</code>
        </p>
        <p>
          In a clone of the repo: <code>pnpm start</code>
        </p>
      </div>
    );
  }

  return (
    <div className="app">
      {sidebarOpen && <div className="scrim sidebar-scrim" onClick={closeSidebar} aria-hidden />}
      <aside id="sidebar" ref={sidebarRef} className={`sidebar${sidebarOpen ? ' open' : ''}`}>
        <div className="brand">
          <BrandMark />
          Orchez
        </div>
        <div className="side-section">
          <button className="btn block" onClick={() => open(null)}>
            <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden>
              <path d="M6 1v10M1 6h10" stroke="currentColor" strokeWidth="1.5" />
            </svg>
            New job
          </button>
        </div>
        <div className="side-label">Runs</div>
        <nav className="run-list">
          {runs?.length === 0 && <div className="side-label">Nothing yet.</div>}
          {runs?.map((r) => (
            <button key={r.id} className={`run-item${r.id === runId ? ' active' : ''}`} onClick={() => open(r.id)} title={r.task}>
              <span className={`dot ${runDotTone(r.status)}${r.status === 'running' ? ' live' : ''}`} />
              <span className="run-item-title">{r.title}</span>
            </button>
          ))}
        </nav>
        <div className="side-foot">
          <span className={`dot ${offline ? 'red' : 'green'}`} />
          {offline ? 'Daemon not reachable' : 'Daemon running on this computer'}
        </div>
      </aside>
      <main className="main">
        {runId ? (
          <RunView
            key={runId}
            runId={runId}
            providers={providers}
            offline={offline}
            menuOpen={sidebarOpen}
            onToggleMenu={toggleSidebar}
            toast={toast.show}
            onChanged={loadRuns}
            onDeleted={() => {
              loadRuns();
              open(null);
            }}
          />
        ) : (
          <NewJob
            providers={providers}
            allowShell={allowShell}
            menuOpen={sidebarOpen}
            onToggleMenu={toggleSidebar}
            onProvidersChanged={loadProviders}
            onCreated={(r) => {
              loadRuns();
              open(r.id);
            }}
          />
        )}
      </main>
      {toast.msg && <div className="toast" role="status">{toast.msg}</div>}
    </div>
  );
}
