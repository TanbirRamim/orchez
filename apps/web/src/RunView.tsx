import { useEffect, useRef, useState } from 'react';
import type { Run, Task } from '@orchez/core/types';
import { BudgetMeter, ContinueButton } from './Budget.tsx';
import { api, ApiError, type ProviderInfo } from './api.ts';
import { useRun } from './hooks.ts';
import { MenuButton, RunStatusPill, Spinner } from './ui.tsx';
import { TeamView } from './TeamView.tsx';
import { BoardView } from './BoardView.tsx';
import { ActivityFeed } from './ActivityFeed.tsx';
import { ResultView } from './ResultView.tsx';

type Tab = 'team' | 'board' | 'result';

/** After any run action, ignore clicks for a moment so a double-click can't hit the button that replaced it. */
const COOLDOWN_MS = 700;

export function RunView(props: {
  runId: string;
  providers: ProviderInfo[];
  offline: boolean;
  menuOpen: boolean;
  onToggleMenu: () => void;
  toast: (m: string) => void;
  onChanged: () => void;
  onDeleted: () => void;
}) {
  const { snap, events, live, error, refresh } = useRun(props.runId);
  const [tab, setTab] = useState<Tab>('team');
  const [busy, setBusy] = useState(false);

  if (!snap) {
    if (error) {
      const missing = error instanceof ApiError && error.status === 404;
      return (
        <div className="empty dead-end">
          <div>
            <p>{missing ? "This run doesn't exist. It may have been deleted." : error.message}</p>
            <a className="btn" href="#/new">
              Start a new job
            </a>
          </div>
        </div>
      );
    }
    return (
      <div className="empty">
        <Spinner />
      </div>
    );
  }
  const { run, agents, tasks } = snap;

  const act = async (fn: (id: string) => Promise<unknown>) => {
    setBusy(true);
    try {
      await fn(run.id);
      await refresh();
      props.onChanged();
    } catch (e) {
      props.toast((e as Error).message);
    } finally {
      window.setTimeout(() => setBusy(false), COOLDOWN_MS);
    }
  };

  const openFolder = async () => {
    try {
      await api.openResult(run.id);
      props.toast('Opened the result folder');
    } catch (e) {
      props.toast((e as Error).message);
    }
  };

  const remove = async () => {
    setBusy(true);
    try {
      await api.deleteRun(run.id);
      props.toast('Run deleted');
      props.onDeleted();
    } catch (e) {
      props.toast((e as Error).message);
      setBusy(false);
    }
  };

  const doneCount = tasks.filter((t) => t.status === 'done').length;
  const provider = props.providers.find((p) => p.id === run.providerId);
  const warn =
    run.status === 'paused' || run.status === 'failed' || (run.status === 'stopped' && !!run.statusNote) || (run.status === 'done' && run.tested === false);
  const working = agents.filter((a) => a.status === 'working').length;
  const note =
    run.status === 'planning'
      ? (run.statusNote ?? 'Planning a team')
      : (run.statusNote ?? (run.status === 'running' ? `${working} of ${agents.length} agents working` : ''));
  const resultPath = `${run.workspace}/main`;

  return (
    <>
      <header className="topbar">
        <MenuButton open={props.menuOpen} onClick={props.onToggleMenu} />
        <h1 title={run.task}>{run.title}</h1>
        <RunStatusPill run={run} />
        {run.settings.allowShell && (
          <span className="pill red" title="Agents in this run can run any command on your computer, with your permissions.">
            Shell on
          </span>
        )}
        <span className="spacer" />
        {run.status !== 'planning' && <BudgetMeter run={run} tasks={tasks} disabled={props.offline} toast={props.toast} />}
        <Controls
          run={run}
          busy={busy || props.offline}
          act={act}
          hasOpenTasks={tasks.some((t) => t.status !== 'done')}
          canReplan={run.status === 'failed' && agents.length === 0}
          showResult={() => setTab('result')}
          tasks={tasks}
          refresh={refresh}
        />
        <MoreMenu
          run={run}
          disabled={props.offline}
          onOpen={openFolder}
          onCopy={() =>
            navigator.clipboard.writeText(resultPath).then(
              () => props.toast('Folder path copied'),
              () => props.toast('Could not copy the path'),
            )
          }
          onDelete={remove}
        />
      </header>
      {/* Always present, so the page doesn't jump when a run starts, pauses or finishes. */}
      <div className={`status-note${warn ? ' warn' : ''}`} role="status">
        {run.status === 'planning' && <Spinner />}
        <span>{note || ' '}</span>
      </div>
      <div className="workspace">
        <section className="pane">
          <div className="tabs" role="tablist">
            <button role="tab" aria-selected={tab === 'team'} className={tab === 'team' ? 'on' : ''} onClick={() => setTab('team')}>
              Team<span className="count">{agents.length}</span>
            </button>
            <button role="tab" aria-selected={tab === 'board'} className={tab === 'board' ? 'on' : ''} onClick={() => setTab('board')}>
              Board<span className="count">
                {doneCount}/{tasks.length}
              </span>
            </button>
            <button role="tab" aria-selected={tab === 'result'} className={tab === 'result' ? 'on' : ''} onClick={() => setTab('result')}>
              Result
            </button>
          </div>
          {tab === 'team' ? (
            <TeamView snap={snap} providerLabel={provider?.label ?? run.providerId} refresh={refresh} toast={props.toast} />
          ) : tab === 'board' ? (
            <BoardView snap={snap} refresh={refresh} toast={props.toast} />
          ) : (
            <ResultView run={run} agents={agents} lastSeq={snap.lastSeq} toast={props.toast} onOpen={openFolder} />
          )}
        </section>
        <ActivityFeed snap={snap} events={events} live={props.offline ? false : live} toast={props.toast} />
      </div>
    </>
  );
}

