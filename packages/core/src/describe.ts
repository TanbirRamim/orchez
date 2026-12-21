import type { Agent, RunEvent } from './types.ts';

// Browser-safe: no Node imports. Turns raw events into one-line, human sentences for the
// activity feed (web) and the terminal (CLI).

export type Tone = 'neutral' | 'progress' | 'success' | 'warning' | 'danger' | 'user';

export interface DescribedEvent {
  seq: number;
  at: number;
  who: string | null;
  text: string;
  tone: Tone;
  taskId: string | null;
  /** Low-signal lines (tool calls, merges) that a compact view may hide. */
  minor: boolean;
}

const s = (v: unknown) => (typeof v === 'string' ? v : v == null ? '' : String(v));

export function describeEvent(e: RunEvent, agents: Pick<Agent, 'id' | 'name'>[] = []): DescribedEvent | null {
  const name = (id: string | null | undefined) =>
    !id ? null : id === 'user' ? 'You' : id === 'planner' ? 'Planner' : (agents.find((a) => a.id === id)?.name ?? id);
  const d = e.data;
  const base = { seq: e.seq, at: e.createdAt, who: name(e.agentId), taskId: e.taskId, minor: false };
  const task = e.taskId ? ` ${e.taskId}` : '';
  switch (e.type) {
    case 'run.created':
      return { ...base, who: null, text: 'Run created', tone: 'neutral' };
    case 'run.planned':
      return { ...base, who: 'Planner', text: `Proposed a team of ${d.agents} with ${d.tasks} tasks${d.fallback ? ' (fallback team)' : ''}`, tone: 'success' };
    case 'run.status': {
      const st = s(d.status);
      const by = d.by === 'user' ? ' by you' : '';
      const map: Record<string, [string, Tone]> = {
        running: [d.note ? s(d.note) : 'Run started', 'progress'],
        paused: [d.note ? `Paused: ${s(d.note)}` : `Paused${by}`, 'warning'],
        stopped: [d.reason === 'budget' ? 'Stopped: turn budget used up' : `Stopped${by}`, 'warning'],
        done:
          d.tested === false
            ? ['Every task is done, but nobody ran the work or opened the page', 'warning']
            : Number(d.notes) > 0
              ? [`Every task is done, with ${d.notes} note${d.notes === 1 ? '' : 's'} to read`, 'warning']
              : ['Every task is done', 'success'],
        draft: ['Team ready for review', 'neutral'],
        planning: ['Planning the team again', 'progress'],
        failed: [`Failed: ${s(d.note)}`, 'danger'],
      };
      const [text, tone] = map[st] ?? [`Status: ${st}`, 'neutral'];
      return { ...base, who: null, text, tone };
    }
    case 'run.updated':
      return { ...base, who: null, text: 'Run settings changed', tone: 'neutral', minor: true };
    case 'run.recovered':
      return { ...base, who: null, text: 'Picked the run back up after a restart', tone: 'warning' };
    case 'run.warning':
      return { ...base, text: s(d.message), tone: 'warning' };
    case 'toolchain.ready': {
      const pythons = Array.isArray(d.pythons) ? (d.pythons as { version: string }[]).map((p) => p.version) : [];
      const tools = Array.isArray(d.tools) ? (d.tools as string[]) : [];
      const notes = Array.isArray(d.notes) ? d.notes.length : 0;
      if (!pythons.length) return { ...base, who: null, text: notes ? `Couldn't prepare the project's Python versions: ${s((d.notes as unknown[])[0])}` : 'No Python versions to prepare', tone: 'warning' };
      const list = pythons.length > 2 ? `${pythons[0]}–${pythons[pythons.length - 1]}` : pythons.join(' and ');
      return { ...base, who: null, text: `Prepared Python ${list}${tools.length ? ` and ${tools.join(', ')}` : ''} for the team${notes ? ` (${notes} note${notes === 1 ? '' : 's'})` : ''}`, tone: notes ? 'warning' : 'neutral', minor: !notes };
    }
    case 'run.handback':
      return { ...base, text: `Handed the work back as the branch ${s(d.branch)} in your project (${d.files} changed file${d.files === 1 ? '' : 's'})`, tone: 'success' };
    case 'agent.added':
      return { ...base, text: d.by === 'user' ? 'Joined the team (added by you)' : `Joined the team: ${s(d.role)}`, tone: 'neutral', minor: d.by !== 'user' };
    case 'agent.updated':
      return { ...base, text: `Job card edited (rev ${d.rev})${d.appliesAt === 'next turn' ? ', applies from the next turn' : ''}`, tone: 'user' };
    case 'agent.removed':
      return { ...base, text: `Left the team${Array.isArray(d.moved) && d.moved.length ? `; tasks moved: ${d.moved.join(', ')}` : ''}`, tone: 'warning' };
    case 'turn.start': {
      const verb = d.kind === 'review' ? 'Reviewing' : d.kind === 'fix' ? 'Fixing' : 'Working on';
      return { ...base, text: `${verb}${task}: ${s(d.title)}`, tone: 'progress' };
    }
    case 'turn.activity':
      return { ...base, text: s(d.summary), tone: 'neutral', minor: d.kind !== 'status' };
    case 'turn.end': {
      const how = verifiedLabel(d.verified);
      if (d.kind === 'review') {
        if (!d.verdict) return { ...base, text: `Reviewed${task} without a clear verdict; will look again`, tone: 'neutral' };
        const ok = d.verdict === 'approve';
        const head = `${ok ? 'Approved' : 'Asked for changes on'}${task}`;
        return { ...base, text: `${head}${how}${more(head, d.summary)}`, tone: ok ? 'success' : 'warning' };
      }
      const st = s(d.status);
      const head = st === 'done' ? `Finished${task}` : st === 'blocked' ? `Blocked on${task}` : `Paused work on${task}`;
      return { ...base, text: `${head}${st === 'done' ? how : ''}${more(head, d.summary)}`, tone: st === 'done' ? 'success' : st === 'blocked' ? 'danger' : 'neutral' };
    }
    case 'turn.error':
      return { ...base, text: d.aborted ? `Interrupted${task}` : `Problem${task}: ${s(d.message)}`, tone: d.aborted ? 'warning' : 'danger' };
    case 'task.created':
      return { ...base, who: name(s(d.by) || null) ?? (d.by ? s(d.by) : null), text: `New task${task}: ${s(d.title)}`, tone: 'neutral', minor: !d.by };
    case 'task.updated':
      if (typeof d.coveredBy === 'string') return { ...base, who: null, text: `${e.taskId} skipped: ${d.coveredBy}’s review already ran the work on this exact code`, tone: 'success' };
      return { ...base, who: null, text: `${e.taskId} is now ${s(d.status)}${d.reason ? ` (${s(d.reason)})` : ''}`, tone: 'neutral', minor: true };
    case 'message': {
      // Something the team asks of the person stands out: it needs them.
      if (d.to === 'user' && d.from !== 'user') return { ...base, who: name(s(d.from)), text: `to you: ${s(d.body)}`, tone: 'warning' };
      const to = d.to === 'all' ? 'everyone' : name(s(d.to)) ?? s(d.to);
      return { ...base, who: name(s(d.from)), text: `to ${to}: ${s(d.body)}`, tone: d.from === 'user' ? 'user' : 'neutral' };
    }
    case 'git.merged':
      return { ...base, text: `Merged ${Array.isArray(d.files) ? d.files.length : 0} file(s) into the shared result`, tone: 'neutral', minor: true };
    case 'suite.baseline':
      return d.outcome === 'error'
        ? { ...base, who: 'Orchez', text: `Could not run \`${s(d.command)}\` on the starting commit: ${s(d.why)}`, tone: 'warning' }
        : { ...base, who: 'Orchez', text: `Ran \`${s(d.command)}\` on the starting commit: ${countsLine(d.counts)}${d.outcome === 'failed' ? ' (already failing before this run)' : ''}`, tone: 'neutral' };
    case 'suite.run':
      return { ...base, text: `${d.by === 'orchez' ? 'Orchez ran' : 'Ran'} \`${s(d.command)}\` on ${d.by === 'orchez' ? 'the handed-over commit' : 'commit'} ${s(d.commit).slice(0, 7)}: ${d.outcome === 'error' ? `it did not run (${s(d.why)})` : countsLine(d.counts)}`, tone: 'neutral', minor: true };
    case 'git.conflict':
      return { ...base, text: `Merge conflict in ${Array.isArray(d.files) ? d.files.join(', ') : ''}`, tone: 'warning' };
    default:
      return null;
  }
}

