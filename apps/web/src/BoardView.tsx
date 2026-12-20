import { useState } from 'react';
import { SquareKanban } from 'lucide-react';
import type { Agent, RunSnapshot, Task, TaskStatus } from '@orchez/core/types';
import { api } from './api.ts';
import type { Toast } from './hooks.ts';
import { Avatar, CloseButton, EmptyState, Modal, Spinner, TASK_LABEL, TaskStatusIcon } from './ui.tsx';

const COLUMNS: { title: string; statuses: TaskStatus[]; icon: TaskStatus }[] = [
  { title: 'To do', statuses: ['todo'], icon: 'todo' },
  { title: 'Working', statuses: ['doing', 'changes'], icon: 'doing' },
  { title: 'In review', statuses: ['review'], icon: 'review' },
  { title: 'Done', statuses: ['done'], icon: 'done' },
];

export function BoardView({
  snap,
  refresh,
  toast,
  adding,
  setAdding,
  dialogOnly,
}: {
  snap: RunSnapshot;
  refresh: () => void;
  toast: Toast;
  adding: boolean;
  setAdding: (a: boolean) => void;
  dialogOnly?: boolean;
}) {
  const { run, tasks, agents } = snap;
  // Needs you: blocked tasks, and any task with a question still open (one asked on a turn that
  // went back for a merge conflict waits there too, with somewhere to answer it).
  const blocked = tasks.filter((t) => t.status === 'blocked' || (t.question && t.status !== 'done'));
  const byId = (id: string | null) => agents.find((a) => a.id === id) ?? null;
  const dialog = adding && <AddTaskDialog runId={run.id} agents={agents} onClose={() => setAdding(false)} refresh={refresh} toast={toast} />;
  if (dialogOnly) return <>{dialog}</>;

  if (run.status === 'planning')
    return (
      <EmptyState icon={<Spinner label="Planning" />} title="Planning the tasks">
        Tasks appear here once the team is planned.
      </EmptyState>
    );
  if (tasks.length === 0)
    return (
      <EmptyState icon={<SquareKanban size={20} strokeWidth={1.75} />} title="No tasks yet" action={run.status !== 'failed' ? <button className="btn" onClick={() => setAdding(true)}>Add task</button> : undefined}>
        {run.status === 'failed' ? 'Planning didn’t finish, so there are no tasks.' : 'Add a task and give it to an agent.'}
        {dialog}
      </EmptyState>
    );

  const move = async (t: Task, status: TaskStatus, message: string, failed?: string): Promise<boolean> => {
    try {
      await api.updateTask(run.id, t.id, { status });
      refresh();
      toast(message, 'success');
      return true;
    } catch (e) {
      toast(failed ?? (e as Error).message, 'error');
      return false;
    }
  };
  const resumeHint = run.status === 'paused' ? ' Resume the run to continue.' : '';

  return (
    <>
      <h2 className="visually-hidden">Task board</h2>
      {blocked.length > 0 && (
        // Blocked tasks get their own full-width row instead of a fifth column: this is the
        // moment the person is needed, so it must never be squeezed or cut off.
        <section className="needs-you" aria-labelledby="needs-you-title">
          <div className="col-head">
            <TaskStatusIcon status="blocked" />
            <h3 id="needs-you-title">Needs you</h3>
            <span className="n">{blocked.length}</span>
          </div>
          <ul className="needs-you-list">
            {blocked.map((t) => (
              <li key={t.id}>
                <AskRow
                  task={t}
                  assignee={byId(t.assignee)}
                  reviewer={byId(t.reviewer)}
                  onAnswer={async (text) => {
                    // One call: the answer is recorded on the task (so the reviewer and the final
                    // check see it too), sent to the owner, and the task goes back in their queue.
                    try {
                      await api.answer(run.id, t.id, text);
                    } catch (e) {
                      toast((e as Error).message, 'error');
                      return false;
                    }
                    refresh();
                    toast(`Answer recorded. ${t.id} is back with ${byId(t.assignee)?.name ?? 'the team'}.${resumeHint}`, 'success');
                    return true;
                  }}
                  onRetry={() => move(t, 'todo', `${t.id} is back in the queue.${resumeHint}`)}
                  onAccept={() => move(t, 'done', `${t.id} marked done by you.${resumeHint}`)}
                />
              </li>
            ))}
          </ul>
        </section>
      )}
      <div className="board" role="region" aria-label="Task board" tabIndex={0}>
        {COLUMNS.map((col) => {
          const items = tasks.filter((t) => col.statuses.includes(t.status));
          const id = `col-${col.icon}`;
          return (
            <section key={col.title} className="board-col" aria-labelledby={id}>
              <div className="col-head">
                <TaskStatusIcon status={col.icon} />
                <h3 id={id}>{col.title}</h3>
                <span className="n">{items.length}</span>
              </div>
              <ul className="col">
                {items.length === 0 && <li className="col-empty">Nothing here</li>}
                {items.map((t) => (
                  <li key={t.id}>
                    <TaskCard task={t} assignee={byId(t.assignee)} reviewer={byId(t.reviewer)} />
                  </li>
                ))}
              </ul>
            </section>
          );
        })}
      </div>
      {dialog}
    </>
  );
}

function People({ assignee, reviewer }: { assignee: Agent | null; reviewer: Agent | null }) {
  const label = `${assignee?.name ?? 'No owner'}${reviewer ? `, reviewed by ${reviewer.name}` : ''}`;
  return (
    <span className="people" title={label}>
      <span className="visually-hidden">{label}</span>
      <span className="people-names" aria-hidden>
        {assignee?.name ?? 'No owner'}
      </span>
      <Avatar agent={assignee} size="xs" />
      {reviewer && <Avatar agent={reviewer} size="xs" />}
    </span>
  );
}

