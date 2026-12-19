import type { Agent, Task } from './types.ts';
import type { TurnKind } from './protocol.ts';

export interface WorkPick {
  agent: Agent;
  task: Task;
  kind: TurnKind;
}

/**
 * Decide what each idle agent does next. Per agent, in order: review work waiting for
 * it, fix its own work that came back from review, then start its next ready task.
 * One task never goes to two agents in the same round.
 */
export function pickWork(tasks: Task[], agents: Agent[], busy: Set<string>): WorkPick[] {
  const done = new Set(tasks.filter((t) => t.status === 'done').map((t) => t.id));
  const picks: WorkPick[] = [];
  const taken = new Set<string>();
  for (const agent of agents) {
    if (agent.status === 'removed' || busy.has(agent.id)) continue;
    const open = tasks.filter((t) => !taken.has(t.id));
    const review = open.find((t) => t.status === 'review' && t.reviewer === agent.id);
    const fix = open.find((t) => t.status === 'changes' && t.assignee === agent.id);
    const work = open.find((t) => t.status === 'todo' && t.assignee === agent.id && t.dependsOn.every((d) => done.has(d)));
    const pick: WorkPick | null = review
      ? { agent, task: review, kind: 'review' }
      : fix
        ? { agent, task: fix, kind: 'fix' }
        : work
          ? { agent, task: work, kind: 'work' }
          : null;
    if (pick) {
      picks.push(pick);
      taken.add(pick.task.id);
    }
  }
  return picks;
}

/** When nothing can run, say why in words the user can act on. */
export function stallReason(tasks: Task[], agents: Agent[]): string {
  const active = new Set(agents.filter((a) => a.status !== 'removed').map((a) => a.id));
  const blocked = tasks.filter((t) => t.status === 'blocked');
  if (blocked.length) return `Waiting for you: ${blocked.map((t) => t.id).join(', ')} ${blocked.length === 1 ? 'is' : 'are'} blocked.`;
  const orphan = tasks.filter((t) => t.status !== 'done' && (!t.assignee || !active.has(t.assignee)));
  if (orphan.length) return `Waiting for you: ${orphan.map((t) => t.id).join(', ')} ${orphan.length === 1 ? 'has' : 'have'} no owner.`;
  const orphanReview = tasks.filter((t) => t.status === 'review' && (!t.reviewer || !active.has(t.reviewer)));
  if (orphanReview.length) return `Waiting for you: ${orphanReview.map((t) => t.id).join(', ')} ${orphanReview.length === 1 ? 'has' : 'have'} no reviewer.`;
  return 'Nothing can move right now. Check task dependencies.';
}
