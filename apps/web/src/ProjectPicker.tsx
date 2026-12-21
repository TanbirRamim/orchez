import { useEffect, useRef, useState } from 'react';
import { FolderGit2, GitBranch, X } from 'lucide-react';
import { api, type ProjectInfo } from './api.ts';
import { Spinner } from './ui.tsx';

export type ProjectState =
  | { status: 'none' }
  | { status: 'checking'; path: string }
  | { status: 'ok'; path: string; info: ProjectInfo }
  | { status: 'bad'; path: string; error: string };

const KEY = 'orchez-new-project';

/** The home folder as ~, the way people type it. */
function tilde(p: string, home: string | null) {
  return home && (p === home || p.startsWith(`${home}/`)) ? `~${p.slice(home.length)}` : p;
}

/**
 * "Work in an existing project": a folder path, checked by the daemon as it is typed. A run
 * in a project starts from its last commit and hands the result back as a new branch, so the
 * person sees exactly that before they start.
 */
export function ProjectPicker({ onChange }: { onChange: (s: ProjectState) => void }) {
  const [open, setOpen] = useState(() => {
    try {
      return !!sessionStorage.getItem(KEY);
    } catch {
      return false;
    }
  });
  const [path, setPath] = useState(() => {
    try {
      return sessionStorage.getItem(KEY) ?? '';
    } catch {
      return '';
    }
  });
  const [state, setState] = useState<ProjectState>({ status: 'none' });
  const [recent, setRecent] = useState<{ root: string; name: string }[]>([]);
  const field = useRef<HTMLInputElement>(null);
  const home = recentHome(recent);

  useEffect(() => {
    if (!open) return;
    api.recentProjects().then(setRecent, () => undefined);
  }, [open]);

  useEffect(() => {
    try {
      if (open && path.trim()) sessionStorage.setItem(KEY, path);
      else sessionStorage.removeItem(KEY);
    } catch {
      // private mode
    }
  }, [open, path]);

  // Check the folder a moment after typing stops; an answer for an older path is dropped.
  useEffect(() => {
    const p = path.trim();
    if (!open || !p) {
      setState({ status: 'none' });
      return;
    }
    setState({ status: 'checking', path: p });
    let live = true;
    const t = window.setTimeout(() => {
      api.inspectProject(p).then(
        (info) => live && setState({ status: 'ok', path: p, info }),
        (e: Error) => live && setState({ status: 'bad', path: p, error: e.message }),
      );
    }, 350);
    return () => {
      live = false;
      window.clearTimeout(t);
    };
  }, [open, path]);

  useEffect(() => onChange(state), [state, onChange]);

  if (!open) {
    return (
      <button
        type="button"
        className="project-toggle"
        onClick={() => {
          setOpen(true);
          window.setTimeout(() => field.current?.focus(), 0);
        }}
      >
        <FolderGit2 size={14} aria-hidden />
        Work in an existing project
      </button>
    );
  }

  const info = state.status === 'ok' ? state.info : null;
  return (
    <section className={`project-pick${state.status === 'bad' ? ' invalid' : ''}`} aria-labelledby="project-label">
      <div className="project-row">
        <label id="project-label" htmlFor="project-path" className="project-label">
          <FolderGit2 size={14} aria-hidden />
          Project
        </label>
        <input
          id="project-path"
          ref={field}
          className="input project-input"
          value={path}
          onChange={(e) => setPath(e.target.value)}
          placeholder="~/code/my-app"
          spellCheck={false}
          autoComplete="off"
          aria-describedby="project-status"
          aria-invalid={state.status === 'bad' || undefined}
        />
        <button
          type="button"
          className="icon-btn sm"
          aria-label="Start from an empty folder instead"
          title="Start from an empty folder instead"
          onClick={() => {
            setOpen(false);
            setPath('');
          }}
        >
          <X size={14} aria-hidden />
        </button>
      </div>
      <div id="project-status" className="project-status" aria-live="polite">
        {state.status === 'none' ? (
          <p className="project-hint">
            A git repository with everything committed. The team works on a copy of your last commit, and its changes come back as a new branch for you to review and merge.
          </p>
        ) : state.status === 'checking' ? (
          <p className="project-hint checking">
            <Spinner label="Checking the folder" /> Checking the folder
          </p>
        ) : state.status === 'bad' ? (
          <p className="project-error">{state.error}</p>
        ) : (
          info && (
            <>
              <p className="project-found">
                <span className="project-name">{info.name}</span>
                <span className="project-meta">
                  <GitBranch size={12} aria-hidden />
                  {info.branch ?? 'detached'} at <code>{info.head.slice(0, 7)}</code>
                </span>
                <span className="project-meta">{info.files.toLocaleString('en')} files</span>
                <span className="project-meta">{info.testCommand ? <>tests: <code>{info.testCommand}</code></> : 'no test command found'}</span>
                {info.envs.length > 0 && <span className="project-meta">linked: {info.envs.map((e) => e.name).join(', ')}</span>}
              </p>
              <p className="project-hint">
                Your branch and files stay as they are. When the team is done, its changes are on a new branch, <code>orchez/…</code>, in this repository.
              </p>
              {info.warnings.length > 0 && (
                <ul className="project-warnings">
                  {info.warnings.map((w) => (
                    <li key={w}>{w}</li>
                  ))}
                </ul>
              )}
            </>
          )
        )}
      </div>
      {recent.length > 0 && state.status !== 'ok' && (
        <div className="project-recent">
          <span>Recent</span>
          {recent.map((r) => (
            <button key={r.root} type="button" className="example" title={r.root} onClick={() => setPath(tilde(r.root, home))}>
              {r.name}
            </button>
          ))}
        </div>
      )}
    </section>
  );
}

/** The home folder, if the recent projects say what it is (/Users/<name> or /home/<name>). */
function recentHome(recent: { root: string }[]): string | null {
  for (const r of recent) {
    const m = /^(\/Users\/[^/]+|\/home\/[^/]+)(\/|$)/.exec(r.root);
    if (m) return m[1];
  }
  return null;
}
