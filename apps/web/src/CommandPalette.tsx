import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { CornerDownLeft, Search } from 'lucide-react';
import { keysOf, score, useCommandList, type Command } from './commands.tsx';
import { Kbd, Modal, MOD } from './ui.tsx';

const ORDER: Command['group'][] = ['Run', 'Navigation', 'Runs', 'View', 'Help'];

/**
 * ⌘K: every command the app has right now, filtered as you type. A combobox over a
 * listbox: the focus stays in the field, arrows move the active option, Enter runs it.
 */
export function CommandPalette({ onClose }: { onClose: () => void }) {
  const all = useCommandList();
  const [q, setQ] = useState('');
  const [active, setActive] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const id = useId();

  const items = useMemo(() => {
    const usable = all.filter((c) => c.palette !== false && !c.disabled);
    if (!q.trim()) return ORDER.flatMap((g) => usable.filter((c) => c.group === g));
    return usable
      .map((c) => ({ c, s: score(q, `${c.label} ${c.keywords ?? ''}`) }))
      .filter((x): x is { c: Command; s: number } => x.s !== null)
      .sort((a, b) => a.s - b.s || ORDER.indexOf(a.c.group) - ORDER.indexOf(b.c.group))
      .map((x) => x.c);
  }, [all, q]);

  useEffect(() => setActive(0), [q]);
  useEffect(() => {
    list.current?.querySelector(`[data-index="${active}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  const run = (c: Command | undefined) => {
    if (!c) return;
    onClose();
    // after the dialog has closed and given focus back
    window.setTimeout(c.run, 0);
  };

  // Group headings only when not searching; a search is one ranked list.
  let last: string | null = null;
  return (
    <Modal label="Command menu" onClose={onClose} className="palette" initialFocus="input">
      <div className="palette-field">
        <Search size={16} strokeWidth={1.75} aria-hidden />
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Type a command or search runs…"
          role="combobox"
          aria-expanded="true"
          aria-controls={`${id}-list`}
          aria-activedescendant={items[active] ? `${id}-${active}` : undefined}
          aria-autocomplete="list"
          aria-label="Search commands"
          spellCheck={false}
          autoComplete="off"
          onKeyDown={(e) => {
            // keys that confirm or cancel an input method's composition belong to it
            if (e.nativeEvent.isComposing) return;
            if (e.key === 'ArrowDown') setActive((a) => Math.min(items.length - 1, a + 1));
            else if (e.key === 'ArrowUp') setActive((a) => Math.max(0, a - 1));
            else if (e.key === 'Home' && e.metaKey) setActive(0);
            else if (e.key === 'Enter') run(items[active]);
            else if (e.key.toLowerCase() === 'k' && (e.metaKey || e.ctrlKey)) onClose();
            else return;
            e.preventDefault();
          }}
        />
        <kbd className="palette-esc">Esc</kbd>
        {/* touch screens have no Escape key and, full screen, no backdrop to tap */}
        <button type="button" className="palette-cancel" onClick={onClose}>
          Cancel
        </button>
      </div>
      <div className="palette-list" id={`${id}-list`} role="listbox" aria-label="Commands" ref={list}>
        {items.length === 0 && <div className="palette-empty">No commands match “{q}”.</div>}
        {items.map((c, i) => {
          const head = !q.trim() && c.group !== last ? c.group : null;
          last = c.group;
          return (
            <div key={c.id} role="presentation">
              {head && (
                <div className="palette-group" role="presentation">
                  {head}
                </div>
              )}
              <div
                id={`${id}-${i}`}
                data-index={i}
                role="option"
                aria-selected={i === active}
                className={`palette-item${i === active ? ' active' : ''}`}
                onMouseMove={() => i !== active && setActive(i)}
                onClick={() => run(c)}
              >
                <span className="palette-icon">{c.icon}</span>
                <span className="palette-label">{c.label}</span>
                {c.hint && <span className="palette-hint">{c.hint}</span>}
                {c.hotkey && <Kbd keys={keysOf(c.hotkey, MOD)} />}
              </div>
            </div>
          );
        })}
      </div>
      <div className="palette-foot" aria-hidden>
        <span>
          <Kbd keys={['↑', '↓']} /> to move
        </span>
        <span>
          <kbd>
            <CornerDownLeft size={11} strokeWidth={2} />
          </kbd>{' '}
          to run
        </span>
        <span className="spacer" />
        <span>
          <Kbd keys={['?']} /> all shortcuts
        </span>
      </div>
    </Modal>
  );
}

/** The shortcut sheet (?): every hotkey, grouped, plus the keys that work everywhere. */
export function ShortcutSheet({ onClose }: { onClose: () => void }) {
  const all = useCommandList();
  const fixed: { label: string; keys: string[]; group: string }[] = [
    { label: 'Open the command menu', keys: [MOD, 'K'], group: 'General' },
    { label: 'Show keyboard shortcuts', keys: ['?'], group: 'General' },
    { label: 'Close a dialog, menu or panel', keys: ['Esc'], group: 'General' },
    { label: 'Propose a team (in the job box)', keys: [MOD, '↵'], group: 'General' },
    { label: 'Send a message (in the message box)', keys: ['↵'], group: 'General' },
  ];
  const seen = new Set<string>();
  const bound = all
    .filter((c) => c.hotkey && !['mod+k', '?'].includes(c.hotkey))
    .filter((c) => (seen.has(c.hotkey!) ? false : (seen.add(c.hotkey!), true)))
    .map((c) => ({ label: c.label, keys: keysOf(c.hotkey!, MOD), group: c.group === 'Runs' ? 'Navigation' : c.group }));
  const rows = [...fixed, ...bound];
  const groups = [...new Set(rows.map((r) => r.group))];
  return (
    <Modal labelledBy="shortcuts-title" onClose={onClose} className="sheet-dialog shortcuts">
      <div className="dialog-head">
        <h2 id="shortcuts-title">Keyboard shortcuts</h2>
        <button type="button" className="btn ghost sm" onClick={onClose}>
          Close
        </button>
      </div>
      <div className="shortcuts-body" tabIndex={0} role="region" aria-label="All shortcuts">
        {groups.map((g) => (
          <section key={g} className="shortcut-group" aria-label={g}>
            <h3>{g}</h3>
            <dl>
              {rows
                .filter((r) => r.group === g)
                .map((r) => (
                  <div key={r.label} className="shortcut-row">
                    <dt>{r.label}</dt>
                    <dd>
                      <Kbd keys={r.keys} readable />
                    </dd>
                  </div>
                ))}
            </dl>
          </section>
        ))}
        <p className="shortcuts-note">Single-key shortcuts don't fire while you're typing in a field.</p>
      </div>
    </Modal>
  );
}
