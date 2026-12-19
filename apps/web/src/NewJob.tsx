import { useEffect, useRef, useState } from 'react';
import { DEFAULT_SETTINGS, type Run, type RunSettings } from '@orchez/core/types';
import { isDemo, preferredProvider } from '@orchez/core/choose';
import { api, type ProviderInfo } from './api.ts';
import { BrandMark, MenuButton, Spinner } from './ui.tsx';

const EXAMPLES = [
  'Make a tic-tac-toe game in a single HTML file',
  'Write a one-page study guide on photosynthesis with a short quiz',
  'Plan a 3-day trip to Lisbon on a student budget',
  'Build a small personal website with an about page and a contact form',
];

const BILLING: Record<ProviderInfo['billing'], string> = {
  'subscription-cli': 'Your subscription',
  'api-key': 'API key',
  local: 'On this computer',
  none: 'No AI',
};

type TestState = { status: 'testing' } | { status: 'done'; ok: boolean; detail: string };

const STATE: Record<NonNullable<ProviderInfo['availability']['state']>, { label: string; tone: string }> = {
  ready: { label: 'Signed in', tone: 'green' },
  'signed-out': { label: 'Not signed in', tone: 'red' },
  'not-installed': { label: 'Not installed', tone: '' },
  unknown: { label: 'Status unknown', tone: '' },
};

