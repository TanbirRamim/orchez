import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import type { Run, Task } from '@orchez/core/types';
import { estimateTurns, moreTurns } from '@orchez/core/estimate';
import { api } from './api.ts';

/**
 * Close a popover on a click outside it or on Escape, and give focus back to its trigger.
 * Escape is handled on the popover itself, so it doesn't also close something else.
 */
function useDismiss(open: boolean, setOpen: (o: boolean) => void) {
  const ref = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const close = (refocus: boolean) => {
    setOpen(false);
    if (refocus) trigger.current?.focus();
  };
  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [open, setOpen]);
  const onKeyDown = (e: KeyboardEvent) => {
    if (open && e.key === 'Escape') {
      e.stopPropagation();
      close(true);
    }
  };
  return { ref, trigger, close, onKeyDown };
}

const whole = (v: string, min: number, max: number) => /^\d+$/.test(v.trim()) && Number(v) >= min && Number(v) <= max;

/** One labelled number and a button, in a popover under its trigger. */
function NumberForm({
  label,
  initial,
  min,
  max = 1000,
  note,
  action,
  onSubmit,
}: {
  label: string;
  initial: number;
  min: number;
  max?: number;
  note: ReactNode;
  action: (n: number) => string;
  onSubmit: (n: number) => Promise<void>;
}) {
  const [value, setValue] = useState(String(initial));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ok = whole(value, min, max);
  const submit = async () => {
    if (!ok) return;
    setBusy(true);
    setError(null);
    try {
      await onSubmit(Number(value));
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };
  return (
    <div className="menu budget-pop" role="dialog" aria-label={label} tabIndex={-1}>
      <form
        className="budget-form"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <label className="limit">
          <span>{label}</span>
          <input className="input" type="number" min={min} max={max} value={value} autoFocus onChange={(e) => setValue(e.target.value)} />
        </label>
        <div className="budget-note">{note}</div>
        {!ok && <div className="budget-note bad">{max < min ? 'This run has used the largest budget there is.' : `A whole number from ${min} to ${max}.`}</div>}
        {error && <div className="budget-note bad">{error}</div>}
        <button className="btn primary" type="submit" disabled={!ok || busy}>
          {action(Number(value))}
        </button>
      </form>
    </div>
  );
}

function estimateNote(tasks: Task[]) {
  const e = estimateTurns(tasks);
  if (!e.min) return 'Every task is done.';
  return `The open tasks need at least ${e.min} more turn${e.min === 1 ? '' : 's'}, about ${e.likely} if reviews ask for fixes.`;
}

/** The turn meter. Click it to change the budget; it shows what the plan is likely to need. */
export function BudgetMeter({ run, tasks, disabled, toast }: { run: Run; tasks: Task[]; disabled: boolean; toast: (m: string, tone?: 'neutral' | 'success' | 'error') => void }) {
  const [open, setOpen] = useState(false);
  const { ref, trigger, close, onKeyDown } = useDismiss(open, setOpen);
  const left = run.settings.maxTurns - run.turnsUsed;
  const needs = estimateTurns(tasks);
  const short = run.status === 'draft' && needs.min > run.settings.maxTurns;
  return (
    <div className="menu-wrap" ref={ref} onKeyDown={onKeyDown}>
      <button
        ref={trigger}
        className={`meter meter-btn${short ? ' short' : ''}`}
        disabled={disabled}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={short ? `This plan needs at least ${needs.min} turns. Click to change the budget.` : 'Agent turns used out of the run’s budget. Click to change it.'}
        onClick={() => setOpen((o) => !o)}
      >
        <span className="meter-bar">
          <i style={{ width: `${Math.min(100, (run.turnsUsed / run.settings.maxTurns) * 100)}%` }} />
        </span>
        {run.turnsUsed}/{run.settings.maxTurns} turns
      </button>
      {open && (
        <NumberForm
          label="Turn budget"
          initial={run.settings.maxTurns}
          min={Math.max(1, run.turnsUsed)}
          note={
            <>
              {run.turnsUsed ? `${run.turnsUsed} used, ${Math.max(0, left)} left. ` : ''}
              {estimateNote(tasks)}
            </>
          }
          action={(n) => `Set the budget to ${n}`}
          onSubmit={async (n) => {
            await api.updateRun(run.id, { settings: { maxTurns: n } });
            close(true);
            toast(`Turn budget set to ${n}`);
          }}
        />
      )}
    </div>
  );
}

/** "Continue" on a run that used up its budget asks how many more turns, instead of adding a whole budget silently. */
export function ContinueButton({ run, tasks, disabled, onStarted }: { run: Run; tasks: Task[]; disabled: boolean; onStarted: () => void }) {
  const [open, setOpen] = useState(false);
  const { ref, trigger, close, onKeyDown } = useDismiss(open, setOpen);
  // The budget never goes above 1000 turns.
  const room = 1000 - Math.max(run.turnsUsed, run.settings.maxTurns);
  const suggested = Math.max(1, Math.min(moreTurns(tasks), room));
  return (
    <div className="menu-wrap" ref={ref} onKeyDown={onKeyDown}>
      <button ref={trigger} className="btn slot primary" disabled={disabled} aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen((o) => !o)} data-slot="primary">
        Continue…
      </button>
      {open && (
        <NumberForm
          label="More turns"
          initial={suggested}
          min={1}
          max={room}
          note={`The budget is used up. ${estimateNote(tasks)}`}
          action={(n) => `Continue with ${n} more turn${n === 1 ? '' : 's'}`}
          onSubmit={async (n) => {
            await api.start(run.id, n);
            close(false);
            onStarted();
          }}
        />
      )}
    </div>
  );
}
