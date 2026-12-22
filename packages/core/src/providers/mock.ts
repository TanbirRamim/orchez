import type { Provider, ProviderAvailability, ProviderRequest, ProviderResult } from './types.ts';
import { ProviderError } from './types.ts';
import type { TeamPlan } from '../types.ts';
import { cutAtWord } from '../prompt.ts';

export const PLANNER_MARKER = 'You design small teams of AI agents';

export interface MockOptions {
  /** Register several mocks side by side (e.g. a slow one). Default 'mock'. */
  id?: string;
  /** Delay per call, so the UI has something to watch. 0 in tests. */
  latencyMs?: number;
  /** Ask for changes on the first review of each task, to exercise the fix loop. Default true. */
  strictReview?: boolean;
  /** Throw on these call numbers (1-based) to exercise error handling. */
  failOnCalls?: number[];
  /** Report "in_progress" on the first work turn of these task ids. */
  slowTasks?: string[];
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((res, rej) => {
    if (!ms) return res();
    const onAbort = () => {
      clearTimeout(t);
      rej(new ProviderError('Stopped', 'mock'));
    };
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      res();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });

/** The goal's first sentence; if that is long, cut at a word and say so with an ellipsis. */
function shortTitle(goal: string): string {
  return cutAtWord(goal.split(/(?<=[.!?])\s|\n/)[0].replace(/[.!?]+$/, ''), 60);
}

/**
 * A fake model that follows the protocol exactly and deterministically. All unit and
 * integration tests run on it, so the engine can be tested for free and offline.
 */
export class MockProvider implements Provider {
  id = 'mock';
  label = 'Demo (no AI)';
  kind = 'chat' as const;
  billing = 'none' as const;
  defaultModel = 'mock-1';
  calls = 0;
  readonly requests: ProviderRequest[] = [];

  constructor(private opts: MockOptions = {}) {
    if (opts.id) this.id = opts.id;
  }

  async available(): Promise<ProviderAvailability> {
    return { ok: true, detail: 'Shows how a run works with stand-in files. No AI is used.' };
  }

  async run(req: ProviderRequest): Promise<ProviderResult> {
    this.calls++;
    this.requests.push(req);
    const n = this.calls;
    await sleep(this.opts.latencyMs ?? 0, req.signal);
    if (this.opts.failOnCalls?.includes(n)) throw new ProviderError(`mock failure on call ${n}`, this.id, true);
    if (req.system.includes(PLANNER_MARKER)) return { text: this.plan(req.prompt) };
    return { text: this.turn(req), usage: { inputTokens: req.prompt.length / 4, outputTokens: 50, costUsd: 0 } };
  }

