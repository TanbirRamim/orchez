import {
  cloneElement,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FocusEvent as ReactFocusEvent,
  type HTMLAttributes,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { Menu as MenuIcon, X } from 'lucide-react';
import type { Agent, Run, RunStatus, TaskStatus } from '@orchez/core/types';

/* ------------------------------------------------------------------ avatars */

// Avatars are neutral: colour on these screens is kept for status, so an agent's initials never read as a warning.
function initials(name: string) {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length >= 2) return (words[0][0] + words[1][0]).toUpperCase();
  return (words[0] ?? '?').charAt(0).toUpperCase();
}

export function Avatar({ agent, size = 'sm' }: { agent: Pick<Agent, 'id' | 'name'> | null; size?: 'xs' | 'sm' | 'md' | 'lg' }) {
  if (!agent) return <span className={`avatar ${size} empty`} aria-hidden />;
  return (
    <span className={`avatar ${size}`} aria-hidden>
      {size === 'xs' ? agent.name.trim().charAt(0).toUpperCase() : initials(agent.name)}
    </span>
  );
}

/* ----------------------------------------------------------------- statuses */

type RunLike = Pick<Run, 'status'> & Partial<Pick<Run, 'tested' | 'notes'>>;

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
/** Nor is one whose checks passed with reservations, or whose tests are flaky or newly failing. */
const WITH_NOTES = { label: 'Done, with notes', tone: 'amber' };

/** A finished run that isn't plain green: not tested, or done with notes to read. */
export function doneWarning(run: RunLike): boolean {
  return run.status === 'done' && (run.tested === false || (run.notes ?? 0) > 0);
}

export function runStatusOf(run: RunLike) {
  if (run.status === 'done' && run.tested === false) return NOT_TESTED;
  if (run.status === 'done' && (run.notes ?? 0) > 0) return WITH_NOTES;
  return RUN_STATUS[run.status];
}

type GlyphKind = 'todo' | 'planning' | 'running' | 'review' | 'changes' | 'paused' | 'done' | 'done-untested' | 'stopped' | 'failed' | 'blocked';

/** Status glyphs: one family of 14 px circles, so a run or a task reads at a glance, in colour or not. */
export function RunStatusIcon({ run, size = 14 }: { run: RunLike; size?: number }) {
  const map: Record<RunStatus, GlyphKind> = {
    planning: 'planning',
    draft: 'todo',
    running: 'running',
    paused: 'paused',
    done: 'done',
    stopped: 'stopped',
    failed: 'failed',
  };
  const kind = doneWarning(run) ? 'done-untested' : map[run.status];
  return <Glyph kind={kind} size={size} />;
}

export function TaskStatusIcon({ status, size = 14 }: { status: TaskStatus; size?: number }) {
  const map: Record<TaskStatus, GlyphKind> = { todo: 'todo', doing: 'running', changes: 'changes', review: 'review', done: 'done', blocked: 'blocked' };
  return <Glyph kind={map[status]} size={size} />;
}

