import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

/**
 * Every action the app offers from the keyboard lives here once: the command palette lists
 * them, the shortcut sheet shows their keys, and one window listener runs their hotkeys.
 * Screens register what they can do right now (the run screen adds Start, Pause, the tabs).
 */
export interface Command {
  id: string;
  label: string;
  group: 'Navigation' | 'Run' | 'Runs' | 'View' | 'Help';
  icon?: ReactNode;
  /** A single key ("c", "1", "]", "?") or a modifier chord ("mod+k", "mod+enter"). */
  hotkey?: string;
  /** Extra words the palette matches on. */
  keywords?: string;
  /** Shown next to the label in the palette (e.g. a run's status). */
  hint?: string;
  run: () => void;
  disabled?: boolean;
  /** Listed in the palette (default) or only bound as a hotkey. */
  palette?: boolean;
}

interface Registry {
  list: () => Command[];
  set: (source: string, commands: Command[]) => void;
  remove: (source: string) => void;
}

const Ctx = createContext<Registry | null>(null);
const VersionCtx = createContext(0);

export function isEditable(el: EventTarget | null) {
  if (!(el instanceof HTMLElement)) return false;
  if (el.isContentEditable) return true;
  if (el instanceof HTMLInputElement) return !['checkbox', 'radio', 'button', 'submit', 'reset'].includes(el.type);
  return el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement;
}

/** "mod+k" → ["⌘", "K"]; "c" → ["C"]; "]" → ["]"]. */
export function keysOf(hotkey: string, mod: string): string[] {
  return hotkey.split('+').map((k) => (k === 'mod' ? mod : k === 'shift' ? '⇧' : k === 'enter' ? '↵' : k === 'escape' ? 'Esc' : k.length === 1 ? k.toUpperCase() : k));
}

export function matches(hotkey: string, e: KeyboardEvent) {
  const parts = hotkey.toLowerCase().split('+');
  const key = parts[parts.length - 1];
  const mod = parts.includes('mod');
  if (mod !== (e.metaKey || e.ctrlKey)) return false;
  const k = e.key.toLowerCase();
  // Alt is refused, except where a layout needs it to type the key at all
  // (] is Option+6 or Option+9 on German and Nordic Macs).
  if (e.altKey && /^[a-z0-9]$/.test(key)) return false;
  return k === key || (key === 'enter' && k === 'enter');
}

export function CommandsProvider({ children }: { children: ReactNode }) {
  const sources = useRef(new Map<string, Command[]>());
  const [version, setVersion] = useState(0);
  const set = useCallback((source: string, commands: Command[]) => {
    sources.current.set(source, commands);
    setVersion((v) => v + 1);
  }, []);
  const remove = useCallback((source: string) => {
    sources.current.delete(source);
    setVersion((v) => v + 1);
  }, []);
  const list = useCallback(() => [...sources.current.values()].flat(), []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return;
      const typing = isEditable(e.target);
      // While a dialog is open only its own keys apply. ⌘K is still kept from the browser
      // (Chrome and Firefox would jump to their search bar); the palette closes itself on it.
      if (document.querySelector('dialog[open]')) {
        if (e.key.toLowerCase() === 'k' && (e.metaKey || e.ctrlKey)) e.preventDefault();
        return;
      }
      // An open dropdown menu or popover owns plain keys too (arrows, letters, Escape).
      const popup = !!document.querySelector('[role=menu], .budget-pop');
      for (const c of list()) {
        if (!c.hotkey || c.disabled) continue;
        const chord = c.hotkey.includes('mod+');
        if ((typing || popup) && !chord) continue;
        if (!matches(c.hotkey, e)) continue;
        // single keys never fire with Ctrl/Meta held, so browser shortcuts keep working
        if (!chord && (e.metaKey || e.ctrlKey)) continue;
        e.preventDefault();
        c.run();
        return;
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [list]);

  // Two contexts: the registry itself never changes, so registering doesn't re-render the
  // screens that register; only the palette and the shortcut sheet follow the version.
  const value = useMemo(() => ({ list, set, remove }), [list, set, remove]);
  return (
    <Ctx.Provider value={value}>
      <VersionCtx.Provider value={version}>{children}</VersionCtx.Provider>
    </Ctx.Provider>
  );
}

/** Register this screen's commands while it is mounted; re-registers when `deps` change. */
export function useCommands(source: string, make: () => Command[], deps: unknown[]) {
  const reg = useContext(Ctx);
  useEffect(() => {
    reg?.set(source, make());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reg, source, ...deps]);
  useEffect(() => () => reg?.remove(source), [reg, source]);
}

export function useCommandList() {
  const reg = useContext(Ctx);
  const version = useContext(VersionCtx);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => reg?.list() ?? [], [reg, version]);
}

/** Subsequence match with a small bonus for word starts and runs. Lower is better; null = no match. */
export function score(query: string, text: string): number | null {
  const q = query.toLowerCase().trim();
  if (!q) return 0;
  const t = text.toLowerCase();
  const direct = t.indexOf(q);
  if (direct >= 0) return direct === 0 || t[direct - 1] === ' ' ? direct * 0.1 : 10 + direct;
  let ti = 0;
  let cost = 100;
  for (const ch of q) {
    if (ch === ' ') continue;
    const at = t.indexOf(ch, ti);
    if (at < 0) return null;
    cost += at - ti;
    ti = at + 1;
  }
  return cost;
}
