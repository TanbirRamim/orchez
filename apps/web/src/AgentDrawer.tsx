import { useEffect, useRef, useState } from 'react';
import { Info } from 'lucide-react';
import type { Agent, Run } from '@orchez/core/types';
import { bulletsToList, CARD_SECTIONS, setSection, toJobCard, type CardSectionKey } from '@orchez/core/prompt';
import { api } from './api.ts';
import type { Toast } from './hooks.ts';
import { Avatar, CloseButton, Kbd, Modal, MOD, useArmed } from './ui.tsx';

type Mode = 'plain' | 'advanced';

const PLAIN_LABELS: Record<CardSectionKey, { label: string; hint?: string }> = {
  summary: { label: 'In one sentence' },
  why: { label: 'Why the team needs this agent' },
  responsibilities: { label: 'Does', hint: 'One responsibility per line.' },
  rules: { label: 'Rules', hint: 'What it must and must not do. One per line.' },
  handoffs: { label: 'Hands off to', hint: 'Who gets its work, and when. One per line.' },
  doneWhen: { label: 'Done when', hint: 'How its work is checked. One condition per line.' },
};

function toLines(key: CardSectionKey, body: string): string {
  const isList = CARD_SECTIONS.find((s) => s.key === key)!.list;
  return isList ? bulletsToList(body).join('\n') : body;
}

function fromLines(key: CardSectionKey, text: string): string {
  const isList = CARD_SECTIONS.find((s) => s.key === key)!.list;
  if (!isList) return text.trim();
  const items = text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  return items.map((i) => (key === 'doneWhen' ? `- [ ] ${i}` : `- ${i}`)).join('\n');
}

/**
 * The job card editor, as a side sheet (a bottom sheet on phones). Plain and Full prompt
 * edit the SAME prompt string: plain fields rewrite one section each, the full prompt is
 * the whole text.
 */
