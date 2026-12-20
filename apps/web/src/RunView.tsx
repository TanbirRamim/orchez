import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import {
  Activity,
  CircleCheck,
  CircleX,
  Copy,
  Ellipsis,
  FileText,
  FolderOpen,
  ListPlus,
  MessageSquare,
  PanelRight,
  Plus,
  Pause,
  Play,
  RotateCcw,
  Square,
  SquareKanban,
  Trash,
  TriangleExclamationPoint,
  UserPlus,
  Users,
} from 'lucide-react';
import type { Run, RunSnapshot, Task } from '@orchez/core/types';
import { BudgetMeter, ContinueButton } from './Budget.tsx';
import { api, ApiError, type ProviderInfo } from './api.ts';
import { useRun, type Toast } from './hooks.ts';
import { EmptyState, Menu, MenuButton, RunStatusPill, Skeleton, Spinner, Tip, useArmed, useMedia } from './ui.tsx';
import { TeamView } from './TeamView.tsx';
import { BoardView } from './BoardView.tsx';
import { ActivityFeed, type Draft } from './ActivityFeed.tsx';
import { ResultView } from './ResultView.tsx';
import { useCommands, type Command } from './commands.tsx';

type Tab = 'team' | 'board' | 'result' | 'activity';

/** After any run action, ignore clicks for a moment so a double-click can't hit the button that replaced it. */
const COOLDOWN_MS = 700;
const FEED_KEY = 'orchez-feed';

interface Props {
  runId: string;
  providers: ProviderInfo[];
  offline: boolean;
  menuOpen: boolean;
  onToggleMenu: () => void;
  toast: Toast;
  onChanged: () => void;
  onDeleted: () => void;
}

export function RunView(props: Props) {
  const { snap, events, live, error, refresh } = useRun(props.runId);
  // When the daemon comes back, a run that couldn't load gets another go by itself.
  useEffect(() => {
    if (!snap && error && !props.offline) refresh();
  }, [props.offline]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!snap) {
    if (error) {
      const missing = error instanceof ApiError && error.status === 404;
      return (
        <>
          <header className="topbar">
            <MenuButton open={props.menuOpen} onClick={props.onToggleMenu} />
          </header>
          <div className="pane center">
            <EmptyState
              icon={<CircleX size={20} strokeWidth={1.75} />}
              title={missing ? 'This run doesn’t exist' : 'Couldn’t load this run'}
              heading
              action={
                <>
                  {!missing && (
                    <button type="button" className="btn primary" onClick={refresh}>
                      Try again
                    </button>
                  )}
                  <a className="btn" href="#/new">
                    Start a new job
                  </a>
                </>
              }
            >
              {missing ? 'It may have been deleted.' : error.message}
            </EmptyState>
          </div>
        </>
      );
    }
    return <RunSkeleton menuOpen={props.menuOpen} onToggleMenu={props.onToggleMenu} />;
  }
  return <RunScreen {...props} snap={snap} events={events} live={live} refresh={refresh} />;
}

