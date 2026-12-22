import type { Store } from './store.ts';

/** What a run used, from its events: planning plus every agent turn. */
export interface RunUsage {
  /**
   * The cost the providers reported, in US dollars, or null when none did. For a subscription
   * CLI it is the API-equivalent price, not what the person pays.
   */
  costUsd: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  /** The planning call(s). */
  planning: { costUsd: number | null; inputTokens: number | null; outputTokens: number | null; ms: number | null };
  turns: number;
  /** Time spent in agent turns, added up (turns in parallel each count). */
  turnMs: number;
  /** Per agent, in the order they first worked. */
  agents: { agentId: string; turns: number; costUsd: number | null; ms: number }[];
}

type Usage = { costUsd?: unknown; inputTokens?: unknown; outputTokens?: unknown } | null | undefined;

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const add = (a: number | null, b: number | null) => (b === null ? a : (a ?? 0) + b);

export function runUsage(store: Store, runId: string): RunUsage {
  const out: RunUsage = {
    costUsd: null,
    inputTokens: null,
    outputTokens: null,
    planning: { costUsd: null, inputTokens: null, outputTokens: null, ms: null },
    turns: 0,
    turnMs: 0,
    agents: [],
  };
  const agents = new Map<string, RunUsage['agents'][number]>();
  let planStart: number | null = null;
  let after = 0;
  for (;;) {
    const batch = store.eventsAfter(runId, after, 2000);
    for (const e of batch) {
      after = e.seq;
      if (e.type === 'run.created' || (e.type === 'run.status' && e.data.status === 'planning')) planStart = e.createdAt;
      // Planning that failed after the planner answered: what it used is in the failed status.
      const failedPlanning = e.type === 'run.status' && e.data.status === 'failed' && planStart !== null && !!e.data.usage;
      if (e.type === 'run.planned' || failedPlanning) {
        const u = e.data.usage as Usage;
        out.planning.costUsd = add(out.planning.costUsd, num(u?.costUsd));
        out.planning.inputTokens = add(out.planning.inputTokens, num(u?.inputTokens));
        out.planning.outputTokens = add(out.planning.outputTokens, num(u?.outputTokens));
        if (planStart !== null) out.planning.ms = (out.planning.ms ?? 0) + (e.createdAt - planStart);
        planStart = null;
      }
      if (e.type === 'turn.end') {
        const u = e.data.usage as Usage;
        out.turns++;
        const ms = num(e.data.ms) ?? 0;
        out.turnMs += ms;
        const id = e.agentId ?? '?';
        const a = agents.get(id) ?? { agentId: id, turns: 0, costUsd: null, ms: 0 };
        a.turns++;
        a.ms += ms;
        a.costUsd = add(a.costUsd, num(u?.costUsd));
        agents.set(id, a);
        out.costUsd = add(out.costUsd, num(u?.costUsd));
        out.inputTokens = add(out.inputTokens, num(u?.inputTokens));
        out.outputTokens = add(out.outputTokens, num(u?.outputTokens));
      }
    }
    if (batch.length < 2000) break;
  }
  out.costUsd = add(out.costUsd, out.planning.costUsd);
  out.inputTokens = add(out.inputTokens, out.planning.inputTokens);
  out.outputTokens = add(out.outputTokens, out.planning.outputTokens);
  out.agents = [...agents.values()];
  return out;
}