export function AgentDrawer({ run, agent, onClose, refresh, toast }: { run: Run; agent: Agent; onClose: () => void; refresh: () => Promise<void> | void; toast: Toast }) {
  const [mode, setMode] = useState<Mode>('plain');
  // The card as it was when the drawer opened: saving fails if someone else changed it since.
  const [openedRev] = useState(agent.rev);
  const [draft, setDraft] = useState(agent.prompt);
  const [name, setName] = useState(agent.name);
  // Remount plain fields when the text changed in the full prompt, so they re-read it.
  const [plainKey, setPlainKey] = useState(0);
  const [busy, setBusy] = useState(false);
  const [confirmRemove, setConfirmRemove] = useArmed();
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dirty = draft !== agent.prompt || name.trim() !== agent.name;
  // A discard confirmation is for the edits it was shown for: new edits ask again.
  useEffect(() => setConfirmDiscard(false), [draft, name]);
  const canEdit = run.status !== 'failed';

  const switchMode = (m: Mode) => {
    if (m === 'plain') setPlainKey((k) => k + 1);
    setMode(m);
  };

  const save = async () => {
    if (!dirty || busy || !canEdit) return;
    setBusy(true);
    setError(null);
    try {
      const updated = await api.updateAgent(run.id, agent.id, {
        rev: openedRev,
        prompt: draft !== agent.prompt ? draft : undefined,
        name: name.trim() && name.trim() !== agent.name ? name.trim() : undefined,
      });
      // Close once the page shows the saved card: opened again right away, the sheet would
      // otherwise start from the old one, and its next save would be refused as changed elsewhere.
      await refresh();
      toast(agent.status === 'working' ? `Saved as rev ${updated.rev}. ${agent.name} uses it from the next turn.` : `Saved as rev ${updated.rev}.`, 'success');
      onClose();
    } catch (e) {
      // A toast would sit behind this modal sheet, so the error stays in it.
      setError((e as Error).message);
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!confirmRemove) return setConfirmRemove(true);
    setBusy(true);
    setError(null);
    try {
      await api.removeAgent(run.id, agent.id);
      refresh();
      toast(`${agent.name} left the team. Their open tasks moved to teammates.`);
      onClose();
    } catch (e) {
      setError((e as Error).message);
      setConfirmRemove(false);
      setBusy(false);
    }
  };

  // ⌘S / Ctrl+S saves wherever focus is while the sheet is open. A click on empty space in the
  // sheet focuses the <dialog> itself, outside any inner element, so the key is caught on the
  // document instead; it never falls through to the browser's "Save page".
  const saveRef = useRef(save);
  saveRef.current = save;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.isComposing) return;
      // Only while this sheet is the top dialog: not under a confirmation stacked on it.
      const open = document.querySelectorAll('dialog[open]');
      if (!open[open.length - 1]?.classList.contains('drawer')) return;
      // The physical S key only counts on layouts whose key isn't a Latin letter (Cyrillic, say):
      // on Dvorak that key is O.
      const key = e.key.toLowerCase();
      if (key !== 's' && !(e.code === 'KeyS' && !/^[a-z]$/.test(key))) return;
      // Held down, the key repeats: one save, and no repeat falls through to "Save page".
      e.preventDefault();
      if (e.repeat) return;
      saveRef.current();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  const card = toJobCard(draft);
  // Never lose edits silently: with unsaved changes, closing (button, Escape or a click
  // outside) takes a second, explicit step.
  const close = () => {
    if (dirty && !confirmDiscard) return setConfirmDiscard(true);
    onClose();
  };

  return (
    <Modal labelledBy="drawer-title" onClose={close} className="drawer" initialFocus="#drawer-title-btn">
      <div className="drawer-inner">
        <div className="drawer-head">
          <Avatar agent={agent} size="lg" />
          <div className="drawer-titles">
            <h2 id="drawer-title">
              {/* a quiet focus target, so the sheet opens without jumping into a field */}
              <span id="drawer-title-btn" tabIndex={-1}>
                {agent.name}
              </span>
            </h2>
            <div className="agent-sub">
              Job card · rev {agent.rev} · <span className="mono">.team/agents/{agent.id}.md</span>
            </div>
          </div>
          <CloseButton onClick={close} />
        </div>
        <div className="drawer-tabs">
          <div className="seg" role="tablist" aria-label="Editor view">
            <button type="button" className={mode === 'plain' ? 'on' : ''} onClick={() => switchMode('plain')} role="tab" aria-selected={mode === 'plain'} aria-controls="drawer-body">
              Plain
            </button>
            <button type="button" className={mode === 'advanced' ? 'on' : ''} onClick={() => switchMode('advanced')} role="tab" aria-selected={mode === 'advanced'} aria-controls="drawer-body">
              Full prompt
            </button>
          </div>
          {dirty && <span className="unsaved">Unsaved changes</span>}
        </div>
        <div className="drawer-body" id="drawer-body" role="tabpanel">
          {agent.status === 'working' && (
            <div className="notice blue">
              <Info size={14} aria-hidden /> {agent.name} is working right now. Changes apply from its next turn.
            </div>
          )}
          {mode === 'plain' ? (
            <div key={plainKey}>
              <div className="field">
                <label htmlFor="card-name">Name</label>
                <input id="card-name" className="input" value={name} disabled={!canEdit} onChange={(e) => setName(e.target.value)} />
              </div>
              {CARD_SECTIONS.map((s) => (
                <PlainField key={s.key} k={s.key} initial={toLines(s.key, card[s.key])} disabled={!canEdit} onChange={(text) => setDraft((d) => setSection(d, s.key, fromLines(s.key, text)))} />
              ))}
              {card.extraSections.length > 0 && <div className="notice">Also has: {card.extraSections.join(', ')}. Edit those in the full prompt.</div>}
            </div>
          ) : (
            <>
              <div className="notice">
                <Info size={14} aria-hidden /> This is the exact text {agent.name} receives as its instructions. Orchez adds a short, fixed section on how the team coordinates (the task board, messages and the report format).
              </div>
              <textarea className="textarea mono prompt-editor" value={draft} disabled={!canEdit} onChange={(e) => setDraft(e.target.value)} aria-label="Full prompt" spellCheck={false} />
            </>
          )}
        </div>
        {error && (
          <div className="notice red dialog-error" role="alert">
            {error}
          </div>
        )}
        <div className="drawer-foot">
          {canEdit && (
            <button type="button" className={`btn ${confirmRemove ? 'danger-solid' : 'ghost danger'}`} onClick={remove} disabled={busy}>
              {confirmRemove ? 'Click again to remove' : 'Remove from team'}
            </button>
          )}
          <span className="spacer" />
          {/* the × closes a clean card; this button only appears once there is something to drop */}
          {(dirty || !canEdit) && (
            <button type="button" className={`btn ghost${confirmDiscard ? ' danger' : ''}`} onClick={close}>
              {!dirty ? 'Close' : confirmDiscard ? 'Click again to discard' : 'Discard changes'}
            </button>
          )}
          {canEdit && (
            <button type="button" className="btn primary" onClick={save} disabled={!dirty || busy}>
              Save changes
              <Kbd keys={[MOD, 'S']} />
            </button>
          )}
        </div>
      </div>
    </Modal>
  );
}

function PlainField({ k, initial, onChange, disabled }: { k: CardSectionKey; initial: string; onChange: (text: string) => void; disabled: boolean }) {
  const [text, setText] = useState(initial);
  const meta = PLAIN_LABELS[k];
  const list = CARD_SECTIONS.find((s) => s.key === k)!.list;
  const id = `card-${k}`;
  return (
    <div className="field">
      <label htmlFor={id}>{meta.label}</label>
      {list ? (
        <textarea
          id={id}
          className="textarea"
          rows={Math.max(2, text.split('\n').length)}
          value={text}
          disabled={disabled}
          aria-describedby={meta.hint ? `${id}-hint` : undefined}
          onChange={(e) => {
            setText(e.target.value);
            onChange(e.target.value);
          }}
        />
      ) : (
        // one paragraph: it wraps like text, and Enter doesn't start a new line
        <textarea
          id={id}
          className="textarea one-line"
          rows={1}
          value={text}
          disabled={disabled}
          onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && e.preventDefault()}
          onChange={(e) => {
            const v = e.target.value.replace(/\s*\n\s*/g, ' ');
            setText(v);
            onChange(v);
          }}
        />
      )}
      {meta.hint && (
        <span className="hint" id={`${id}-hint`}>
          {meta.hint}
        </span>
      )}
    </div>
  );
}