function Glyph({ kind, size }: { kind: GlyphKind; size: number }) {
  const ring = (cls: string, dash?: string) => <circle cx="7" cy="7" r="5.75" fill="none" strokeWidth="1.5" className={cls} strokeDasharray={dash} />;
  // a pie slice of the inner circle, `f` of the way round, clockwise from 12 o'clock
  const pie = (f: number, cls: string) => {
    const r = 3.25;
    const a = f * 2 * Math.PI;
    const x = 7 + r * Math.sin(a);
    const y = 7 - r * Math.cos(a);
    return <path d={`M7 7 L7 ${7 - r} A${r} ${r} 0 ${f > 0.5 ? 1 : 0} 1 ${x.toFixed(3)} ${y.toFixed(3)} Z`} className={cls} />;
  };
  let body: ReactNode;
  switch (kind) {
    case 'todo':
      body = ring('g-stroke-3');
      break;
    case 'planning':
      body = <g className="g-spin">{ring('g-stroke-blue', '2.2 2.3')}</g>;
      break;
    case 'running':
      body = (
        <>
          {ring('g-stroke-blue')}
          {pie(0.5, 'g-fill-blue')}
        </>
      );
      break;
    case 'changes':
      body = (
        <>
          {ring('g-stroke-amber')}
          {pie(0.5, 'g-fill-amber')}
        </>
      );
      break;
    case 'review':
      body = (
        <>
          {ring('g-stroke-amber')}
          {pie(0.75, 'g-fill-amber')}
        </>
      );
      break;
    case 'paused':
      body = (
        <>
          {ring('g-stroke-amber')}
          <path d="M5.6 4.9v4.2M8.4 4.9v4.2" className="g-stroke-amber" strokeWidth="1.5" strokeLinecap="round" />
        </>
      );
      break;
    case 'done':
    case 'done-untested':
      body = (
        <>
          <circle cx="7" cy="7" r="6.5" className={kind === 'done' ? 'g-fill-green' : 'g-fill-amber'} />
          <path d="M4.4 7.2l1.8 1.8 3.5-3.7" fill="none" className="g-stroke-bg" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </>
      );
      break;
    case 'stopped':
      body = (
        <>
          <circle cx="7" cy="7" r="6.5" className="g-fill-3" />
          <rect x="4.75" y="4.75" width="4.5" height="4.5" rx="0.75" className="g-fill-bg" />
        </>
      );
      break;
    case 'failed':
      body = (
        <>
          <circle cx="7" cy="7" r="6.5" className="g-fill-red" />
          <path d="M5 5l4 4M9 5l-4 4" className="g-stroke-bg" strokeWidth="1.5" strokeLinecap="round" />
        </>
      );
      break;
    case 'blocked':
      body = (
        <>
          <circle cx="7" cy="7" r="6.5" className="g-fill-amber" />
          <path d="M7 3.9v3.6" className="g-stroke-bg" strokeWidth="1.6" strokeLinecap="round" />
          <circle cx="7" cy="9.9" r="0.95" className="g-fill-bg" />
        </>
      );
      break;
  }
  return (
    <svg className="glyph" width={size} height={size} viewBox="0 0 14 14" aria-hidden>
      {body}
    </svg>
  );
}

export function RunStatusPill({ run }: { run: RunLike }) {
  const s = runStatusOf(run);
  return (
    <span className={`pill status ${s.tone}`}>
      <RunStatusIcon run={run} size={12} />
      {s.label}
    </span>
  );
}

export const TASK_LABEL: Record<TaskStatus, string> = {
  todo: 'To do',
  doing: 'Working',
  review: 'In review',
  changes: 'Changes requested',
  done: 'Done',
  blocked: 'Needs you',
};

/* -------------------------------------------------------------------- time */

export function timeOf(ms: number) {
  return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

/** "now", "5m", "3h", "2d", then a date: short enough for a list row. */
export function relTime(ms: number, now = Date.now()) {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return 'now';
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  if (s < 86400 * 7) return `${Math.floor(s / 86400)}d`;
  return new Date(ms).toLocaleDateString([], { day: 'numeric', month: 'short' });
}

export function fullTime(ms: number) {
  return new Date(ms).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
}

/* -------------------------------------------------------------- primitives */

export function Spinner({ label = 'Loading' }: { label?: string }) {
  return <span className="spinner" role="status" aria-label={label} />;
}

export function Kbd({ keys, readable }: { keys: string[]; readable?: boolean }) {
  return (
    <span className="kbd-group" aria-hidden={readable ? undefined : true}>
      {keys.map((k, i) => (
        <kbd key={i}>{k}</kbd>
      ))}
    </span>
  );
}

export function Skeleton({ w, h = 12, r, className }: { w?: number | string; h?: number; r?: number; className?: string }) {
  return <span className={`skeleton${className ? ' ' + className : ''}`} style={{ width: w, height: h, borderRadius: r }} aria-hidden />;
}

/** `heading` makes the title the page's h1, for screens where the empty state is all there is. */
export function EmptyState({ icon, title, children, action, heading }: { icon?: ReactNode; title: string; children?: ReactNode; action?: ReactNode; heading?: boolean }) {
  return (
    <div className="empty-state">
      {icon && <div className="empty-icon">{icon}</div>}
      {heading ? <h1 className="empty-title">{title}</h1> : <p className="empty-title">{title}</p>}
      {children && <div className="empty-body">{children}</div>}
      {action && <div className="empty-action">{action}</div>}
    </div>
  );
}

/** How long a "Click again to …" confirmation waits before it quietly goes back. */
export const CONFIRM_MS = 4000;

/** A two-step confirmation that disarms itself after CONFIRM_MS, so a stray click much later can't confirm. */
export function useArmed(ms = CONFIRM_MS) {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const t = window.setTimeout(() => setArmed(false), ms);
    return () => window.clearTimeout(t);
  }, [armed, ms]);
  return [armed, setArmed] as const;
}

