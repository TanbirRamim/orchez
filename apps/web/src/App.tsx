import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, CircleCheck, CircleX, Copy, Keyboard, Monitor, Moon, Plus, RefreshCw, Search, Sun } from 'lucide-react';
import type { Run } from '@orchez/core/types';
import { api, type ProviderInfo } from './api.ts';
import { BrandMark, Kbd, Menu, MOD, relTime, fullTime, RunStatusIcon, runStatusOf, Skeleton, Tip, useMedia } from './ui.tsx';
import { NewJob } from './NewJob.tsx';
import { RunView } from './RunView.tsx';
import { useToast, type ToastItem } from './hooks.ts';
import { CommandsProvider, useCommands } from './commands.tsx';
import { CommandPalette, ShortcutSheet } from './CommandPalette.tsx';
import { useTheme, type ThemePref } from './theme.ts';

function readRoute(): string | null {
  const m = /^#\/run\/([\w-]+)/.exec(window.location.hash);
  return m ? m[1] : null;
}

const LIVE = new Set(['planning', 'draft', 'running', 'paused']);

export function App() {
  return (
    <CommandsProvider>
      <Shell />
    </CommandsProvider>
  );
}

function Shell() {
  const [runs, setRuns] = useState<Run[] | null>(null);
  const [providers, setProviders] = useState<ProviderInfo[]>([]);
  const [allowShell, setAllowShell] = useState(false);
  const [offline, setOffline] = useState(false);
  const [runId, setRunId] = useState<string | null>(readRoute());
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [palette, setPalette] = useState(false);
  const [sheet, setSheet] = useState(false);
  const sidebarRef = useRef<HTMLElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const toast = useToast();
  const theme = useTheme();
  const narrow = useMedia('(max-width: 900px)');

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

  // Once Orchez answers again after an offline start, fetch the AI list it couldn't give before.
  useEffect(() => {
    if (!offline && providers.length === 0) loadProviders();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [offline]);

  useEffect(() => {
    if (!sidebarOpen) return;
    sidebarRef.current?.querySelector<HTMLElement>('a, button')?.focus();
    const onKey = (e: KeyboardEvent) => {
      // a dialog opened from the sidebar takes its own Escape
      if (e.defaultPrevented || document.querySelector('dialog[open]')) return;
      if (e.key === 'Escape') closeSidebar();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [sidebarOpen, closeSidebar]);
  useEffect(() => {
    if (!narrow) setSidebarOpen(false);
  }, [narrow]);

  const open = useCallback((id: string | null) => {
    window.location.hash = id ? `#/run/${id}` : '#/new';
    setRunId(id);
    setSidebarOpen(false);
    returnFocus.current = null;
  }, []);

  const current = runs?.find((r) => r.id === runId);
  useEffect(() => {
    document.title = current ? `${current.title} · Orchez` : runId ? 'Orchez' : 'New job · Orchez';
  }, [current, runId]);

  // Commands that work on every screen.
  const step = useCallback(
    (dir: 1 | -1) => {
      if (!runs?.length) return;
      const i = runs.findIndex((r) => r.id === runId);
      const next = runs[i < 0 ? (dir > 0 ? 0 : runs.length - 1) : Math.min(runs.length - 1, Math.max(0, i + dir))];
      if (next) open(next.id);
    },
    [runs, runId, open],
  );
  const { show } = toast;
  const setTheme = theme.set;
  const pickTheme = useCallback(
    (p: ThemePref) => {
      setTheme(p);
      show(p === 'system' ? 'Theme follows your system' : `${p === 'dark' ? 'Dark' : 'Light'} theme`);
    },
    [setTheme, show],
  );
  useCommands(
    'app',
    () => [
      { id: 'palette', label: 'Open the command menu', group: 'Help', hotkey: 'mod+k', run: () => setPalette((o) => !o), palette: false },
      { id: 'shortcuts', label: 'Keyboard shortcuts', group: 'Help', hotkey: '?', icon: <Keyboard size={16} />, run: () => setSheet(true) },
      { id: 'new', label: 'New job', group: 'Navigation', hotkey: 'c', icon: <Plus size={16} />, keywords: 'create start describe', run: () => open(null) },
      { id: 'next-run', label: 'Next run', group: 'Navigation', hotkey: 'j', icon: <ArrowDown size={16} />, run: () => step(1), disabled: !runs?.length },
      { id: 'prev-run', label: 'Previous run', group: 'Navigation', hotkey: 'k', icon: <ArrowUp size={16} />, run: () => step(-1), disabled: !runs?.length },
      { id: 'theme-system', label: 'Theme: match the system', group: 'View', icon: <Monitor size={16} />, keywords: 'appearance auto', run: () => pickTheme('system') },
      { id: 'theme-light', label: 'Theme: light', group: 'View', icon: <Sun size={16} />, keywords: 'appearance', run: () => pickTheme('light') },
      { id: 'theme-dark', label: 'Theme: dark', group: 'View', icon: <Moon size={16} />, keywords: 'appearance', run: () => pickTheme('dark') },
      ...(runs ?? []).map((r) => ({
        id: `run-${r.id}`,
        label: r.title,
        group: 'Runs' as const,
        icon: <RunStatusIcon run={r} />,
        hint: `${runStatusOf(r).label} · ${relTime(r.updatedAt)}`,
        keywords: `${r.task} ${r.id}`,
        run: () => open(r.id),
      })),
    ],
    [runs, step, open, pickTheme],
  );

  if (offline && !runs) return <Offline onRetry={loadRuns} toast={toast.show} toasts={toast.items} onDismiss={toast.dismiss} />;

  const active = runs?.filter((r) => LIVE.has(r.status)) ?? [];
  const finished = runs?.filter((r) => !LIVE.has(r.status)) ?? [];
  const nth = numberDuplicates(runs ?? []);

  return (
    <div className="app">
      {sidebarOpen && <div className="scrim sidebar-scrim" onClick={closeSidebar} aria-hidden />}
      <nav id="sidebar" ref={sidebarRef} className={`sidebar${sidebarOpen ? ' open' : ''}`} aria-label="Orchez">
        <div className="side-head">
          <div className="brand">
            <BrandMark size={20} />
            <span>Orchez</span>
          </div>
        </div>
        <button type="button" className="side-search" onClick={() => setPalette(true)}>
          <Search size={14} strokeWidth={1.75} aria-hidden />
          <span>Search and commands</span>
          <Kbd keys={[MOD, 'K']} />
        </button>
        <a
          href="#/new"
          className={`side-link${!runId ? ' active' : ''}`}
          aria-current={!runId ? 'page' : undefined}
          onClick={(e) => {
            e.preventDefault();
            open(null);
          }}
        >
          <Plus size={15} strokeWidth={1.75} aria-hidden />
          <span>New job</span>
          <Kbd keys={['C']} />
        </a>
        <div className="run-list">
          {runs === null && (
            <div className="side-skel" aria-hidden>
              {[70, 55, 82, 64].map((w, i) => (
                <div key={i} className="side-skel-row">
                  <Skeleton w={14} h={14} r={7} />
                  <Skeleton w={`${w}%`} h={10} />
                </div>
              ))}
            </div>
          )}
          {runs?.length === 0 && <p className="side-empty">Your runs show up here.</p>}
          <RunGroup title="In progress" runs={active} current={runId} onOpen={open} nth={nth} />
          <RunGroup title="Finished" runs={finished} current={runId} onOpen={open} nth={nth} finished />
        </div>
        <div className="side-foot">
          <span className={`conn${offline ? ' off' : ''}`} title={offline ? 'Orchez is not answering. Retrying every few seconds.' : 'Connected to Orchez on this computer'}>
            <span className={`dot ${offline ? 'red' : 'green'}`} aria-hidden />
            {offline ? 'Reconnecting…' : 'Running on this computer'}
          </span>
          <span className="spacer" />
          <Menu
            label="Theme"
            tip="Theme"
            align="start"
            trigger={theme.pref === 'dark' ? <Moon size={15} strokeWidth={1.75} aria-hidden /> : theme.pref === 'light' ? <Sun size={15} strokeWidth={1.75} aria-hidden /> : <Monitor size={15} strokeWidth={1.75} aria-hidden />}
            items={[
              { label: 'System', icon: <Monitor size={15} />, checked: theme.pref === 'system', onSelect: () => theme.set('system') },
              { label: 'Light', icon: <Sun size={15} />, checked: theme.pref === 'light', onSelect: () => theme.set('light') },
              { label: 'Dark', icon: <Moon size={15} />, checked: theme.pref === 'dark', onSelect: () => theme.set('dark') },
            ]}
          />
          <Tip label="Keyboard shortcuts" keys={['?']} side="top">
            <button type="button" className="icon-btn" aria-label="Keyboard shortcuts" onClick={() => setSheet(true)}>
              <Keyboard size={15} strokeWidth={1.75} aria-hidden />
            </button>
          </Tip>
        </div>
      </nav>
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
      <Toasts items={toast.items} onDismiss={toast.dismiss} />
      {palette && <CommandPalette onClose={() => setPalette(false)} />}
      {sheet && <ShortcutSheet onClose={() => setSheet(false)} />}
    </div>
  );
}

/** Runs that share a title get "2", "3"… in the order they were made, so the list tells them apart. */
function numberDuplicates(runs: Run[]) {
  const byTitle = new Map<string, Run[]>();
  for (const r of runs) byTitle.set(r.title, [...(byTitle.get(r.title) ?? []), r]);
  const nth = new Map<string, number>();
  for (const same of byTitle.values()) {
    if (same.length < 2) continue;
    [...same].sort((a, b) => a.createdAt - b.createdAt).forEach((r, i) => i > 0 && nth.set(r.id, i + 1));
  }
  return nth;
}

function RunGroup({ title, runs, current, onOpen, nth, finished }: { title: string; runs: Run[]; current: string | null; onOpen: (id: string) => void; nth: Map<string, number>; finished?: boolean }) {
  if (!runs.length) return null;
  const titleId = `group-${title.replace(/\s/g, '-').toLowerCase()}`;
  return (
    <section className={`run-group${finished ? ' finished' : ''}`} aria-labelledby={titleId}>
      <h2 className="side-label" id={titleId}>
        {title}
        <span className="side-count">{runs.length}</span>
      </h2>
      <ul>
        {runs.map((r) => (
          <li key={r.id}>
            <a
              href={`#/run/${r.id}`}
              className={`run-item${r.id === current ? ' active' : ''}`}
              aria-current={r.id === current ? 'page' : undefined}
              title={`${r.task}\n${runStatusOf(r).label} · ${fullTime(r.createdAt)} · ${r.id}`}
              onClick={(e) => {
                e.preventDefault();
                onOpen(r.id);
              }}
            >
              <RunStatusIcon run={r} />
              <span className="visually-hidden">{runStatusOf(r).label}: </span>
              <span className="run-item-title">{r.title}</span>
              {nth.has(r.id) && <span className="run-item-n">· {nth.get(r.id)}</span>}
              <span className="run-item-time">{relTime(r.updatedAt)}</span>
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function Toasts({ items, onDismiss }: { items: ToastItem[]; onDismiss: (id: number) => void }) {
  return (
    <div className="toasts" role="region" aria-label="Notifications" aria-live="polite">
      {items.map((t) => (
        <div key={t.id} className={`toast ${t.tone}`}>
          {t.tone === 'error' ? <CircleX size={16} aria-hidden className="toast-icon" /> : t.tone === 'success' ? <CircleCheck size={16} aria-hidden className="toast-icon" /> : null}
          <span className="toast-msg">{t.msg}</span>
          <button type="button" className="toast-x" aria-label="Dismiss notification" onClick={() => onDismiss(t.id)}>
            <span aria-hidden>×</span>
          </button>
        </div>
      ))}
    </div>
  );
}

/** The daemon isn't answering and nothing has loaded yet: say what to run, and keep trying. */
function Offline({ onRetry, toast, toasts, onDismiss }: { onRetry: () => Promise<void>; toast: (m: string) => void; toasts: ToastItem[]; onDismiss: (id: number) => void }) {
  const [checking, setChecking] = useState(false);
  // No timer of its own: the app already asks for the run list every few seconds, and
  // that request is what brings this screen back to the app.
  const cmds = [
    { label: 'Installed from npm', cmd: 'npx orchez serve' },
    { label: 'In a clone of the repo', cmd: 'pnpm start' },
  ];
  return (
    <main className="offline">
      <div className="offline-card">
        <BrandMark size={32} />
        <h1>Orchez isn't running</h1>
        <p>This page is a window onto Orchez on your computer, and it isn't answering. Start it in a terminal and this page reconnects by itself.</p>
        <ul className="offline-cmds">
          {cmds.map((c) => (
            <li key={c.cmd}>
              <span className="offline-label">{c.label}</span>
              <span className="cmd">
                <code>{c.cmd}</code>
                <button
                  type="button"
                  className="icon-btn sm"
                  aria-label={`Copy ${c.cmd}`}
                  onClick={() =>
                    navigator.clipboard.writeText(c.cmd).then(
                      () => toast('Copied'),
                      () => toast('Could not copy'),
                    )
                  }
                >
                  <Copy size={14} aria-hidden />
                </button>
              </span>
            </li>
          ))}
        </ul>
        <div className="offline-foot">
          <span className="retrying">
            <span className="dot amber live" aria-hidden /> Trying again every few seconds
          </span>
          <button
            type="button"
            className="btn sm"
            disabled={checking}
            onClick={async () => {
              setChecking(true);
              await onRetry();
              setChecking(false);
            }}
          >
            <RefreshCw size={14} aria-hidden /> Check now
          </button>
        </div>
      </div>
      <Toasts items={toasts} onDismiss={onDismiss} />
    </main>
  );
}
