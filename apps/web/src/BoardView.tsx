import { useState } from 'react';
import type { Agent, RunSnapshot, Task, TaskStatus } from '@orchez/core/types';
import { api } from './api.ts';
import { Avatar, TASK_LABEL, useEscape } from './ui.tsx';

const COLUMNS: { title: string; statuses: TaskStatus[]; tone: string }[] = [
  { title: 'To do', statuses: ['todo'], tone: '' },
  { title: 'Working', statuses: ['doing', 'changes'], tone: 'blue' },
  { title: 'In review', statuses: ['review'], tone: 'amber' },
  { title: 'Done', statuses: ['done'], tone: 'green' },
];

export function BoardView({ snap, refresh, toast }: { snap: RunSnapshot; refresh: () => void; toast: (m: string) => void }) {
  const { run, tasks, agents } = snap;
  const [adding, setAdding] = useState(false);
  const blocked = tasks.filter((t) => t.status === 'blocked');
  const byId = (id: string | null) => agents.find((a) => a.id === id) ?? null;

  if (run.status === 'planning') return <div className="empty">Tasks appear here once the team is planned.</div>;

  const move = async (t: Task, status: TaskStatus, message: string) => {
    try {
      await api.updateTask(run.id, t.id, { status });
      refresh();
      toast(message);
    } catch (e) {
      toast((e as Error).message);
    }
  };
  const resumeHint = run.status === 'paused' ? ' Resume the run to continue.' : '';

  return (
    <>
      <div className="section-title">
        <span style={{ flex: 1 }}>Shared task board</span>
        {run.status !== 'failed' && (
          <button className="btn" onClick={() => setAdding(true)}>
            Add task
          </button>
        )}
      </div>
      {blocked.length > 0 && (
        // Blocked tasks get their own full-width row instead of a fifth column: this is the
        // moment the user is needed, so it must never be squeezed or cut off.
        <section className="needs-you" aria-label="Needs you">
          <div className="col-head">
            <span className="dot red" />
            Needs you
            <span className="n">{blocked.length}</span>
          </div>
          <div className="needs-you-list">
            {blocked.map((t) => (
              <TaskCard
                key={t.id}
                task={t}
                assignee={byId(t.assignee)}
                reviewer={byId(t.reviewer)}
                onRetry={() => move(t, 'todo', `${t.id} is back in the queue.${resumeHint}`)}
                onAccept={() => move(t, 'done', `${t.id} marked done by you.${resumeHint}`)}
              />
            ))}
          </div>
        </section>
      )}
      <div className="board">
        {COLUMNS.map((col) => {
          const items = tasks.filter((t) => col.statuses.includes(t.status));
          return (
            <div key={col.title} className="board-col">
              <div className="col-head">
                <span className={`dot ${col.tone}`} />
                {col.title}
                <span className="n">{items.length}</span>
              </div>
              <div className="col">
                {items.length === 0 && <div className="col-empty">Nothing here</div>}
                {items.map((t) => (
                  <TaskCard key={t.id} task={t} assignee={byId(t.assignee)} reviewer={byId(t.reviewer)} />
                ))}
              </div>
            </div>
          );
        })}
      </div>
      {adding && <AddTaskDialog runId={run.id} agents={agents} onClose={() => setAdding(false)} refresh={refresh} toast={toast} />}
    </>
  );
}

function TaskCard({
  task,
  assignee,
  reviewer,
  onRetry,
  onAccept,
}: {
  task: Task;
  assignee: Agent | null;
  reviewer: Agent | null;
  onRetry?: () => void;
  onAccept?: () => void;
}) {
  const showNote = task.note && ['changes', 'blocked', 'review'].includes(task.status);
  return (
    <div className="card task">
      <div className="task-top">
        <span>{task.id}</span>
        {task.status === 'changes' && <span className="pill amber">{TASK_LABEL.changes}</span>}
        {task.attempts > 0 && !['changes', 'blocked', 'done'].includes(task.status) && <span className="pill">Round {task.attempts + 1}</span>}
        {task.dependsOn.length > 0 && task.status === 'todo' && <span title="Waits for these tasks">after {task.dependsOn.join(', ')}</span>}
      </div>
      <div className="task-title">{task.title}</div>
      {showNote && <div className="task-note">{task.note}</div>}
      <div className="task-people">
        <Avatar agent={assignee} />
        <span>{assignee?.name ?? 'No owner'}</span>
        {reviewer && (
          <>
            <span className="arrow">→</span>
            <Avatar agent={reviewer} />
            <span>{reviewer.name}</span>
          </>
        )}
      </div>
      {task.status === 'blocked' && (
        <div className="task-actions">
          <button className="btn" onClick={onRetry} title="Put it back in the queue for its owner">
            Try again
          </button>
          <button className="btn ghost" onClick={onAccept} title="You checked it yourself: count it as done">
            Mark done
          </button>
        </div>
      )}
    </div>
  );
}

function AddTaskDialog({ runId, agents, onClose, refresh, toast }: { runId: string; agents: Agent[]; onClose: () => void; refresh: () => void; toast: (m: string) => void }) {
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [assignee, setAssignee] = useState(agents[0]?.id ?? '');
  const [reviewer, setReviewer] = useState('');
  useEscape(onClose);
  const save = async () => {
    if (!title.trim()) return;
    try {
      await api.addTask(runId, { title: title.trim(), description: description.trim(), assignee: assignee || null, reviewer: reviewer && reviewer !== assignee ? reviewer : null });
      refresh();
      onClose();
    } catch (e) {
      toast((e as Error).message);
    }
  };
  return (
    <>
      <div className="scrim" onClick={onClose} />
      <div className="dialog" role="dialog" aria-label="Add a task">
        <h2>Add a task</h2>
        <div className="field">
          <label htmlFor="t-title">Task</label>
          <input id="t-title" className="input" autoFocus value={title} onChange={(e) => setTitle(e.target.value)} />
        </div>
        <div className="field">
          <label htmlFor="t-desc">Details</label>
          <textarea id="t-desc" className="textarea" value={description} onChange={(e) => setDescription(e.target.value)} />
        </div>
        <div className="field">
          <label htmlFor="t-who">Owner</label>
          <select id="t-who" className="select" value={assignee} onChange={(e) => setAssignee(e.target.value)}>
            {agents.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor="t-rev">Reviewer</label>
          <select id="t-rev" className="select" value={reviewer} onChange={(e) => setReviewer(e.target.value)}>
            <option value="">No review</option>
            {agents
              .filter((a) => a.id !== assignee)
              .map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
          </select>
        </div>
        <div className="dialog-actions">
          <button className="btn ghost" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" disabled={!title.trim()} onClick={save}>
            Add task
          </button>
        </div>
      </div>
    </>
  );
}