/** The run screen's shape while its first snapshot loads: real chrome, grey bars for text. */
function RunSkeleton({ menuOpen, onToggleMenu }: { menuOpen: boolean; onToggleMenu: () => void }) {
  return (
    <div className="run-skeleton" aria-busy="true">
      <header className="topbar">
        <MenuButton open={menuOpen} onClick={onToggleMenu} />
        <Skeleton w={220} h={14} />
        <Skeleton w={64} h={20} r={10} />
        <span className="spacer" />
        <Skeleton w={96} h={28} r={6} />
      </header>
      <div className="subbar">
        <Skeleton w={200} h={12} />
      </div>
      <div className="pane">
        <span className="visually-hidden" role="status">
          Loading the run
        </span>
        <div className="team-grid">
          {[0, 1, 2].map((i) => (
            <div key={i} className="agent-card skel">
              <div className="agent-head">
                <Skeleton w={32} h={32} r={8} />
                <div className="skel-lines">
                  <Skeleton w="60%" h={12} />
                  <Skeleton w="35%" h={10} />
                </div>
              </div>
              <Skeleton w="92%" h={10} />
              <Skeleton w="74%" h={10} />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function RunScreen(props: Props & { snap: RunSnapshot; events: ReturnType<typeof useRun>['events']; live: boolean | null; refresh: () => Promise<void> }) {
  const { snap, events, refresh, toast, onChanged } = props;
  const { run, agents, tasks } = snap;
  const narrow = useMedia('(max-width: 1100px)');
  const phone = useMedia('(max-width: 640px)');
  const [tab, setTab] = useState<Tab>('team');
  const [feedOpen, setFeedOpen] = useState(() => {
    try {
      return localStorage.getItem(FEED_KEY) !== 'closed';
    } catch {
      return true;
    }
  });
  const [busy, setBusy] = useState(false);
  const [dialog, setDialog] = useState<'agent' | 'task' | null>(null);
  // The composer's text lives here, not in the feed: hiding the panel (or the window
  // narrowing it into a tab) unmounts the feed, and a half-typed message must survive that.
  const [draft, setDraft] = useState<Draft>({ to: 'all', text: '' });
  const composer = useRef<HTMLInputElement>(null);
  // The Activity tab only exists while the feed has no room of its own.
  const current: Tab = tab === 'activity' && !narrow ? 'team' : tab;

  const toggleFeed = useCallback(() => {
    setFeedOpen((o) => {
      try {
        localStorage.setItem(FEED_KEY, o ? 'closed' : 'open');
      } catch {
        // private mode: remembered for this page only
      }
      return !o;
    });
  }, []);

  const act = useCallback(
    async (fn: (id: string) => Promise<unknown>) => {
      setBusy(true);
      try {
        await fn(run.id);
        await refresh();
        onChanged();
      } catch (e) {
        toast((e as Error).message, 'error');
      } finally {
        window.setTimeout(() => setBusy(false), COOLDOWN_MS);
      }
    },
    [run.id, refresh, onChanged, toast],
  );

  const openFolder = useCallback(async () => {
    try {
      await api.openResult(run.id);
      toast('Opened the result folder');
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  }, [run.id, toast]);

  const resultPath = `${run.workspace}/main`;
  const copyPath = useCallback(
    () =>
      navigator.clipboard.writeText(resultPath).then(
        () => toast('Folder path copied'),
        () => toast('Could not copy the path', 'error'),
      ),
    [resultPath, toast],
  );

  const remove = async () => {
    setBusy(true);
    try {
      await api.deleteRun(run.id);
      toast('Run deleted');
      props.onDeleted();
    } catch (e) {
      toast((e as Error).message, 'error');
      setBusy(false);
    }
  };

  const message = useCallback(() => {
    if (narrow) setTab('activity');
    else if (!feedOpen) toggleFeed();
    window.setTimeout(() => composer.current?.focus(), 30);
  }, [narrow, feedOpen, toggleFeed]);

  const doneCount = tasks.filter((t) => t.status === 'done').length;
  const provider = props.providers.find((p) => p.id === run.providerId);
  const primary = primaryAction(run, tasks.some((t) => t.status !== 'done'), run.status === 'failed' && agents.length === 0);
  const canMessage = ['draft', 'running', 'paused', 'stopped'].includes(run.status);
  const editable = !['planning', 'failed'].includes(run.status);

  useCommands(
    'run',
    () => {
      const list: Command[] = [
        { id: 'tab-team', label: 'Show the team', group: 'View', hotkey: '1', icon: <Users size={16} />, run: () => setTab('team') },
        { id: 'tab-board', label: 'Show the board', group: 'View', hotkey: '2', icon: <SquareKanban size={16} />, run: () => setTab('board') },
        { id: 'tab-result', label: 'Show the result', group: 'View', hotkey: '3', icon: <FileText size={16} />, run: () => setTab('result') },
        narrow
          ? { id: 'tab-activity', label: 'Show the activity', group: 'View', hotkey: '4', icon: <Activity size={16} />, run: () => setTab('activity') }
          : { id: 'feed', label: feedOpen ? 'Hide the activity panel' : 'Show the activity panel', group: 'View', hotkey: ']', icon: <PanelRight size={16} />, run: toggleFeed },
        { id: 'message', label: 'Message the team', group: 'Run', hotkey: 'm', icon: <MessageSquare size={16} />, run: message, disabled: !canMessage },
        { id: 'add-task', label: 'Add a task', group: 'Run', icon: <ListPlus size={16} />, run: () => setDialog('task'), disabled: run.status === 'failed' || run.status === 'planning' },
        { id: 'add-agent', label: 'Add an agent', group: 'Run', icon: <UserPlus size={16} />, run: () => setDialog('agent'), disabled: !editable },
        { id: 'open-folder', label: 'Open the result folder', group: 'Run', icon: <FolderOpen size={16} />, run: openFolder, disabled: run.status === 'planning' },
        { id: 'copy-path', label: 'Copy the result folder path', group: 'Run', icon: <Copy size={16} />, run: copyPath },
      ];
      // With the budget used up, continuing needs a number of turns: that is the header's Continue… popover.
      const spent = (run.status === 'stopped' || run.status === 'paused') && run.turnsUsed >= run.settings.maxTurns;
      if (primary && !spent && !busy && !props.offline) list.unshift({ id: 'primary', label: primary.label, group: 'Run', icon: primary.icon, run: () => act(primary.run) });
      return list;
    },
    [narrow, feedOpen, canMessage, editable, run.status, run.turnsUsed, run.settings.maxTurns, primary?.label, busy, props.offline, message, openFolder, copyPath, toggleFeed, act],
  );

  const tabs: { id: Tab; label: string; icon: ReactNode; count?: string }[] = [
    { id: 'team', label: 'Team', icon: <Users size={14} aria-hidden />, count: String(agents.length) },
    { id: 'board', label: 'Board', icon: <SquareKanban size={14} aria-hidden />, count: `${doneCount}/${tasks.length}` },
    { id: 'result', label: 'Result', icon: <FileText size={14} aria-hidden /> },
    ...(narrow ? [{ id: 'activity' as Tab, label: 'Activity', icon: <Activity size={14} aria-hidden /> }] : []),
  ];

  const feed = (
    <ActivityFeed
      snap={snap}
      events={events}
      live={props.offline ? false : props.live}
      toast={toast}
      composerRef={composer}
      draft={draft}
      onDraft={setDraft}
      asTab={narrow}
      onHide={narrow ? undefined : toggleFeed}
    />
  );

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
        {run.status !== 'planning' && !phone && <BudgetMeter run={run} tasks={tasks} disabled={props.offline} toast={toast} />}
        <Controls run={run} busy={busy || props.offline} act={act} primary={primary} showResult={phone || current === 'result' ? undefined : () => setTab('result')} tasks={tasks} refresh={refresh} noStop={phone} />
        {!narrow && (
          <Tip label={feedOpen ? 'Hide activity' : 'Show activity'} keys={[']']}>
            <button type="button" className={`icon-btn${feedOpen ? ' on' : ''}`} aria-label="Activity panel" aria-pressed={feedOpen} onClick={toggleFeed}>
              <PanelRight size={16} strokeWidth={1.75} aria-hidden />
            </button>
          </Tip>
        )}
        <MoreMenu
          run={run}
          disabled={props.offline}
          busy={busy}
          onOpen={openFolder}
          onCopy={copyPath}
          onDelete={remove}
          onStop={phone && (run.status === 'running' || run.status === 'paused') && !busy ? () => act(api.stop) : undefined}
          providerLabel={provider?.label ?? run.providerId}
        />
      </header>
      <div className={`workspace${!narrow && feedOpen ? ' with-feed' : ''}`}>
        <div className="main-col">
          <div className="subbar">
            <Tabs tabs={tabs} current={current} onChange={setTab} />
            <div className="subbar-status">
              <StatusNote
                run={run}
                working={agents.filter((a) => a.status === 'working').length}
                agents={agents.length}
                quiet={
                  (current === 'board' && tasks.some((t) => t.status === 'blocked')) ||
                  (current === 'result' && run.status === 'done') ||
                  (current === 'team' && run.status === 'failed' && agents.length === 0)
                }
              />
              {run.status !== 'planning' && phone && <BudgetMeter run={run} tasks={tasks} disabled={props.offline} toast={toast} />}
              {current === 'team' && editable && agents.length > 0 && (
                <button type="button" className="btn sm subbar-action" onClick={() => setDialog('agent')}>
                  <Plus size={14} aria-hidden /> Add agent
                </button>
              )}
              {current === 'board' && editable && tasks.length > 0 && (
                <button type="button" className="btn sm subbar-action" onClick={() => setDialog('task')}>
                  <Plus size={14} aria-hidden /> Add task
                </button>
              )}
            </div>
          </div>
          <section className={`pane${current === 'activity' ? ' feed-tab' : ''}`} role="tabpanel" id={`panel-${current}`} aria-labelledby={`tab-${current}`}>
            {current === 'team' ? (
              <TeamView
                snap={snap}
                refresh={refresh}
                toast={toast}
                adding={dialog === 'agent'}
                setAdding={(a) => setDialog(a ? 'agent' : null)}
                onReplan={primary && run.status === 'failed' && !busy && !props.offline ? () => act(primary.run) : undefined}
              />
            ) : current === 'board' ? (
              <BoardView snap={snap} refresh={refresh} toast={toast} adding={dialog === 'task'} setAdding={(a) => setDialog(a ? 'task' : null)} />
            ) : current === 'result' ? (
              <ResultView run={run} agents={agents} lastSeq={snap.lastSeq} toast={toast} onOpen={openFolder} />
            ) : (
              feed
            )}
          </section>
        </div>
        {!narrow && feedOpen && feed}
      </div>
      {/* Dialogs started from the command menu while another tab is showing */}
      {dialog === 'agent' && current !== 'team' && <TeamView snap={snap} refresh={refresh} toast={toast} adding dialogOnly setAdding={(a) => setDialog(a ? 'agent' : null)} />}
      {dialog === 'task' && current !== 'board' && <BoardView snap={snap} refresh={refresh} toast={toast} adding dialogOnly setAdding={(a) => setDialog(a ? 'task' : null)} />}
    </>
  );
}

/** Tabs with arrow-key movement between them, as the ARIA tabs pattern asks. */
function Tabs({ tabs, current, onChange }: { tabs: { id: Tab; label: string; icon: ReactNode; count?: string }[]; current: Tab; onChange: (t: Tab) => void }) {
  const onKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const i = tabs.findIndex((t) => t.id === current);
    let n = -1;
    if (e.key === 'ArrowRight') n = (i + 1) % tabs.length;
    else if (e.key === 'ArrowLeft') n = (i - 1 + tabs.length) % tabs.length;
    else if (e.key === 'Home') n = 0;
    else if (e.key === 'End') n = tabs.length - 1;
    if (n < 0) return;
    e.preventDefault();
    onChange(tabs[n].id);
    window.requestAnimationFrame(() => document.getElementById(`tab-${tabs[n].id}`)?.focus());
  };
  return (
    <div className="tabs" role="tablist" aria-label="Run views" onKeyDown={onKey}>
      {tabs.map((t) => (
        <button
          key={t.id}
          id={`tab-${t.id}`}
          role="tab"
          type="button"
          aria-selected={current === t.id}
          aria-controls={current === t.id ? `panel-${t.id}` : undefined}
          tabIndex={current === t.id ? 0 : -1}
          className={current === t.id ? 'on' : ''}
          onClick={() => onChange(t.id)}
        >
          {t.icon}
          {t.label}
          {t.count !== undefined && <span className="count">{t.count}</span>}
        </button>
      ))}
    </div>
  );
}

/** One line on what the run is doing or waiting for. Always present, so nothing jumps when it changes. */
function StatusNote({ run, working, agents, quiet }: { run: Run; working: number; agents: number; quiet?: boolean }) {
  const warn = run.status === 'paused' || (run.status === 'stopped' && !!run.statusNote) || (run.status === 'done' && run.tested === false);
  const bad = run.status === 'failed';
  // The header pill already says the state; this line only adds what it doesn't.
  const note = quiet
    ? ''
    : run.status === 'planning'
      ? (run.statusNote ?? 'Planning a team')
      : run.status === 'done' && run.tested !== false
        ? ''
        : (run.statusNote ?? (run.status === 'running' ? `${working} of ${agents} agents working` : ''));
  return (
    <div className={`status-note${warn ? ' warn' : ''}${bad ? ' bad' : ''}`} role="status" title={note || undefined}>
      {!note ? null : run.status === 'planning' ? (
        <Spinner label="Planning" />
      ) : bad ? (
        <CircleX size={14} aria-hidden />
      ) : warn ? (
        <TriangleExclamationPoint size={14} aria-hidden />
      ) : run.status === 'done' && note ? (
        <CircleCheck size={14} aria-hidden />
      ) : run.status === 'running' ? (
        <span className="dot blue live" aria-hidden />
      ) : null}
      <span>{note || ' '}</span>
    </div>
  );
}

interface Primary {
  label: string;
  run: (id: string) => Promise<unknown>;
  tone: string;
  icon: ReactNode;
}

function primaryAction(run: Run, hasOpenTasks: boolean, canReplan: boolean): Primary | null {
  switch (run.status) {
    case 'draft':
      return { label: 'Start the team', run: api.start, tone: 'primary', icon: <Play size={16} /> };
    case 'running':
      return { label: 'Pause', run: api.pause, tone: '', icon: <Pause size={16} /> };
    case 'paused':
      return { label: 'Resume', run: api.start, tone: 'primary', icon: <Play size={16} /> };
    case 'stopped':
      return { label: 'Continue', run: api.start, tone: 'primary', icon: <Play size={16} /> };
    case 'done':
      return hasOpenTasks ? { label: 'Continue with new tasks', run: api.start, tone: 'primary', icon: <Play size={16} /> } : null;
    case 'failed':
      return canReplan ? { label: 'Plan again', run: api.replan, tone: 'primary', icon: <RotateCcw size={16} /> } : null;
    default:
      return null;
  }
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
  primary,
  showResult,
  tasks,
  refresh,
  noStop,
}: {
  run: Run;
  busy: boolean;
  act: (fn: (id: string) => Promise<unknown>) => void;
  primary: Primary | null;
  /** Not on phones, where the Result tab is right under the header. */
  showResult?: () => void;
  tasks: Task[];
  refresh: () => void;
  /** On phones Stop lives in the ··· menu, so the header keeps room for the title. */
  noStop?: boolean;
}) {
  const canStop = !noStop && (run.status === 'running' || run.status === 'paused');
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
      ) : run.status === 'done' && showResult ? (
        <button className="btn slot" onClick={showResult} data-slot="primary">
          See the result
        </button>
      ) : null}
    </>
  );
}