/** True while a media query matches; follows changes. */
export function useMedia(query: string) {
  const [match, setMatch] = useState(() => typeof window !== 'undefined' && window.matchMedia(query).matches);
  useEffect(() => {
    const m = window.matchMedia(query);
    const on = () => setMatch(m.matches);
    on();
    m.addEventListener('change', on);
    return () => m.removeEventListener('change', on);
  }, [query]);
  return match;
}

/* ----------------------------------------------------------------- tooltip */

/**
 * A short label (and shortcut) on hover or keyboard focus, after a beat. Visual only: the
 * control keeps its own accessible name, so the tooltip is hidden from assistive tech.
 */
export function Tip({
  label,
  keys,
  children,
  side = 'bottom',
  off,
}: {
  label: string;
  keys?: string[];
  children: ReactElement<HTMLAttributes<HTMLElement>>;
  side?: 'bottom' | 'top' | 'right';
  /** Suppress the tip (e.g. while the button's menu is open) without remounting the button. */
  off?: boolean;
}) {
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const offRef = useRef(off);
  offRef.current = off;
  useEffect(() => {
    if (off) {
      window.clearTimeout(timer.current);
      setPos(null);
    }
  }, [off]);
  const show = (el: HTMLElement, delay: number) => {
    window.clearTimeout(timer.current);
    if (offRef.current) return;
    timer.current = window.setTimeout(() => {
      if (!el.isConnected) return;
      const r = el.getBoundingClientRect();
      if (side === 'right') setPos({ x: r.right + 8, y: r.top + r.height / 2 });
      else setPos({ x: Math.min(Math.max(r.left + r.width / 2, 80), window.innerWidth - 80), y: side === 'top' ? r.top - 8 : r.bottom + 8 });
    }, delay);
  };
  const hide = () => {
    window.clearTimeout(timer.current);
    setPos(null);
  };
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const p = children.props;
  const child = cloneElement(children, {
    onPointerEnter: (e: ReactPointerEvent<HTMLElement>) => {
      p.onPointerEnter?.(e);
      if (e.pointerType === 'mouse') show(e.currentTarget, 450);
    },
    onPointerLeave: (e: ReactPointerEvent<HTMLElement>) => {
      p.onPointerLeave?.(e);
      hide();
    },
    onFocus: (e: ReactFocusEvent<HTMLElement>) => {
      p.onFocus?.(e);
      if (e.currentTarget.matches(':focus-visible')) show(e.currentTarget, 300);
    },
    onBlur: (e: ReactFocusEvent<HTMLElement>) => {
      p.onBlur?.(e);
      hide();
    },
    onPointerDown: (e: ReactPointerEvent<HTMLElement>) => {
      p.onPointerDown?.(e);
      hide();
    },
  });
  return (
    <>
      {child}
      {pos &&
        createPortal(
          <div className={`tooltip ${side}`} style={{ left: pos.x, top: pos.y }} aria-hidden>
            {label}
            {keys && <Kbd keys={keys} />}
          </div>,
          document.body,
        )}
    </>
  );
}

/* ------------------------------------------------------------ dialog/sheet */

/**
 * A modal on the native <dialog> element: the rest of the page is inert while it is open,
 * focus moves in, Escape asks `onClose` (which may decline, e.g. with unsaved edits), and
 * focus goes back to where it was when it closes.
 */