  private plan(prompt: string): string {
    const size = Number(/about (\d+) agents/.exec(prompt)?.[1] ?? 3);
    const agents = [
      { id: 'builder', name: 'Builder', role: 'Builds the first working version.', why: 'Someone has to make the thing.' },
      { id: 'tester', name: 'Tester', role: 'Writes and runs checks against the build.', why: 'Catches what the builder missed.' },
      { id: 'reviewer', name: 'Reviewer', role: 'Reviews every finished task before it counts as done.', why: 'A second pair of eyes on every hand-off.' },
      { id: 'designer', name: 'Designer', role: 'Owns layout, colour and copy.', why: 'Keeps the result pleasant to use.' },
      { id: 'writer', name: 'Writer', role: 'Writes the README and in-app help.', why: 'People need to know how to use it.' },
    ].slice(0, Math.max(2, Math.min(5, size)));
    const ids = agents.map((a) => a.id);
    const reviewer = ids.includes('reviewer') ? 'reviewer' : ids[ids.length - 1];
    // Nobody reviews their own work: the reviewer's own tasks go to the builder.
    const reviewerOf = (assignee: string) => (assignee === reviewer ? ids.find((id) => id !== assignee)! : reviewer);
    const nameOf = (id: string) => agents.find((a) => a.id === id)!.name;
    const goal = /"""\n([\s\S]*?)\n"""/.exec(prompt)?.[1]?.trim() ?? 'Demo job';
    const plan: TeamPlan = {
      title: shortTitle(goal),
      agents: agents.map((a) => ({
        ...a,
        responsibilities: [`Do the ${a.name.toLowerCase()} part of the job.`],
        rules: ['Keep changes small.', 'Say what you changed in your report.'],
        handoffs: [`Tell ${nameOf(reviewerOf(a.id))} when a task is ready for review.`],
        reviewCriteria: ['The task description is fully covered.'],
      })),
      tasks: [
        { title: 'Build the first version', description: 'Create the main file.', assignee: 'builder', reviewer: reviewerOf('builder') },
        ...(ids.includes('tester')
          ? [{ title: 'Add checks', description: 'Write a checklist of things to verify.', assignee: 'tester', reviewer: reviewerOf('tester'), dependsOn: [1] }]
          : []),
        ...(ids.includes('designer') ? [{ title: 'Polish the look', description: 'Improve layout.', assignee: 'designer', reviewer: reviewerOf('designer'), dependsOn: [1] }] : []),
        ...(ids.includes('writer') ? [{ title: 'Write the README', description: 'Explain usage.', assignee: 'writer', reviewer: reviewerOf('writer'), dependsOn: [1] }] : []),
      ],
    };
    plan.tasks.push({
      title: 'Final check',
      description: 'Confirm everything fits together.',
      assignee: reviewer,
      reviewer: null,
      check: true,
      dependsOn: plan.tasks.map((_, i) => i + 1),
    });
    return 'Here is the team.\n```json\n' + JSON.stringify(plan, null, 2) + '\n```';
  }

  private turn(req: ProviderRequest): string {
    const head = /## Your turn: (REVIEW |FIX )?(T\d+)/.exec(req.prompt);
    const me = /Remember: you are .*? \(`([^`]+)`\)/.exec(req.prompt)?.[1] ?? 'agent';
    const taskId = head?.[2] ?? 'T0';
    const kind = head?.[1]?.trim().toLowerCase() ?? 'work';
    const title = /Title: (.*)/.exec(req.prompt)?.[1] ?? taskId;
    const path = `work/${taskId}.md`;
    req.onActivity?.({ kind: 'text', summary: `Looking at ${taskId}` });

    if (kind === 'review') {
      const current = new RegExp(`<current path="${path}">([\\s\\S]*?)</current>`).exec(req.prompt)?.[1] ?? '';
      const approve = (this.opts.strictReview ?? true) === false || current.includes('Revised after review');
      const report = {
        status: 'done',
        summary: approve ? `${taskId} looks good.` : `${taskId} needs one more pass.`,
        review: approve ? { verdict: 'approve', notes: '' } : { verdict: 'changes', notes: 'Add a short summary line at the end.' },
        verified: { method: 'read', how: `Read ${path}.` },
      };
      return `Reviewed ${path}.\n<report>\n${JSON.stringify(report)}\n</report>`;
    }

    if (kind === 'work' && this.opts.slowTasks?.includes(taskId) && !req.prompt.includes('Your notes from your last turn')) {
      return `Started.\n<file path="${path}">\n# ${title}\n\nIn progress by ${me}.\n</file>\n<report>{"status":"in_progress","summary":"Halfway there."}</report>`;
    }

    const body =
      kind === 'fix'
        ? `# ${title}\n\nWritten by ${me}.\n\nRevised after review.\n`
        : `# ${title}\n\nWritten by ${me}.\n`;
    const report = {
      status: 'done',
      summary: kind === 'fix' ? `Applied the review notes on ${taskId}.` : `Wrote a first draft in ${path}.`,
      messages: kind === 'work' ? [{ to: 'all', body: `${taskId} is ready for review.` }] : [],
      // a check task says what it found: here, always that it passed
      ...(/This is a check task/.test(req.prompt) ? { review: { verdict: 'approve', notes: '' } } : {}),
    };
    req.onActivity?.({ kind: 'tool', summary: `Wrote ${path}` });
    return `Done.\n<file path="${path}">\n${body}</file>\n<report>\n${JSON.stringify(report)}\n</report>`;
  }
}