/** ": summary", unless the summary only says the line again ("Finished T1: Finished T1."). */
function more(head: string, summary: unknown): string {
  const text = s(summary).trim();
  const bare = (v: string) => v.toLowerCase().replace(/[\s.!]+$/, '');
  return !text || bare(text) === bare(head) ? '' : `: ${text}`;
}

/** How a check was done, for the feed: " (ran it)", " (looked at the page)", " (read only)". */
export function verifiedLabel(v: unknown): string {
  const m = v && typeof v === 'object' ? (v as { method?: unknown }).method : null;
  return m === 'executed' ? ' (ran it)' : m === 'rendered' ? ' (looked at the page)' : m === 'read' ? ' (read only)' : '';
}

/** "9 passed, 1 failed" from a recorded suite run's counts. */
function countsLine(c: unknown): string {
  if (!c || typeof c !== 'object') return 'no counts printed';
  const k = c as { passed?: number | null; failed?: number; errors?: number; skipped?: number };
  const parts = [typeof k.passed === 'number' ? `${k.passed} passed` : '', k.failed ? `${k.failed} failed` : '', k.errors ? `${k.errors} error${k.errors === 1 ? '' : 's'}` : '', k.skipped ? `${k.skipped} skipped` : ''].filter(Boolean);
  return parts.join(', ') || 'no tests';
}