function StopButton({ disabled, onStop }: { disabled: boolean; onStop: () => void }) {
  const [armed, setArmed] = useArmed();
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
  busy,
  onOpen,
  onCopy,
  onDelete,
  onStop,
  providerLabel,
}: {
  run: Run;
  disabled: boolean;
  /** Another action (start, pause, a delete) is on its way: Delete waits for it. */
  busy: boolean;
  onOpen: () => void;
  onCopy: () => void;
  onDelete: () => void;
  onStop?: () => void;
  providerLabel: string;
}) {
  const [confirmDelete, setConfirmDelete] = useArmed();
  const [confirmStop, setConfirmStop] = useArmed();
  const live = run.status === 'running' || run.status === 'planning';
  return (
    <Menu
      label="More actions"
      tip="More actions"
      disabled={disabled}
      onOpenChange={(o) => {
        if (o) return;
        setConfirmDelete(false);
        setConfirmStop(false);
      }}
      trigger={<Ellipsis size={16} strokeWidth={1.75} aria-hidden />}
      items={[
        ...(onStop
          ? [
              confirmStop
                ? { label: 'Click again to stop', icon: <Square size={15} />, danger: true, onSelect: onStop }
                : { label: 'Stop the run', icon: <Square size={15} />, danger: true, keepOpen: true, onSelect: () => setConfirmStop(true) },
              'sep' as const,
            ]
          : []),
        { label: 'Open result folder', icon: <FolderOpen size={15} />, disabled: run.status === 'planning', onSelect: onOpen },
        { label: 'Copy folder path', icon: <Copy size={15} />, onSelect: onCopy },
        'sep',
        confirmDelete && !busy
          ? { label: 'Click again to delete', icon: <Trash size={15} />, danger: true, onSelect: onDelete }
          : {
              label: 'Delete run',
              icon: <Trash size={15} />,
              danger: true,
              keepOpen: true,
              disabled: live || busy,
              title: live ? 'Stop the run before deleting it.' : busy ? 'Wait for the last action to finish.' : 'Deletes the run and its folder, including the result.',
              onSelect: () => setConfirmDelete(true),
            },
      ]}
      footer={
        <div className="menu-hint">{confirmDelete ? 'Deletes the run and its folder, including the result. This can’t be undone.' : `Agents work with ${providerLabel}.`}</div>
      }
    />
  );
}