function TaskCard({ task, assignee, reviewer }: { task: Task; assignee: Agent | null; reviewer: Agent | null }) {
  const showNote = task.note && ['changes', 'review'].includes(task.status);
  const pills = (
    <>
      {task.status === 'changes' && <span className="pill amber">{TASK_LABEL.changes}</span>}
      {task.kind === 'check' && <span className="pill">Check</span>}
      {task.attempts > 0 && !['changes', 'blocked', 'done'].includes(task.status) && <span className="pill">Round {task.attempts + 1}</span>}
    </>
  );
  return (
    <article className={`card task s-${task.status}`} aria-label={`${task.id}: ${task.title}`}>
      <div className="task-top">
        <span className="task-id">{task.id}</span>
        <h4 className="task-title">{task.title}</h4>
      </div>
      {showNote && (
        <p className="task-note" title={task.note ?? undefined}>
          {task.note}
        </p>
      )}
      <div className="task-meta">
        <span className="pills">
          {pills}
          {task.dependsOn.length > 0 && task.status === 'todo' && (
            <span className="task-after" title="Waits for these tasks">
              after {task.dependsOn.join(', ')}
            </span>
          )}
        </span>
        <People assignee={assignee} reviewer={reviewer} />
      </div>
    </article>
  );
}

/** A blocked task, said as the question it is, with a reply box: answering sends it to the owner and puts the task back in their queue. */
function AskRow({
  task,
  assignee,
  reviewer,
  onAnswer,
  onRetry,
  onAccept,
}: {
  task: Task;
  assignee: Agent | null;
  reviewer: Agent | null;
  onAnswer: (text: string) => Promise<boolean>;
  onRetry: () => Promise<boolean>;
  onAccept: () => Promise<boolean>;
}) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const guard = (fn: () => Promise<unknown>) => async () => {
    if (busy) return;
    setBusy(true);
    try {
      await fn();
    } finally {
      setBusy(false);
    }
  };
  const id = `ask-${task.id}`;
  return (
    <article className="card task s-blocked ask-row" aria-label={`${task.id}: ${task.title}`}>
      <div className="task-top ask-top">
        <span className="task-id">{task.id}</span>
        <h4 className="task-title">{task.title}</h4>
        <People assignee={assignee} reviewer={reviewer} />
      </div>
      {/* The open question is the ask; the note adds the agent's context when it says something else. */}
      {task.question && <p className="task-note ask-question">{task.question}</p>}
      {task.note && !(task.question && task.note.includes(task.question)) && <p className="task-note">{task.note}</p>}
      <div className="ask-actions">
        <form
          className="ask-form"
          onSubmit={async (e) => {
            e.preventDefault();
            if (!text.trim() || busy) return;
            setBusy(true);
            if (await onAnswer(text.trim())) setText('');
            setBusy(false);
          }}
        >
          <label className="visually-hidden" htmlFor={id}>
            Answer for {assignee?.name ?? 'the team'}
          </label>
          <input id={id} className="input" placeholder={`Answer ${assignee?.name ?? 'the team'}`} value={text} onChange={(e) => setText(e.target.value)} autoComplete="off" />
          <button type="submit" className="btn primary" disabled={!text.trim() || busy}>
            Answer
          </button>
        </form>
        {task.status === 'blocked' && (
          <button className="btn ghost" onClick={guard(onRetry)} disabled={busy} title="Put it back in the queue for its owner, without an answer">
            Try again
          </button>
        )}
        <button className="btn ghost" onClick={guard(onAccept)} disabled={busy} title="You checked it yourself: count it as done">
          Mark done
        </button>
      </div>
    </article>
  );
}

function AddTaskDialog({ runId, agents, onClose, refresh, toast }: { runId: string; agents: Agent[]; onClose: () => void; refresh: () => void; toast: Toast }) {
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [assignee, setAssignee] = useState(agents[0]?.id ?? '');
  const [reviewer, setReviewer] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    if (!title.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.addTask(runId, { title: title.trim(), description: description.trim(), assignee: assignee || null, reviewer: reviewer && reviewer !== assignee ? reviewer : null });
      refresh();
      toast('Task added', 'success');
      onClose();
    } catch (e) {
      // A toast would sit behind this modal, so the error stays in it.
      setError((e as Error).message);
      setBusy(false);
    }
  };
  return (
    <Modal labelledBy="add-task-title" onClose={onClose} className="form-dialog">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            save();
          }
        }}
      >
        <div className="dialog-head">
          <h2 id="add-task-title">Add a task</h2>
          <CloseButton onClick={onClose} />
        </div>
        <div className="dialog-body">
          <div className="field">
            <label htmlFor="t-title">Task</label>
            <input id="t-title" className="input" autoFocus value={title} onChange={(e) => (setTitle(e.target.value), setError(null))} placeholder="Add a dark mode toggle" />
          </div>
          <div className="field">
            <label htmlFor="t-desc">Details</label>
            <textarea id="t-desc" className="textarea" rows={4} value={description} onChange={(e) => (setDescription(e.target.value), setError(null))} placeholder="What done looks like, in a sentence or two." />
          </div>
          <div className="field-row">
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
          </div>
        </div>
        {error && (
          <div className="notice red dialog-error" role="alert">
            {error}
          </div>
        )}
        <div className="dialog-actions">
          <button type="button" className="btn ghost" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn primary" disabled={!title.trim() || busy}>
            Add task
          </button>
        </div>
      </form>
    </Modal>
  );
}
