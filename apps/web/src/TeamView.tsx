import { useState } from 'react';
import type { Agent, RunSnapshot } from '@orchez/core/types';
import { toJobCard } from '@orchez/core/prompt';
import { api } from './api.ts';
import { Avatar, useEscape } from './ui.tsx';
import { AgentDrawer } from './AgentDrawer.tsx';

export function TeamView({ snap, providerLabel, refresh, toast }: { snap: RunSnapshot; providerLabel: string; refresh: () => void; toast: (m: string) => void }) {
  const [open, setOpen] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const { run, agents, tasks } = snap;
  const editable = !['planning', 'failed'].includes(run.status);
  const selected = agents.find((a) => a.id === open) ?? null;

  if (run.status === 'planning') {
    return <div className="empty">The planner is drafting a team for this job.</div>;
  }

  return (
    <>
      <div className="section-title">Working with {providerLabel}</div>
      <div className="team-grid">
        {agents.map((a) => (
          <AgentCard key={a.id} agent={a} openTasks={tasks.filter((t) => t.assignee === a.id && t.status !== 'done').length} onOpen={() => setOpen(a.id)} title={tasks.find((t) => t.id === a.currentTaskId)?.title} />
        ))}
        {editable && (
          <button className="add-card" onClick={() => setAdding(true)}>
            + Add an agent
          </button>
        )}
      </div>
      {selected && <AgentDrawer run={run} agent={selected} onClose={() => setOpen(null)} refresh={refresh} toast={toast} />}
      {adding && <AddAgentDialog runId={run.id} onClose={() => setAdding(false)} refresh={refresh} toast={toast} />}
    </>
  );
}

function AgentCard({ agent, openTasks, onOpen, title }: { agent: Agent; openTasks: number; onOpen: () => void; title?: string }) {
  const card = toJobCard(agent.prompt);
  const working = agent.status === 'working';
  return (
    <button className={`card agent-card${working ? ' working' : ''}`} onClick={onOpen} aria-label={`Open ${agent.name}'s job card`}>
      <div className="agent-head">
        <Avatar agent={agent} size="lg" />
        <div>
          <div className="agent-name">{agent.name}</div>
          <div className="agent-sub">
            {agent.id} · rev {agent.rev}
          </div>
        </div>
      </div>
      <p className="agent-role">{card.summary || agent.role}</p>
      {card.why && <p className="agent-why">{card.why}</p>}
      <div className="agent-foot">
        {working ? (
          <>
            <span className="dot blue live" />
            <span className="now">
              {agent.currentTaskId}: {title}
            </span>
          </>
        ) : (
          <>
            <span className="dot" />
            Idle · {openTasks} open task{openTasks === 1 ? '' : 's'} · {agent.turns} turn{agent.turns === 1 ? '' : 's'}
          </>
        )}
      </div>
    </button>
  );
}

function AddAgentDialog({ runId, onClose, refresh, toast }: { runId: string; onClose: () => void; refresh: () => void; toast: (m: string) => void }) {
  const [name, setName] = useState('');
  const [role, setRole] = useState('');
  const [busy, setBusy] = useState(false);
  useEscape(onClose);
  const save = async () => {
    if (!name.trim()) return;
    setBusy(true);
    try {
      await api.addAgent(runId, { name: name.trim(), role: role.trim() || undefined });
      refresh();
      toast(`${name.trim()} joined the team. Give them a task on the board.`);
      onClose();
    } catch (e) {
      toast((e as Error).message);
      setBusy(false);
    }
  };
  return (
    <>
      <div className="scrim" onClick={onClose} />
      <div className="dialog" role="dialog" aria-label="Add an agent">
        <h2>Add an agent</h2>
        <div className="field">
          <label htmlFor="ag-name">Name</label>
          <input id="ag-name" className="input" autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Sound Designer" />
        </div>
        <div className="field">
          <label htmlFor="ag-role">In one sentence, what do they do?</label>
          <input id="ag-role" className="input" value={role} onChange={(e) => setRole(e.target.value)} placeholder="Adds sound effects for moves and wins." onKeyDown={(e) => e.key === 'Enter' && save()} />
          <span className="hint">You can edit the full job card afterwards.</span>
        </div>
        <div className="dialog-actions">
          <button className="btn ghost" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" disabled={!name.trim() || busy} onClick={save}>
            Add to team
          </button>
        </div>
      </div>
    </>
  );
}
