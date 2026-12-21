import type { AgentBlueprint, TaskBlueprint, TeamPlan } from './types.ts';
import type { Provider, ProviderUsage } from './providers/types.ts';
import { PLANNER_MARKER } from './providers/mock.ts';
import { parseLooseJson } from './protocol.ts';
import { slugify } from './prompt.ts';
import { plannerAbilities, type TeamAbilities } from './abilities.ts';

export interface PlanOptions {
  teamSize?: number;
  /** The run's turn budget: the planner sizes the plan to fit it. */
  maxTurns?: number;
  /** What the agents can and can't do in this run; the planner writes duties only within it. */
  abilities?: TeamAbilities;
  model?: string | null;
  /**
   * The person's project, as Orchez read it (`projectOverview`), when the run works in one. The
   * planner can't open files, so this is all it sees of the code.
   */
  project?: string | null;
  signal?: AbortSignal;
  onActivity?: (summary: string) => void;
}

export interface PlanResult {
  plan: TeamPlan;
  warnings: string[];
  /** True when the provider's answer was unusable and we fell back to a generic team. */
  fallback: boolean;
  /** What the planning calls used, added up over both tries. Null when the provider doesn't say. */
  usage: ProviderUsage | null;
}

/** What planning used before it failed, when a call had answered first (see planTeam). */
export function planUsageOf(err: unknown): ProviderUsage | null {
  const u = (err as { planUsage?: ProviderUsage } | null)?.planUsage;
  return u && typeof u === 'object' ? u : null;
}

/** Add up usage from several calls; a figure stays unknown only if no call reported it. */
export function addUsage(a: ProviderUsage | null, b: ProviderUsage | null | undefined): ProviderUsage | null {
  if (!b) return a;
  if (!a) return { ...b };
  const sum = (x?: number, y?: number) => (x === undefined && y === undefined ? undefined : (x ?? 0) + (y ?? 0));
  return { inputTokens: sum(a.inputTokens, b.inputTokens), outputTokens: sum(a.outputTokens, b.outputTokens), costUsd: sum(a.costUsd, b.costUsd), steps: sum(a.steps, b.steps) };
}

const SYSTEM = `${PLANNER_MARKER} that work together through a shared task board.
Given a job, propose the smallest team and the fewest tasks that do it well, and write each member a plain-language job card.
You only plan. Do not do the job itself. Answer with JSON only.`;

