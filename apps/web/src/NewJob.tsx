import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ChevronDown, ExternalLink, RefreshCw, Zap } from 'lucide-react';
import { DEFAULT_SETTINGS, type Run, type RunSettings } from '@orchez/core/types';
import { isDemo, preferredProvider } from '@orchez/core/choose';
import { api, type ProviderInfo } from './api.ts';
import { BrandMark, Kbd, MenuButton, MOD, Skeleton, Spinner } from './ui.tsx';
import { ProjectPicker, type ProjectState } from './ProjectPicker.tsx';

const EXAMPLES: { label: string; task: string }[] = [
  { label: 'Tic-tac-toe game', task: 'Make a tic-tac-toe game in a single HTML file' },
  { label: 'Study guide', task: 'Write a one-page study guide on photosynthesis with a short quiz' },
  { label: 'Lisbon trip', task: 'Plan a 3-day trip to Lisbon on a student budget' },
  { label: 'Personal website', task: 'Build a small personal website with an about page and a contact form' },
];

/** The daemon refuses longer job descriptions; say so before it does. */
const MAX_TASK = 20_000;
const DRAFT_KEY = 'orchez-new-job';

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
  const tone = ok ? 'green' : result || av.state === 'signed-out' ? 'red' : '';
  return (
    <div className="provider-row">
      <span className={`dot ${tone}`} aria-hidden />
      <div className="provider-head">
        <span className="label">{p.label}</span>
        {/* subscription CLIs already name the plan in their label */}
        {p.billing !== 'subscription-cli' && <span className="pill">{BILLING[p.billing]}</span>}
        {state && <span className={`pill ${state.tone}`}>{state.label}</span>}
        {p.experimental && (
          <span className="pill amber" title="Built from the vendor's docs and tested against a stand-in, not yet run for real">
            Experimental
          </span>
        )}
      </div>
      {p.testable ? (
        <button className="btn sm test-btn" onClick={run} disabled={test?.status === 'testing'} title="Makes a free request to check the key and address">
          {test?.status === 'testing' ? (
            <>
              <Spinner label="Testing" /> Testing
            </>
          ) : result ? (
            'Test again'
          ) : (
            'Test connection'
          )}
        </button>
      ) : !av.ok ? (
        <button className="btn sm test-btn" onClick={recheck} disabled={checking} title="Look for it again after installing or signing in">
          {checking ? <Spinner label="Checking" /> : <RefreshCw size={13} aria-hidden />}
          {checking ? 'Checking' : 'Check again'}
        </button>
      ) : (
        <span />
      )}
      <span className={`detail${result && !result.ok ? ' bad' : ''}`} aria-live="polite">
        {withCode(result ? result.detail : av.detail)}
      </span>
      {!av.ok && av.setup && (
        <details className="setup">
          <summary>
            <ChevronDown size={14} aria-hidden className="chev" />
            How to set it up
          </summary>
          <ol>
            {av.setup.steps.map((s) => (
              <li key={s}>{withCode(s)}</li>
            ))}
          </ol>
          {av.setup.docsUrl && (
            <a href={av.setup.docsUrl} target="_blank" rel="noreferrer" className="ext-link">
              Official setup guide <ExternalLink size={12} aria-hidden />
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
  // The description outlives the screen (J/K or a click on a run leaves it), for this tab's session.
  const [task, setTask] = useState(() => {
    try {
      return sessionStorage.getItem(DRAFT_KEY) ?? '';
    } catch {
      return '';
    }
  });
  useEffect(() => {
    try {
      if (task) sessionStorage.setItem(DRAFT_KEY, task);
      else sessionStorage.removeItem(DRAFT_KEY);
    } catch {
      // private mode: kept while the screen is open
    }
  }, [task]);
  const [shell, setShell] = useState(false);
  const box = useRef<HTMLTextAreaElement>(null);
  const [providerId, setProviderId] = useState('');
  const [model, setModel] = useState('');
  const [size, setSize] = useState('');
  const [limits, setLimits] = useState({ maxTurns: String(DEFAULT_SETTINGS.maxTurns), parallel: String(DEFAULT_SETTINGS.parallel), maxFixCycles: String(DEFAULT_SETTINGS.maxFixCycles) });
  const [verify, setVerify] = useState(DEFAULT_SETTINGS.verify);
  const [project, setProject] = useState<ProjectState>({ status: 'none' });
  // A project that is still being checked, or can't be used, holds the button back.
  const projectProblem = project.status === 'checking' ? 'Checking the project folder' : project.status === 'bad' ? project.error : null;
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
  const tooLong = task.length > MAX_TASK;

  useEffect(() => {
    if (providerId) return;
    const best = preferredProvider(providers);
    if (best) setProviderId(best.id);
  }, [providers, providerId]);

  // The box grows with the text, up to a point, then scrolls.
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(Math.max(el.scrollHeight, 132), 420)}px`;
  }, [task]);

  const blocked = !task.trim() || !chosen || needsModel || !!limitError || tooLong || !!projectProblem;
  const submit = async () => {
    if (blocked || busy) return;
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
      const run = await api.createRun({
        task: task.trim(),
        providerId,
        model: showModel && model.trim() ? model.trim() : undefined,
        teamSize: size ? Number(size) : undefined,
        settings,
        ...(project.status === 'ok' ? { project: project.info.root } : {}),
      });
      try {
        sessionStorage.removeItem(DRAFT_KEY);
      } catch {
        // nothing kept
      }
      onCreated(run);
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
      <div className="pane new-pane">
        {/* ⌘↵ proposes the team from any field of the job, not only the description */}
        <div
          className="compose-job"
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.defaultPrevented) {
              e.preventDefault();
              submit();
            }
          }}
        >
          <header className="compose-head">
            <h1>New job</h1>
            <p className="lead">Describe what you need. Orchez proposes a small team of AI agents, each with a job card you can change before it starts and while it runs.</p>
          </header>
          <div className={`job-box${tooLong ? ' invalid' : ''}`}>
            <textarea
              ref={box}
              autoFocus
              placeholder="What should the team work on?"
              value={task}
              onChange={(e) => setTask(e.target.value)}
              aria-label="Job description"
              aria-describedby={tooLong ? 'task-count' : undefined}
              aria-invalid={tooLong || undefined}
            />
            {task.length > MAX_TASK * 0.8 && (
              <div id="task-count" className={`task-count${tooLong ? ' bad' : ''}`}>
                {tooLong
                  ? `Job descriptions can be up to ${MAX_TASK.toLocaleString('en')} characters. This one is ${task.length.toLocaleString('en')}.`
                  : `${task.length.toLocaleString('en')} / ${MAX_TASK.toLocaleString('en')}`}
              </div>
            )}
            <div className="job-box-foot">
              <div className="foot-group grow">
                <select
                  className="select chip provider-pick"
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
                {/* The model field holds its place while the AI list loads, so nothing jumps. */}
                {loading && <input className="input chip model-input" disabled placeholder="Model" aria-label="Model" />}
                {showModel && (
                  <input
                    className="input chip model-input"
                    value={model}
                    onChange={(e) => setModel(e.target.value)}
                    placeholder={chosen.defaultModel ?? (chosen.billing === 'api-key' ? 'Model id (required)' : 'Model: default')}
                    aria-label="Model"
                    title={chosen.defaultModel ? `Leave empty to use ${chosen.defaultModel}` : 'The model id this provider should use'}
                    spellCheck={false}
                    autoComplete="off"
                  />
                )}
                <select className="select chip" value={size} onChange={(e) => setSize(e.target.value)} aria-label="Team size">
                  <option value="">Team size: auto</option>
                  {[1, 2, 3, 4, 5, 6].map((n) => (
                    <option key={n} value={n}>
                      {n === 1 ? 'One agent' : `About ${n} agents`}
                    </option>
                  ))}
                </select>
              </div>
              <div className="foot-group end">
                <button className="btn primary" disabled={blocked || busy} onClick={submit} title={needsModel ? 'Type a model id first' : (limitError ?? projectProblem ?? undefined)}>
                  {busy ? <Spinner label="Proposing a team" /> : null}
                  Propose a team
                  <Kbd keys={[MOD, '↵']} />
                </button>
              </div>
            </div>
          </div>
          <ProjectPicker onChange={setProject} />
          <div className="job-options">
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
                Turns for the whole team. The run pauses when they’re used up; you can add more.
              </span>
            </div>
            <details className="more-options">
              <summary>
                <ChevronDown size={14} aria-hidden className="chev" />
                More options
              </summary>
              <div className="more-options-body">
                <label className="limit">
                  <span>Agents working at once</span>
                  <input className="input" type="number" min={1} max={8} value={limits.parallel} onChange={(e) => setLimits({ ...limits, parallel: e.target.value })} />
                </label>
                <label className="limit">
                  <span>Fix rounds per task</span>
                  <input className="input" type="number" min={0} max={10} value={limits.maxFixCycles} onChange={(e) => setLimits({ ...limits, maxFixCycles: e.target.value })} />
                </label>
                <label className="check-opt">
                  <input type="checkbox" checked={verify} onChange={(e) => setVerify(e.target.checked)} />
                  <span>Agents run code and tests in a sandbox (their own folder, no network), and checks open the page. Turn off to have everyone work by reading the files.</span>
                </label>
                {allowShell && (
                  <label className="check-opt shell-opt">
                    <input type="checkbox" checked={shell} onChange={(e) => setShell(e.target.checked)} />
                    <span>
                      Let agents run commands. <strong>They can run any command on your computer, with your permissions.</strong>
                    </span>
                  </label>
                )}
              </div>
            </details>
          </div>
          {limitError && (
            <div className="notice red limit-error" role="alert">
              {limitError}
            </div>
          )}
          {error && (
            <div className="notice red" role="alert">
              {error}
            </div>
          )}
          <section className="examples" aria-labelledby="examples-title">
            <h2 className="examples-title" id="examples-title">
              Try an example
            </h2>
            <div className="example-row">
              {EXAMPLES.map((ex) => (
                <button
                  key={ex.label}
                  title={ex.task}
                  type="button"
                  className="example"
                  onClick={() => {
                    setTask(ex.task);
                    // keep the keyboard in the box, so ⌘↵ works right away
                    box.current?.focus();
                  }}
                >
                  {ex.label}
                </button>
              ))}
            </div>
          </section>
          <section className="provider-list" aria-labelledby="providers-title">
            <h2 className="section-title" id="providers-title">
              AI on this computer
            </h2>
            {loading ? (
              <div className="provider-box" aria-hidden>
                {[0, 1].map((i) => (
                  <div key={i} className="provider-row skel">
                    <Skeleton w={8} h={8} r={4} />
                    <Skeleton w={i ? 160 : 210} h={12} />
                  </div>
                ))}
              </div>
            ) : (
              <div className="provider-box">
                {providers
                  .filter((p) => !more.includes(p))
                  .map((p) => (
                    <ProviderRow key={p.id} p={p} onRecheck={onProvidersChanged} />
                  ))}
                {ready.length === 0 && (
                  <div className="provider-none">
                    <Zap size={14} aria-hidden /> No AI is set up yet. Pick one below and follow its steps; the demo works without any.
                  </div>
                )}
                {more.length > 0 && (
                  <details className="more-ai" open={ready.length === 0}>
                    <summary>
                      <ChevronDown size={14} aria-hidden className="chev" />
                      More AI options ({more.length})
                    </summary>
                    {more.map((p) => (
                      <ProviderRow key={p.id} p={p} onRecheck={onProvidersChanged} />
                    ))}
                  </details>
                )}
              </div>
            )}
          </section>
        </div>
      </div>
    </>
  );
}
