import { useState } from 'react';
import { CircleX, UserPlus } from 'lucide-react';
import type { Agent, RunSnapshot } from '@orchez/core/types';
import { toJobCard } from '@orchez/core/prompt';
import { api } from './api.ts';
import type { Toast } from './hooks.ts';
import { Avatar, CloseButton, EmptyState, Modal, Spinner } from './ui.tsx';
import { AgentDrawer } from './AgentDrawer.tsx';

export function TeamView({
  snap,
  refresh,
  toast,
  adding,
  setAdding,
  dialogOnly,
  onReplan,
}: {
  snap: RunSnapshot;
  refresh: () => Promise<void> | void;
  toast: Toast;
  adding: boolean;
  setAdding: (a: boolean) => void;
  /** Only the "Add an agent" dialog (opened from the command menu on another tab). */
  dialogOnly?: boolean;
  /** Plans the same job again after planning failed. */
  onReplan?: () => void;
}) {
  const [open, setOpen] = useState<string | null>(null);
  const { run, agents, tasks } = snap;
  const selected = agents.find((a) => a.id === open) ?? null;
  const dialog = adding && <AddAgentDialog runId={run.id} onClose={() => setAdding(false)} refresh={refresh} toast={toast} />;
  if (dialogOnly) return <>{dialog}</>;

  if (run.status === 'planning') {
    return (
      <EmptyState icon={<Spinner label="Planning" />} title="Planning the team">
        The planner is reading the job and drafting a team with a job card for each agent.
      </EmptyState>
    );
  }
  if (agents.length === 0) {
    if (run.status === 'failed')
      return (
        <div className="failed-note" role="group" aria-labelledby="failed-title">
          <CircleX size={16} className="failed-icon" aria-hidden />
          <div>
            <h2 id="failed-title">Planning didn’t finish</h2>
            {run.statusNote && <p className="failed-reason">{run.statusNote}</p>}
            <p>There is no team yet. Fix the cause, then plan again: the job and its settings are kept.</p>
            {onReplan && (
              <div className="failed-actions">
                <button type="button" className="btn primary" onClick={onReplan}>
                  Plan again
                </button>
                <a className="btn" href="#/new">
                  New job
                </a>
              </div>
            )}
          </div>
        </div>
      );
    return (
      <EmptyState
        icon={<UserPlus size={20} strokeWidth={1.75} />}
        title="No team yet"
        action={
          <button type="button" className="btn" onClick={() => setAdding(true)}>
            Add an agent
          </button>
        }
      >
        Add an agent to get started.
        {dialog}
      </EmptyState>
    );
  }

  return (
    <>
      <h2 className="visually-hidden">The team</h2>
      <ul className="team-grid" aria-label="The team">
        {agents.map((a) => (
          <li key={a.id}>
            <AgentCard agent={a} openTasks={tasks.filter((t) => t.assignee === a.id && t.status !== 'done').length} onOpen={() => setOpen(a.id)} title={tasks.find((t) => t.id === a.currentTaskId)?.title} finished={['done', 'stopped'].includes(run.status)} />
          </li>
        ))}
      </ul>
      {selected && <AgentDrawer run={run} agent={selected} onClose={() => setOpen(null)} refresh={refresh} toast={toast} />}
      {dialog}
    </>
  );
}

/**
 * A card that opens the agent's job card. The name is the button; it stretches over the whole
 * card for the pointer, so the card's other text stays readable text for screen readers.
 */
function AgentCard({ agent, openTasks, onOpen, title, finished }: { agent: Agent; openTasks: number; onOpen: () => void; title?: string; finished: boolean }) {
  const card = toJobCard(agent.prompt);
  const working = agent.status === 'working';
  return (
    <article className={`card agent-card${working ? ' working' : ''}`}>
      <div className="agent-head">
        <Avatar agent={agent} size="lg" />
        <div className="agent-titles">
          <h3 className="agent-name">
            <button type="button" className="stretch" onClick={onOpen} aria-haspopup="dialog">
              {agent.name}
            </button>
          </h3>
          <div className="agent-sub">
            <span className="mono">{agent.id}</span> · rev {agent.rev}
          </div>
        </div>
      </div>
      <p className="agent-role">{card.summary || agent.role}</p>
      <div className="agent-foot">
        {working ? (
          <>
            <span className="dot blue live" aria-hidden />
            <span className="now">
              <span className="mono">{agent.currentTaskId}</span> {title}
            </span>
          </>
        ) : (
          <>
            {!finished && (
              <>
                <span className="dot" aria-hidden />
                <span>Idle</span>
              </>
            )}
            {openTasks > 0 && (
              <>
                <span className="sep" aria-hidden>
                  ·
                </span>
                <span>
                  {openTasks} open task{openTasks === 1 ? '' : 's'}
                </span>
              </>
            )}
            <span className="spacer" />
            <span className="num" title="Turns used">
              {agent.turns} turn{agent.turns === 1 ? '' : 's'}
            </span>
          </>
        )}
      </div>
    </article>
  );
}

function AddAgentDialog({ runId, onClose, refresh, toast }: { runId: string; onClose: () => void; refresh: () => void; toast: Toast }) {
  const [name, setName] = useState('');
  const [role, setRole] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    if (!name.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.addAgent(runId, { name: name.trim(), role: role.trim() || undefined });
      refresh();
      toast(`${name.trim()} joined the team. Give them a task on the board.`, 'success');
      onClose();
    } catch (e) {
      // A toast would sit behind this modal, so the error stays in it.
      setError((e as Error).message);
      setBusy(false);
    }
  };
  return (
    <Modal labelledBy="add-agent-title" onClose={onClose} className="form-dialog">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
      >
        <div className="dialog-head">
          <h2 id="add-agent-title">Add an agent</h2>
          <CloseButton onClick={onClose} />
        </div>
        <div className="dialog-body">
          <div className="field">
            <label htmlFor="ag-name">Name</label>
            <input id="ag-name" className="input" autoFocus value={name} onChange={(e) => (setName(e.target.value), setError(null))} placeholder="Sound Designer" />
          </div>
          <div className="field">
            <label htmlFor="ag-role">In one sentence, what do they do?</label>
            <input id="ag-role" className="input" value={role} onChange={(e) => (setRole(e.target.value), setError(null))} placeholder="Adds sound effects for moves and wins." aria-describedby="ag-role-hint" />
            <span className="hint" id="ag-role-hint">
              You can edit the full job card afterwards.
            </span>
          </div>
          {error && (
            <div className="notice red dialog-error" role="alert">
              {error}
            </div>
          )}
        </div>
        <div className="dialog-actions">
          <button type="button" className="btn ghost" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn primary" disabled={!name.trim() || busy}>
            Add to team
          </button>
        </div>
      </form>
    </Modal>
  );
}