function plannerPrompt(goal: string, opts: Pick<PlanOptions, 'teamSize' | 'abilities' | 'maxTurns' | 'project'> = {}): string {
  const size = opts.teamSize
    ? `Use about ${opts.teamSize} agent${opts.teamSize === 1 ? '' : 's'}; the person asked for that.`
    : opts.project
      ? 'Size the team to the change. A bug fix or a small feature needs 2 agents: one who makes the change with a test, and one who checks it. A change that touches separate parts of the code (say the server and the interface) gets one maker per part. Never more than 6.'
      : 'Size the team to the job. A single file, page or document needs 2 agents: one who makes it and one who checks it (a very small one can be 1). A job with separate parts that can be built at the same time (pages and their logic, code and its tests, chapters) gets one maker per part, usually 3 or 4 agents including the checker. Never more than 6.';
  const budget = opts.maxTurns
    ? `\nThe run has a budget of ${opts.maxTurns} turns. Each task takes 1 turn, each review 1 more, and a review that asks for changes 2 more. Plan for about two thirds of the budget, so there is room for fixes and the final check always runs.`
    : '';
  const project = opts.project
    ? `
The team works in the person's existing project, not an empty folder. This is what Orchez read from it; the agents can open every file themselves:
<project>
${opts.project.trim()}
</project>

In this project:
- Plan changes to the code that is there. Name the real files and folders from the overview in task descriptions when you can tell which ones; otherwise say what to look for.
- Every change in behaviour comes with a test next to the project's existing tests. Don't plan setup, install or "explore the code" tasks: the project is set up, and reading code is part of every task.
- Keep the change as small as the job allows. The person reviews it as one branch before merging it.
`
    : '';
  return `The job:
"""
${goal.trim()}
"""
${project}
${size}

Guidelines:
- Each agent has a clear, non-overlapping area. Split by what they produce (e.g. engine, interface, content), not by vague skills.
- Size the tasks to the job. A single file, page or short document is one task plus the final check; don't split it into sections. A bigger job gets one task per part that takes a focused session (a page, a module with its tests), up to 6.
- Every task has exactly one assignee. Nobody reviews their own tasks.
- Name a reviewer only where a second look adds something: code that must work, facts or numbers that must be right, text a reader will rely on. Leave "reviewer" null for small, low-risk tasks; the final check still looks at everything.
- Do NOT create separate "review X" or "fix X" tasks. Reviewing and fixing happen automatically: when a task names a reviewer, the coordinator sends finished work to them and routes their requested changes back to the author.
- Agents work at the same time. Add "dependsOn" only when a task really needs another task's result; tasks that can be done side by side must not wait for each other.
- End with one final task that checks the whole result against the job ("check": true). Give it to the agent who reviewed the work, not to the one who built most of it (with a one-agent team, that agent does it).
- Write for a non-technical reader: short, concrete sentences. No jargon, no hype.
- Keep job cards short: at most 3 items in each list, one short sentence each. The agents read the job and the code themselves; the card only says who does what and when it is done.${budget}
- Write the job's acceptance criteria: 3 to 8 short, checkable statements of what the finished result must do, taken from the job's own words. The final check ticks each one with evidence, so make each one something a person could try.
  - When the job asks for something "like", "the same way as" or "as for" something that exists, write one criterion per behaviour of that thing that must carry over, including the less obvious ones (labels, flags, edge cases, what shows when something is empty or missing).
  - When the job shows several cases, examples or shapes, write one criterion per case, and one for the variants an obvious fix would miss (other names, settings or orderings that lead to the same place).
  - Add what must keep working unchanged, and the docs or text that must stay true after the change.
${opts.abilities ? `\n${plannerAbilities(opts.abilities, { project: !!opts.project })}\n` : ''}
Return exactly this JSON shape:
{
  "title": "short name for this job, max 6 words",
  "agents": [
    {
      "id": "lowercase-slug",
      "name": "Display Name",
      "role": "One sentence: what this agent does.",
      "why": "One sentence: why the team needs this agent.",
      "responsibilities": ["..."],
      "rules": ["what it must and must not do, incl. which files or areas it owns"],
      "handoffs": ["To <agent-id> when ..."],
      "reviewCriteria": ["concrete, checkable conditions for 'done'"]
    }
  ],
  "tasks": [
    {"title": "...", "description": "what to produce and where", "assignee": "agent-id", "reviewer": "agent-id or null", "dependsOn": [1], "check": false}
  ],
  "acceptance": ["one checkable statement", "..."]
}
"dependsOn" lists earlier task numbers (1-based) that must be done first. "check" is true for a task that tests or checks work instead of producing it.`;
}

const arr = (v: unknown): string[] =>
  Array.isArray(v) ? v.map((x) => String(x ?? '').trim()).filter(Boolean).slice(0, 12) : typeof v === 'string' && v ? [v] : [];