/**
 * The primary action always sits in the same slot (right of Stop, left of the menu) and keeps
 * one width, so the button that replaces "Start the team" is "Pause", never "Stop". Stop needs
 * a second click.
 */
function Controls({
  run,
  busy,
  act,
  hasOpenTasks,
  canReplan,
  showResult,
  tasks,
  refresh,
}: {
  run: Run;
  tasks: Task[];
  refresh: () => void;
  busy: boolean;
  act: (fn: (id: string) => Promise<unknown>) => void;
  hasOpenTasks: boolean;
  /** Planning failed before a team was written: the same job can be planned again. */
  canReplan: boolean;
  showResult: () => void;
}) {
  const primary = (() => {
    switch (run.status) {
      case 'draft':
        return { label: 'Start the team', run: api.start, tone: 'primary' };
      case 'running':
        return { label: 'Pause', run: api.pause, tone: '' };
      case 'paused':
        return { label: 'Resume', run: api.start, tone: 'primary' };
      case 'stopped':
        return { label: 'Continue', run: api.start, tone: 'primary' };
      case 'done':
        return hasOpenTasks ? { label: 'Continue with new tasks', run: api.start, tone: 'primary' } : null;
      case 'failed':
        return canReplan ? { label: 'Plan again', run: api.replan, tone: 'primary' } : null;
      default:
        return null;
    }
  })();
  const canStop = run.status === 'running' || run.status === 'paused';
  const spent = (run.status === 'stopped' || run.status === 'paused') && run.turnsUsed >= run.settings.maxTurns;
  return (
    <>
      {canStop && <StopButton disabled={busy} onStop={() => act(api.stop)} />}
      {spent ? (
        <ContinueButton run={run} tasks={tasks} disabled={busy} onStarted={refresh} />
      ) : primary ? (
        <button className={`btn slot ${primary.tone}`} disabled={busy} onClick={() => act(primary.run)} data-slot="primary">
          {primary.label}
        </button>
      ) : run.status === 'done' ? (
        <button className="btn slot" onClick={showResult} data-slot="primary">
          See the result
        </button>
      ) : null}
    </>
  );
}

function StopButton({ disabled, onStop }: { disabled: boolean; onStop: () => void }) {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const t = window.setTimeout(() => setArmed(false), 4000);
    return () => window.clearTimeout(t);
  }, [armed]);
  return (
    <button
      className={`btn ${armed ? 'danger-solid' : 'ghost danger'}`}
      disabled={disabled}
      onBlur={() => setArmed(false)}
      onClick={() => {
        if (!armed) return setArmed(true);
        setArmed(false);
        onStop();
      }}
      title="Stop interrupts the agents in the middle of their turn. Pause lets them finish first."
    >
      {armed ? 'Click again to stop' : 'Stop'}
    </button>
  );
}

function MoreMenu({
  run,
  disabled,
  onOpen,
  onCopy,
  onDelete,
}: {
  run: Run;
  disabled: boolean;
  onOpen: () => void;
  onCopy: () => void;
  onDelete: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDoc);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);
  useEffect(() => {
    if (!open) setConfirmDelete(false);
  }, [open]);
  const live = run.status === 'running' || run.status === 'planning';
  return (
    <div className="menu-wrap" ref={ref}>
      <button className="btn ghost icon" aria-label="More actions" aria-haspopup="menu" aria-expanded={open} disabled={disabled} onClick={() => setOpen((o) => !o)}>
        <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden>
          <circle cx="3" cy="7" r="1.3" fill="currentColor" />
          <circle cx="7" cy="7" r="1.3" fill="currentColor" />
          <circle cx="11" cy="7" r="1.3" fill="currentColor" />
        </svg>
      </button>
      {open && (
        <div className="menu" role="menu">
          <button
            role="menuitem"
            disabled={run.status === 'planning'}
            onClick={() => {
              setOpen(false);
              onOpen();
            }}
          >
            Open result folder
          </button>
          <button
            role="menuitem"
            onClick={() => {
              setOpen(false);
              onCopy();
            }}
          >
            Copy folder path
          </button>
          <div className="menu-sep" />
          <button
            role="menuitem"
            className={confirmDelete ? 'danger-solid' : 'danger'}
            disabled={live}
            title={live ? 'Stop the run before deleting it.' : 'Deletes the run and its folder, including the result.'}
            onClick={() => {
              if (!confirmDelete) return setConfirmDelete(true);
              setOpen(false);
              onDelete();
            }}
          >
            {confirmDelete ? 'Click again to delete' : 'Delete run'}
          </button>
          {confirmDelete && <div className="menu-hint">Deletes the run and its folder, including the result. This can't be undone.</div>}
        </div>
      )}
    </div>
  );
}
