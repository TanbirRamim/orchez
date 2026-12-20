import { useEffect } from 'react';
import type { Agent, Run, RunStatus, TaskStatus } from '@orchez/core/types';

// Muted, readable avatar colours. Picked by agent id so an agent keeps its colour everywhere.
const AVATAR = ['#4f6bd8', '#2f8a6a', '#b4632d', '#1f7f8c', '#3d7ea6', '#a2504f', '#6b7a2f', '#5a6472'];

export function avatarColor(id: string): string {
  let h = 0;
  for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return AVATAR[h % AVATAR.length];
}

export function Avatar({ agent, size }: { agent: Pick<Agent, 'id' | 'name'> | null; size?: 'lg' }) {
  if (!agent) return <span className={`avatar${size ? ' ' + size : ''}`} style={{ background: 'var(--line-strong)' }} />;
  return (
    <span className={`avatar${size ? ' ' + size : ''}`} style={{ background: avatarColor(agent.id) }} aria-hidden>
      {agent.name.trim().charAt(0).toUpperCase()}
    </span>
  );
}

const RUN_STATUS: Record<RunStatus, { label: string; tone: string }> = {
  planning: { label: 'Planning', tone: 'blue' },
  draft: { label: 'Ready to start', tone: '' },
  running: { label: 'Running', tone: 'blue' },
  paused: { label: 'Paused', tone: 'amber' },
  done: { label: 'Done', tone: 'green' },
  stopped: { label: 'Stopped', tone: '' },
  failed: { label: 'Failed', tone: 'red' },
};

/** A finished run whose checks never ran the work or opened the page is not a green "Done". */
const NOT_TESTED = { label: 'Done, not tested', tone: 'amber' };

function statusOf(run: Pick<Run, 'status' | 'tested'>) {
  return run.status === 'done' && run.tested === false ? NOT_TESTED : RUN_STATUS[run.status];
}

export function RunStatusPill({ run }: { run: Pick<Run, 'status' | 'tested'> }) {
  const s = statusOf(run);
  return (
    <span className={`pill ${s.tone}`}>
      <span className={`dot ${s.tone}${run.status === 'running' || run.status === 'planning' ? ' live' : ''}`} />
      {s.label}
    </span>
  );
}

export function runDotTone(run: Pick<Run, 'status' | 'tested'>) {
  return statusOf(run).tone;
}

export const TASK_LABEL: Record<TaskStatus, string> = {
  todo: 'To do',
  doing: 'Working',
  review: 'In review',
  changes: 'Changes requested',
  done: 'Done',
  blocked: 'Needs you',
};

export function timeOf(ms: number) {
  return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export function Spinner() {
  return <span className="spinner" role="status" aria-label="Loading" />;
}

/** Close a dialog with Escape. */
export function useEscape(onEscape: () => void) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onEscape();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onEscape]);
}

/** Hamburger toggle for the navigation sidebar on narrow screens. */
export function MenuButton({ open, onClick }: { open: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      className="icon-btn menu-btn"
      aria-label={open ? 'Close menu' : 'Open menu'}
      aria-expanded={open}
      aria-controls="sidebar"
      onClick={onClick}
    >
      <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden>
        <path d="M2.5 4h11M2.5 8h11M2.5 12h11" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      </svg>
    </button>
  );
}

/** The Orchez mark, as on the website: a ring of three arcs around a centre dot. */
export function BrandMark({ size = 20 }: { size?: number }) {
  return (
    <svg className="brand-mark" width={size} height={size} viewBox="0 0 32 32" aria-hidden>
      <rect width="32" height="32" rx="7.5" className="brand-mark-bg" />
      <path
        d="M18.51 7.78A8.6 8.6 0 0 1 24.38 17.93M21.87 22.29A8.6 8.6 0 0 1 10.13 22.29M7.62 17.93A8.6 8.6 0 0 1 13.49 7.78"
        className="brand-mark-line"
        fill="none"
        strokeWidth="3"
        strokeLinecap="round"
      />
      <circle cx="16" cy="16" r="2.6" className="brand-mark-dot" />
    </svg>
  );
}