/** Turn whatever the model returned into a valid plan, and say what we had to fix. */
export function normalizePlan(raw: unknown, goal: string): { plan: TeamPlan; warnings: string[] } {
  const warnings: string[] = [];
  const r = (raw ?? {}) as Record<string, unknown>;
  const rawAgents = Array.isArray(r.agents) ? (r.agents as Record<string, unknown>[]) : [];
  if (!rawAgents.length) throw new Error('the plan has no agents');

  const agents: AgentBlueprint[] = [];
  const idMap = new Map<string, string>();
  for (const a of rawAgents.slice(0, 8)) {
    const name = String(a.name ?? a.id ?? 'Agent').trim() || 'Agent';
    let id = slugify(String(a.id ?? name));
    const base = id;
    for (let i = 2; agents.some((x) => x.id === id); i++) id = `${base}-${i}`;
    for (const key of [String(a.id ?? name).toLowerCase(), name.toLowerCase(), id]) if (!idMap.has(key)) idMap.set(key, id);
    agents.push({
      id,
      name,
      role: String(a.role ?? '').trim() || `Works on ${name.toLowerCase()}.`,
      why: String(a.why ?? '').trim() || 'Covers a part of the job nobody else owns.',
      responsibilities: arr(a.responsibilities),
      rules: arr(a.rules),
      handoffs: arr(a.handoffs ?? a.handOffs),
      reviewCriteria: arr(a.reviewCriteria ?? a.doneWhen ?? a.review_criteria),
    });
  }
  if (rawAgents.length > 8) warnings.push(`The planner proposed ${rawAgents.length} agents; kept the first 8.`);
  for (const a of agents) {
    if (!a.reviewCriteria.length) {
      a.reviewCriteria = ['The work matches the task description.'];
      warnings.push(`${a.name} had no "done when" criteria; added a default one.`);
    }
  }

  const resolve = (v: unknown): string | null => {
    if (v === null || v === undefined || v === '' || v === 'null') return null;
    const s = String(v).toLowerCase();
    return idMap.get(s) ?? (agents.some((a) => a.id === slugify(s)) ? slugify(s) : null);
  };

  const rawTasks = Array.isArray(r.tasks) ? (r.tasks as Record<string, unknown>[]) : [];
  const tasks: TaskBlueprint[] = [];
  // The planner numbers tasks 1..n in its own list; tasks without a title are dropped, so
  // map its numbers to positions in the kept list.
  const kept = new Map<number, number>();
  rawTasks.slice(0, 16).forEach((t, i) => {
    const title = String(t.title ?? '').trim();
    if (!title) return;
    let assignee = resolve(t.assignee);
    if (!assignee) {
      assignee = agents[i % agents.length].id;
      warnings.push(`Task "${title}" had no valid owner; gave it to ${assignee}.`);
    }
    let reviewer = resolve(t.reviewer);
    if (reviewer === assignee) {
      warnings.push(`Task "${title}" was reviewed by its own author; removed the reviewer.`);
      reviewer = null;
    }
    const dependsOn = Array.isArray(t.dependsOn ?? t.depends_on)
      ? [
          ...new Set(
            ((t.dependsOn ?? t.depends_on) as unknown[])
              .map(Number)
              .filter((n) => Number.isInteger(n) && n >= 1 && n <= i) // only earlier tasks: no cycles
              .map((n) => kept.get(n))
              .filter((n): n is number => n !== undefined),
          ),
        ]
      : [];
    const check = t.check === true || t.check === 'true';
    tasks.push({ title, description: String(t.description ?? '').trim(), assignee, reviewer, dependsOn, ...(check ? { check: true } : {}) });
    kept.set(i + 1, tasks.length);
  });
  // The closing "check the whole result" task is a check even when the model forgot to say so.
  const last = tasks[tasks.length - 1];
  // "Write tests" or "Add tests" at the end produces work, so it isn't one.
  const makes = /^(write|add|build|create|make(?! sure)|set up|draft)\b/i.test(last?.title ?? '');
  if (tasks.length > 1 && last && !last.check && !last.reviewer && !makes && /\b(check|verif|test|review|qa)/i.test(last.title)) last.check = true;
  // The final check belongs to someone who reviewed the work, not to whoever happens to be
  // free (REVIEW-3 saw it go to the Food Guide). Hand it to the agent with the most reviews.
  if (last?.check && tasks.length > 1) {
    // Reviews of the work itself: the final check's own reviewer doesn't count.
    const reviews = new Map<string, number>();
    for (const t of tasks) if (t !== last && t.reviewer) reviews.set(t.reviewer, (reviews.get(t.reviewer) ?? 0) + 1);
    const best = [...reviews].sort((a, b) => b[1] - a[1])[0]?.[0];
    if (best && !reviews.has(last.assignee) && best !== last.assignee) {
      const from = agents.find((a) => a.id === last.assignee)?.name ?? last.assignee;
      const to = agents.find((a) => a.id === best)?.name ?? best;
      // Nobody reviews their own work.
      const own = last.reviewer === best;
      warnings.push(`Gave "${last.title}" to ${to}, who reviews the work, instead of ${from}${own ? ', so it no longer has a reviewer' : ''}.`);
      last.assignee = best;
      if (own) last.reviewer = null;
    }
  }
  if (!tasks.length) {
    tasks.push({ title: 'Do the job', description: goal, assignee: agents[0].id, reviewer: agents[1]?.id ?? null });
    warnings.push('The planner returned no tasks; added one task for the whole job.');
  }
  if (!tasks.some((t) => t.reviewer || t.check) && agents.length > 1) {
    warnings.push('No task had a reviewer, so nothing would be checked.');
  }
  const acceptance = [...new Set((Array.isArray(r.acceptance ?? r.acceptanceCriteria) ? ((r.acceptance ?? r.acceptanceCriteria) as unknown[]) : []).map(criterionText).filter(Boolean))].slice(0, MAX_CRITERIA);
  return { plan: { title: String(r.title ?? '').trim().slice(0, 60) || goal.slice(0, 40), agents, tasks, ...(acceptance.length ? { acceptance } : {}) }, warnings };
}