export function Modal({
  label,
  labelledBy,
  onClose,
  className,
  children,
  initialFocus,
}: {
  label?: string;
  labelledBy?: string;
  onClose: () => void;
  className?: string;
  children: ReactNode;
  /** A selector inside the dialog to focus first; otherwise the first field, then the dialog itself. */
  initialFocus?: string;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useLayoutEffect(() => {
    const d = ref.current!;
    const back = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!d.open) d.showModal();
    const first =
      (initialFocus && d.querySelector<HTMLElement>(initialFocus)) ||
      d.querySelector<HTMLElement>('[autofocus], input:not([type=checkbox]):not([disabled]), textarea:not([disabled]), select:not([disabled])');
    (first ?? d).focus();
    return () => {
      if (d.open) d.close();
      // Give focus back, unless something else already took it (e.g. a navigation).
      if (back && back.isConnected && (document.activeElement === document.body || !document.activeElement)) back.focus();
    };
  }, [initialFocus]);
  return (
    <dialog
      ref={ref}
      className={`modal${className ? ' ' + className : ''}`}
      aria-label={label}
      aria-labelledby={labelledBy}
      tabIndex={-1}
      onKeyDown={(e) => {
        // Handle Escape here rather than through the cancel event, which the browser may
        // refuse to cancel (and close anyway) when there was no click since the last one.
        if (e.key === 'Escape' && !e.defaultPrevented && !e.nativeEvent.isComposing) {
          e.preventDefault();
          onCloseRef.current();
        }
      }}
      onCancel={(e) => {
        e.preventDefault();
        onCloseRef.current();
      }}
      onMouseDown={(e) => {
        // a press on the backdrop lands on the <dialog> itself, outside its inner box
        if (e.target === e.currentTarget) onCloseRef.current();
      }}
    >
      <div className="modal-box">{children}</div>
    </dialog>
  );
}

/** Close button for dialog and sheet headers. */
export function CloseButton({ onClick, label = 'Close' }: { onClick: () => void; label?: string }) {
  return (
    <button type="button" className="icon-btn" aria-label={label} onClick={onClick}>
      <X size={16} strokeWidth={1.75} aria-hidden />
    </button>
  );
}

/* -------------------------------------------------------------------- menu */

export interface MenuItem {
  label: string;
  icon?: ReactNode;
  keys?: string[];
  onSelect: () => void;
  disabled?: boolean;
  title?: string;
  danger?: boolean;
  /** Keep the menu open after selecting (e.g. a confirm step). */
  keepOpen?: boolean;
  /** For a choice among several (theme): shown as a radio item. */
  checked?: boolean;
}

/**
 * A menu button: arrow keys move between items, Home/End jump, Escape and Tab close it,
 * and focus goes back to the button.
 */
