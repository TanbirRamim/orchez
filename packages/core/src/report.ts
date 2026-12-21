import type { Store } from './store.ts';
import type { RunEvent, Task } from './types.ts';
import type { VerifyMethod } from './protocol.ts';

/**
 * The finish: what the team checked and how, what nobody checked, and what it asks of the
 * person. Built from the run's events, so it is the same in the app, the CLI and the API,
 * and it can't say more than the agents' turns actually did.
 */

export interface CheckedTask {
  taskId: string;
  title: string;
  /** Who checked it: the reviewer who approved it, or the owner of a check task. */
  by: string | null;
  method: VerifyMethod;
  how: string;
  /** False when the agent didn't say how it checked, so it counts as reading only. */
  stated: boolean;
  /** Why a stronger claim was not believed, if it wasn't. */
  downgraded: string | null;
}

export interface RunReport {
  /** At least one check ran the work or looked at the page. */
  tested: boolean;
  /** Tasks whose check ran the work or opened the page. */
  verified: CheckedTask[];
  /** Done tasks that were only read, or that nobody checked at all. */
  notVerified: (Omit<CheckedTask, 'method'> & { method: VerifyMethod | 'none' })[];
  /** The questions the team still has for the person, one per task. Answered ones are gone. */
  requests: { from: string; taskId: string | null; body: string; at: number }[];
}

const STRONG = new Set<VerifyMethod>(['executed', 'rendered']);


/** The check that counts for a task: the review that approved it, or a check task's own report. */
function checkOf(task: Task, events: RunEvent[]): RunEvent | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.taskId !== task.id) continue;
    if (e.data.kind === 'review' && e.data.verdict === 'approve') return e;
    if (task.kind === 'check' && e.data.kind !== 'review' && e.data.status === 'done') return e;
  }
  return null;
}

export function runReport(store: Store, runId: string): RunReport {
  const tasks = store.getTasks(runId);
  // Only turn ends matter, and the app asks again after every event, so read only those.
  const events = store.eventsOfType(runId, 'turn.end');
  const verified: RunReport['verified'] = [];
  const notVerified: RunReport['notVerified'] = [];
  for (const t of tasks) {
    if (t.status !== 'done') continue;
    const e = checkOf(t, events);
    const v = (e?.data.verified ?? null) as { method?: VerifyMethod; how?: string; stated?: boolean; downgraded?: string } | null;
    const base = { taskId: t.id, title: t.title, by: e?.agentId ?? null, how: v?.how ?? '', stated: !!v?.stated, downgraded: v?.downgraded ?? null };
    if (v?.method && STRONG.has(v.method)) verified.push({ ...base, method: v.method });
    // Approved before 0.2.0 recorded methods, or marked done by hand: nobody said how.
    else notVerified.push({ ...base, method: e ? (v?.method ?? 'read') : 'none' });
  }
  const requests = openQuestions(tasks);
  return { tested: verified.length > 0, verified, notVerified, requests };
}

/** The questions still waiting for the person: asked on a task and not answered yet. */
export function openQuestions(tasks: Task[]): RunReport['requests'] {
  // A blocked task without a recorded question (blocked before questions were recorded, or for
  // another reason) still needs the person: its note says what for.
  return tasks
    .filter((t) => t.status !== 'done' && (t.question || (t.status === 'blocked' && t.note)))
    .map((t) => ({ from: t.assignee ?? 'team', taskId: t.id, body: (t.question ?? t.note)!, at: t.updatedAt }));
}

/** The status note of a finished run. */
export function doneNote(report: Pick<RunReport, 'tested' | 'notVerified'>): string {
  if (!report.tested) return 'Every task is done, but nobody ran the work or opened the page. Try it yourself before you rely on it.';
  if (report.notVerified.length) return `Every task is done. Some work was run or opened; ${report.notVerified.length} task${report.notVerified.length === 1 ? ' was' : 's were'} only read.`;
  return 'Every task is done, and the checks ran the work or opened the page.';
}