/** At most this many acceptance criteria: more is a spec, not a checklist. */
export const MAX_CRITERIA = 10;

/** A criterion as one line: a string, or an object with its text under a usual name. */
function criterionText(v: unknown): string {
  const raw = typeof v === 'string' ? v : v && typeof v === 'object' ? String((v as Record<string, unknown>).text ?? (v as Record<string, unknown>).criterion ?? (v as Record<string, unknown>).description ?? '') : '';
  return raw.replace(/\s+/g, ' ').trim().slice(0, 300);
}

export function fallbackPlan(goal: string): TeamPlan {
  return {
    title: goal.slice(0, 40),
    agents: [
      {
        id: 'maker',
        name: 'Maker',
        role: 'Does the main work of the job.',
        why: 'Every job needs someone to produce the result.',
        responsibilities: ['Produce the result described in the job.'],
        rules: ['Work in small steps.', 'Explain what you changed in every report.'],
        handoffs: ['To checker when a task is finished.'],
        reviewCriteria: ['The result does what the job asks.'],
      },
      {
        id: 'checker',
        name: 'Checker',
        role: 'Checks the work and asks for fixes.',
        why: 'Work that nobody checks is often wrong.',
        responsibilities: ['Review every finished task.', 'Ask for concrete fixes.'],
        rules: ['Approve only what you actually checked.'],
        handoffs: ['Back to maker with a list of fixes, or approve.'],
        reviewCriteria: ['Every point in the job is covered.'],
      },
    ],
    tasks: [
      { title: 'Do the job', description: goal, assignee: 'maker', reviewer: 'checker' },
      { title: 'Final check', description: 'Check the whole result against the job.', assignee: 'checker', reviewer: null, dependsOn: [1], check: true },
    ],
  };
}

export async function planTeam(provider: Provider, goal: string, opts: PlanOptions = {}): Promise<PlanResult> {
  let prompt = plannerPrompt(goal, opts);
  let lastError = '';
  let usage: ProviderUsage | null = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    opts.onActivity?.(attempt === 1 ? 'Drafting a team' : 'Asking again for a valid plan');
    let res;
    try {
      res = await provider.run({
        system: SYSTEM,
        prompt,
        textOnly: true,
        model: opts.model,
        signal: opts.signal,
      });
    } catch (err) {
      // A first answer that wasn't usable still cost something: the caller can count it.
      if (usage && err instanceof Error) Object.assign(err, { planUsage: usage });
      throw err;
    }
    usage = addUsage(usage, res.usage);
    try {
      const { plan, warnings } = normalizePlan(parseLooseJson(res.text), goal);
      return { plan, warnings, fallback: false, usage };
    } catch (err) {
      lastError = (err as Error).message;
      prompt = `${plannerPrompt(goal, opts)}\n\nYour previous answer could not be used (${lastError}). Reply with the JSON object only.`;
    }
  }
  return {
    plan: fallbackPlan(goal),
    warnings: [`The planner's answer could not be read (${lastError}), so a simple two-person team was used. Edit it as you like.`],
    fallback: true,
    usage,
  };
}