export function Menu({
  label,
  trigger,
  items,
  footer,
  align = 'end',
  className,
  disabled,
  onOpenChange,
  tip,
}: {
  label: string;
  trigger: ReactNode;
  items: (MenuItem | 'sep')[];
  footer?: ReactNode;
  align?: 'start' | 'end';
  className?: string;
  disabled?: boolean;
  onOpenChange?: (open: boolean) => void;
  tip?: string;
}) {
  const [open, setOpenState] = useState(false);
  // Callers pass onOpenChange inline; a ref keeps setOpen stable so the open effect runs once per opening.
  const changed = useRef(onOpenChange);
  changed.current = onOpenChange;
  const setOpen = useCallback((o: boolean) => {
    setOpenState(o);
    changed.current?.(o);
  }, []);
  const wrap = useRef<HTMLDivElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const [up, setUp] = useState(false);
  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (!wrap.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDoc);
    const r = btn.current?.getBoundingClientRect();
    setUp(!!r && r.bottom > window.innerHeight * 0.62);
    const raf = requestAnimationFrame(() => wrap.current?.querySelector<HTMLElement>('[role^="menuitem"]:not([disabled])')?.focus());
    return () => {
      document.removeEventListener('mousedown', onDoc);
      cancelAnimationFrame(raf);
    };
  }, [open, setOpen]);
  // An item that changes under the focus (a confirmation timing out, an action disabling it)
  // can drop focus to the page; put it back on the menu so the keys keep working.
  useEffect(() => {
    if (!open || !wrap.current) return;
    const a = document.activeElement as HTMLElement | null;
    if (a && a !== document.body && wrap.current.contains(a) && !(a as HTMLButtonElement).disabled) return;
    if (a && a !== document.body && !wrap.current.contains(a)) return;
    wrap.current.querySelector<HTMLElement>('[role^="menuitem"]:not([disabled])')?.focus();
  });
  const onKey = (e: ReactKeyboardEvent) => {
    if (!open) return;
    const els = [...(wrap.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]:not([disabled])') ?? [])];
    const i = els.indexOf(document.activeElement as HTMLElement);
    if (e.key === 'ArrowDown') els[(i + 1) % els.length]?.focus();
    else if (e.key === 'ArrowUp') els[(i - 1 + els.length) % els.length]?.focus();
    else if (e.key === 'Home') els[0]?.focus();
    else if (e.key === 'End') els[els.length - 1]?.focus();
    else if (e.key === 'Escape') {
      setOpen(false);
      btn.current?.focus();
    } else if (e.key === 'Tab') setOpen(false);
    else return;
    e.preventDefault();
    e.stopPropagation();
  };
  const button = (
    <button
      ref={btn}
      type="button"
      className="icon-btn"
      aria-label={label}
      aria-haspopup="menu"
      aria-expanded={open}
      aria-controls={open ? menuId : undefined}
      disabled={disabled}
      onClick={() => setOpen(!open)}
      onKeyDown={(e) => {
        if (!open && e.key === 'ArrowDown') {
          e.preventDefault();
          setOpen(true);
        }
      }}
    >
      {trigger}
    </button>
  );
  return (
    <div className={`menu-wrap${className ? ' ' + className : ''}`} ref={wrap} onKeyDown={onKey}>
      {tip ? (
        <Tip label={tip} off={open}>
          {button}
        </Tip>
      ) : (
        button
      )}
      {open && (
        <div className={`menu ${align}${up ? ' up' : ''}`} role="menu" id={menuId} aria-label={label}>
          {items.map((it, i) =>
            it === 'sep' ? (
              <div key={i} className="menu-sep" role="separator" />
            ) : (
              <button
                // by position, not label: a confirm step that relabels or disables the item must not unmount the focused button
                key={i}
                type="button"
                role={it.checked === undefined ? 'menuitem' : 'menuitemradio'}
                aria-checked={it.checked}
                tabIndex={-1}
                className={it.danger ? 'danger' : undefined}
                disabled={it.disabled}
                title={it.title}
                onClick={(e) => {
                  if (!it.keepOpen) {
                    setOpen(false);
                    btn.current?.focus();
                  }
                  it.onSelect();
                  if (it.keepOpen) {
                    // the item may be replaced (a confirm step): keep focus on whatever is in its place
                    const all = [...(wrap.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]') ?? [])];
                    const at = all.indexOf(e.currentTarget);
                    requestAnimationFrame(() => wrap.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]')[at]?.focus());
                  }
                }}
              >
                {it.icon && <span className="menu-icon">{it.icon}</span>}
                <span className="menu-label">{it.label}</span>
                {it.keys && <Kbd keys={it.keys} />}
                {it.checked && <span className="menu-check" aria-hidden />}
              </button>
            ),
          )}
          {footer}
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------- brand */

/** Hamburger toggle for the navigation sidebar on narrow screens. */
export function MenuButton({ open, onClick }: { open: boolean; onClick: () => void }) {
  return (
    <button type="button" className="icon-btn menu-btn" aria-label={open ? 'Close menu' : 'Open menu'} aria-expanded={open} aria-controls="sidebar" onClick={onClick}>
      <MenuIcon size={18} strokeWidth={1.75} aria-hidden />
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

/** Mac shows ⌘, everything else Ctrl. */
export const MOD = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl';
