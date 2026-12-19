import { useEffect, useRef, useState } from 'react';
import type { Agent, Run } from '@orchez/core/types';
import { bulletsToList, CARD_SECTIONS, setSection, toJobCard, type CardSectionKey } from '@orchez/core/prompt';
import { api } from './api.ts';
import { Avatar } from './ui.tsx';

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
  const items = text.split('\n').map((l) => l.trim()).filter(Boolean);
  return items.map((i) => (key === 'doneWhen' ? `- [ ] ${i}` : `- ${i}`)).join('\n');
}

/**
 * The job card editor. Plain and Advanced edit the SAME prompt string: plain fields
 * rewrite one section each, advanced edits the whole text.
 */
export function AgentDrawer({ run, agent, onClose, refresh, toast }: { run: Run; agent: Agent; onClose: () => void; refresh: () => void; toast: (m: string) => void }) {
  const [mode, setMode] = useState<Mode>('plain');
  // The card as it was when the drawer opened: saving fails if someone else changed it since.
  const [openedRev] = useState(agent.rev);
  const [draft, setDraft] = useState(agent.prompt);
  const [name, setName] = useState(agent.name);
  // Remount plain fields when the text changed in advanced mode, so they re-read it.
  const [plainKey, setPlainKey] = useState(0);
  const [busy, setBusy] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const dirty = draft !== agent.prompt || name.trim() !== agent.name;
  const canEdit = run.status !== 'failed';

  // Escape closes; with unsaved edits the first Escape asks, the second discards.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (dirty && !confirmDiscard) setConfirmDiscard(true);
      else onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [dirty, confirmDiscard, onClose]);
  // Move focus into the drawer when it opens, so keyboard users land in it.
  const panel = useRef<HTMLElement>(null);
  useEffect(() => {
    panel.current?.focus();
  }, []);

  const switchMode = (m: Mode) => {
    if (m === 'plain') setPlainKey((k) => k + 1);
    setMode(m);
  };

  const save = async () => {
    setBusy(true);
    try {
      const updated = await api.updateAgent(run.id, agent.id, {
        rev: openedRev,
        prompt: draft !== agent.prompt ? draft : undefined,
        name: name.trim() && name.trim() !== agent.name ? name.trim() : undefined,
      });
      refresh();
      toast(agent.status === 'working' ? `Saved as rev ${updated.rev}. ${agent.name} uses it from the next turn.` : `Saved as rev ${updated.rev}.`);
      onClose();
    } catch (e) {
      toast((e as Error).message);
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!confirmRemove) return setConfirmRemove(true);
    setBusy(true);
    try {
      await api.removeAgent(run.id, agent.id);
      refresh();
      toast(`${agent.name} left the team. Their open tasks moved to teammates.`);
      onClose();
    } catch (e) {
      toast((e as Error).message);
      setBusy(false);
    }
  };

  const card = toJobCard(draft);
  // Never lose edits silently: with unsaved changes, closing takes a second, explicit click.
  const close = () => {
    if (dirty && !confirmDiscard) return setConfirmDiscard(true);
    onClose();
  };

  return (
    <>
      <div className="scrim" onClick={close} />
      <aside className="drawer" role="dialog" aria-modal="true" aria-label={`${agent.name}'s job card`} ref={panel} tabIndex={-1}>
        <div className="drawer-head">
          <Avatar agent={agent} size="lg" />
          <div style={{ flex: 1 }}>
            <div className="agent-name">{agent.name}'s job card</div>
            <div className="agent-sub">
              rev {agent.rev} · saved in .team/agents/{agent.id}.md
            </div>
          </div>
          <div className="seg" role="tablist" aria-label="Editor view">
            <button className={mode === 'plain' ? 'on' : ''} onClick={() => switchMode('plain')} role="tab" aria-selected={mode === 'plain'}>
              Plain
            </button>
            <button className={mode === 'advanced' ? 'on' : ''} onClick={() => switchMode('advanced')} role="tab" aria-selected={mode === 'advanced'}>
              Full prompt
            </button>
          </div>
        </div>
        <div className="drawer-body">
          {agent.status === 'working' && <div className="notice blue">{agent.name} is working right now. Changes apply from its next turn.</div>}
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
                This is the exact text {agent.name} receives as its instructions. Orchez adds a short, fixed section on how the team coordinates (the task board, messages and the report format).
              </div>
              <textarea className="textarea mono" style={{ minHeight: '60vh' }} value={draft} disabled={!canEdit} onChange={(e) => setDraft(e.target.value)} aria-label="Full prompt" spellCheck={false} />
            </>
          )}
        </div>
        <div className="drawer-foot">
          {canEdit && (
            <button className="btn ghost danger" onClick={remove} disabled={busy}>
              {confirmRemove ? 'Click again to remove' : 'Remove from team'}
            </button>
          )}
          <span className="spacer" />
          <button className={`btn ghost${confirmDiscard ? ' danger' : ''}`} onClick={close}>
            {!dirty ? 'Close' : confirmDiscard ? 'Click again to discard' : 'Discard changes'}
          </button>
          {canEdit && (
            <button className="btn primary" onClick={save} disabled={!dirty || busy}>
              Save changes
            </button>
          )}
        </div>
      </aside>
    </>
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
          onChange={(e) => {
            setText(e.target.value);
            onChange(e.target.value);
          }}
        />
      ) : (
        <input
          id={id}
          className="input"
          value={text}
          disabled={disabled}
          onChange={(e) => {
            setText(e.target.value);
            onChange(e.target.value);
          }}
        />
      )}
      {meta.hint && <span className="hint">{meta.hint}</span>}
    </div>
  );
}