/** Setup text marks commands with backticks; show them as code. */
function withCode(text: string) {
  return text.split(/(`[^`]+`)/).map((part, i) => (part.startsWith('`') && part.endsWith('`') ? <code key={i}>{part.slice(1, -1)}</code> : part));
}

/**
 * One row in "AI on this computer". API-key providers get a free connection test; a
 * subscription CLI that isn't ready shows its state, the steps to set it up, and a
 * "Check again" that reloads the list (so it moves into the picker once it's ready).
 */
function ProviderRow({ p, onRecheck }: { p: ProviderInfo; onRecheck: () => Promise<void> }) {
  const [test, setTest] = useState<TestState | null>(null);
  const [checking, setChecking] = useState(false);
  const run = async () => {
    setTest({ status: 'testing' });
    try {
      const r = await api.testProvider(p.id);
      setTest({ status: 'done', ok: r.ok, detail: r.detail });
    } catch (e) {
      setTest({ status: 'done', ok: false, detail: (e as Error).message });
    }
  };
  const recheck = async () => {
    setChecking(true);
    try {
      await onRecheck();
    } finally {
      setChecking(false);
    }
  };
  const av = p.availability;
  const result = test?.status === 'done' ? test : null;
  const ok = result ? result.ok : av.ok;
  const state = p.billing === 'subscription-cli' && av.state ? STATE[av.state] : null;
  return (
    <div className="provider-row">
      <span className={`dot ${ok ? 'green' : result || av.state === 'signed-out' ? 'red' : ''}`} />
      <div className="provider-head">
        <span className="label">{p.label}</span>
        <span className="pill">{BILLING[p.billing]}</span>
        {state && <span className={`pill ${state.tone}`}>{state.label}</span>}
        {p.experimental && (
          <span className="pill amber" title="Built from the vendor's docs and tested against a stand-in, not yet run for real">
            Experimental
          </span>
        )}
      </div>
      {p.testable ? (
        <button className="btn test-btn" onClick={run} disabled={test?.status === 'testing'} title="Makes a free request to check the key and address">
          {test?.status === 'testing' ? (
            <>
              <Spinner /> Testing
            </>
          ) : result ? (
            'Test again'
          ) : (
            'Test connection'
          )}
        </button>
      ) : !av.ok ? (
        <button className="btn test-btn" onClick={recheck} disabled={checking} title="Look for it again after installing or signing in">
          {checking ? (
            <>
              <Spinner /> Checking
            </>
          ) : (
            'Check again'
          )}
        </button>
      ) : (
        <span />
      )}
      <span className={`detail${result && !result.ok ? ' bad' : ''}`} aria-live="polite">
        {withCode(result ? result.detail : av.detail)}
      </span>
      {!av.ok && av.setup && (
        <details className="setup">
          <summary>How to set it up</summary>
          <ol>
            {av.setup.steps.map((s) => (
              <li key={s}>{withCode(s)}</li>
            ))}
          </ol>
          {av.setup.docsUrl && (
            <a href={av.setup.docsUrl} target="_blank" rel="noreferrer">
              Official setup guide
            </a>
          )}
        </details>
      )}
    </div>
  );
}

/** Whole numbers in the ranges the daemon accepts, said the way a person would want to hear it. */
function limitProblem(l: { maxTurns: string; parallel: string; maxFixCycles: string }): string | null {
  const whole = (v: string, min: number, max: number) => /^\d+$/.test(v.trim()) && Number(v) >= min && Number(v) <= max;
  if (!whole(l.maxTurns, 1, 1000)) return 'The turn budget is a whole number from 1 to 1000.';
  if (!whole(l.parallel, 1, 8)) return 'Agents working at once is a whole number from 1 to 8.';
  if (!whole(l.maxFixCycles, 0, 10)) return 'Fix rounds per task is a whole number from 0 to 10.';
  return null;
}

export function NewJob({
  providers,
  allowShell,
  menuOpen,
  onToggleMenu,
  onCreated,
  onProvidersChanged,
}: {
  providers: ProviderInfo[];
  /** The daemon was started with --allow-shell, so a run may ask for shell access. */
  allowShell: boolean;
  menuOpen: boolean;
  onToggleMenu: () => void;
  onCreated: (r: Run) => void;
  /** Reload the provider list, e.g. after the person installed a CLI or signed in. */
  onProvidersChanged: () => Promise<void>;
}) {
  const [task, setTask] = useState('');
  const [shell, setShell] = useState(false);
  const box = useRef<HTMLTextAreaElement>(null);
  const [providerId, setProviderId] = useState('');
  const [model, setModel] = useState('');
  const [size, setSize] = useState('');
  const [limits, setLimits] = useState({ maxTurns: String(DEFAULT_SETTINGS.maxTurns), parallel: String(DEFAULT_SETTINGS.parallel), maxFixCycles: String(DEFAULT_SETTINGS.maxFixCycles) });
  const [verify, setVerify] = useState(DEFAULT_SETTINGS.verify);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const loading = providers.length === 0;
  // Real AIs that are ready come first; the demo is last and never picked for you.
  const ready = providers.filter((p) => p.availability.ok && !isDemo(p)).sort((a, b) => Number(!!a.experimental) - Number(!!b.experimental));
  const demo = providers.find((p) => isDemo(p));
  const chosen = providers.find((p) => p.id === providerId && p.availability.ok);
  // The model box shows for every real AI; an API endpoint with no default needs one typed in.
  const showModel = !!chosen && !isDemo(chosen);
  const needsModel = !!chosen && chosen.billing === 'api-key' && !chosen.defaultModel && !model.trim();
  const more = providers.filter((p) => !p.availability.ok || isDemo(p));
  const limitError = limitProblem(limits);

  useEffect(() => {
    if (providerId) return;
    const best = preferredProvider(providers);
    if (best) setProviderId(best.id);
  }, [providers, providerId]);

  const submit = async () => {
    if (!task.trim() || !chosen || needsModel || limitError) return;
    setBusy(true);
    setError(null);
    const settings: Partial<RunSettings> = {
      maxTurns: Number(limits.maxTurns),
      parallel: Number(limits.parallel),
      maxFixCycles: Number(limits.maxFixCycles),
      ...(verify ? {} : { verify: false }),
      ...(shell ? { allowShell: true } : {}),
    };
    try {
      onCreated(
        await api.createRun({
          task: task.trim(),
          providerId,
          model: showModel && model.trim() ? model.trim() : undefined,
          teamSize: size ? Number(size) : undefined,
          settings,
        }),
      );
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };

  return (
    <>
      <header className="topbar mobile-topbar">
        <MenuButton open={menuOpen} onClick={onToggleMenu} />
        <div className="brand-inline">
          <BrandMark size={18} />
          <span>Orchez</span>
        </div>
      </header>
      <div className="pane">
        <div className="compose-job">
          <h2>Describe the job</h2>
          <p className="lead">Orchez proposes a small team of AI agents with a job card each. You can change anything before it starts, and while it runs.</p>
          <div className="card job-box">
            <textarea
              ref={box}
              autoFocus
              placeholder="What should the team work on?"
              value={task}
              onChange={(e) => setTask(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) submit();
              }}
              aria-label="Job description"
            />
            <div className="job-box-foot">
              <div className="foot-group grow">
                <select
                  className="select"
                  value={chosen ? providerId : ''}
                  disabled={loading}
                  onChange={(e) => {
                    setProviderId(e.target.value);
                    setModel('');
                  }}
                  aria-label="AI to use"
                >
                  {loading ? (
                    <option value="">Checking which AI is set up…</option>
                  ) : (
                    !chosen && <option value="">{ready.length ? 'Pick an AI' : 'No AI set up yet (see below)'}</option>
                  )}
                  {ready.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.label}
                      {p.experimental ? ' (experimental)' : ''}
                    </option>
                  ))}
                  {demo && (
                    <optgroup label="Without AI">
                      <option value={demo.id}>{demo.label}</option>
                    </optgroup>
                  )}
                </select>
                {showModel && (
                  <input
                    className="input model-input"
                    value={model}
                    onChange={(e) => setModel(e.target.value)}
                    placeholder={chosen.defaultModel ?? (chosen.billing === 'api-key' ? 'Model id (required)' : 'Model: default')}
                    aria-label="Model"
                    title={chosen.defaultModel ? `Leave empty to use ${chosen.defaultModel}` : 'The model id this provider should use'}
                    spellCheck={false}
                    autoComplete="off"
                  />
                )}
              </div>
              <div className="foot-group end">
                <select className="select" value={size} onChange={(e) => setSize(e.target.value)} aria-label="Team size">
                  <option value="">Team size: let it decide</option>
                  {[1, 2, 3, 4, 5, 6].map((n) => (
                    <option key={n} value={n}>
                      {n === 1 ? 'One agent' : `About ${n} agents`}
                    </option>
                  ))}
                </select>
                <button
                  className="btn primary"
                  disabled={!task.trim() || !chosen || needsModel || !!limitError || busy}
                  onClick={submit}
                  title={needsModel ? 'Type a model id first' : (limitError ?? undefined)}
                >
                  {busy ? <Spinner /> : null}
                  Propose a team <kbd>⌘↵</kbd>
                </button>
              </div>
            </div>
          </div>
          <div className="job-limits">
            <label className="limit">
              <span>Turn budget</span>
              <input
                className="input"
                type="number"
                min={1}
                max={1000}
                value={limits.maxTurns}
                onChange={(e) => setLimits({ ...limits, maxTurns: e.target.value })}
                aria-describedby="turns-help"
              />
            </label>
            <span id="turns-help" className="limit-help">
              Each agent turn counts one. The run stops when the budget is used up, and you can give it more.
            </span>
          </div>
          <details className="more-options">
            <summary>More options</summary>
            <div className="more-options-body">
              <label className="limit">
                <span>Agents working at once</span>
                <input className="input" type="number" min={1} max={8} value={limits.parallel} onChange={(e) => setLimits({ ...limits, parallel: e.target.value })} />
              </label>
              <label className="limit">
                <span>Fix rounds per task</span>
                <input className="input" type="number" min={0} max={10} value={limits.maxFixCycles} onChange={(e) => setLimits({ ...limits, maxFixCycles: e.target.value })} />
              </label>
              <label className="shell-opt">
                <input type="checkbox" checked={verify} onChange={(e) => setVerify(e.target.checked)} />
                <span>Checks run the work in a sandbox and open the page. Turn off to have reviews only read the files.</span>
              </label>
              {allowShell && (
                <label className="shell-opt">
                  <input type="checkbox" checked={shell} onChange={(e) => setShell(e.target.checked)} />
                  <span>
                    Let agents run commands. <strong>They can run any command on your computer, with your permissions.</strong>
                  </span>
                </label>
              )}
            </div>
          </details>
          {limitError && <div className="notice limit-error">{limitError}</div>}
          {error && (
            <div className="notice" style={{ marginTop: 12, color: 'var(--red)' }}>
              {error}
            </div>
          )}
          <div className="examples">
            {EXAMPLES.map((ex) => (
              <button
                key={ex}
                onClick={() => {
                  setTask(ex);
                  // keep the keyboard in the box, so the ⌘↵ hint works right away
                  box.current?.focus();
                }}
              >
                {ex}
              </button>
            ))}
          </div>
          {providers.length > 0 && (
            <div className="provider-list">
              <div className="section-title">AI on this computer</div>
              {providers
                .filter((p) => !more.includes(p))
                .map((p) => (
                  <ProviderRow key={p.id} p={p} onRecheck={onProvidersChanged} />
                ))}
              {more.length > 0 && (
                <details className="more-ai" open={ready.length === 0}>
                  <summary>More AI options ({more.length})</summary>
                  {more.map((p) => (
                    <ProviderRow key={p.id} p={p} onRecheck={onProvidersChanged} />
                  ))}
                </details>
              )}
            </div>
          )}
        </div>
      </div>
    </>
  );
}
