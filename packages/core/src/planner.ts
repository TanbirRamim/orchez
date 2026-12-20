import type { AgentBlueprint, TaskBlueprint, TeamPlan } from './types.ts';
import type { Provider } from './providers/types.ts';
import { PLANNER_MARKER } from './providers/mock.ts';
import { parseLooseJson } from './protocol.ts';
import { slugify } from './prompt.ts';
import { plannerAbilities, type TeamAbilities } from './abilities.ts';

export interface PlanOptions {
  teamSize?: number;
  /** What the agents can and can't do in this run; the planner writes duties only within it. */
  abilities?: TeamAbilities;
  model?: string | null;
  signal?: AbortSignal;
  onActivity?: (summary: string) => void;
}

export interface PlanResult {
  plan: TeamPlan;
  warnings: string[];
  /** True when the provider's answer was unusable and we fell back to a generic team. */
  fallback: boolean;
}

const SYSTEM = `${PLANNER_MARKER} that work together through a shared task board.
Given a job, propose the smallest team that can do it well, and write each member a plain-language job card.
You only plan. Do not do the job itself. Answer with JSON only.`;

function plannerPrompt(goal: string, teamSize?: number, abilities?: TeamAbilities): string {
  const size = teamSize ? `about ${teamSize} agents` : 'about 3 or 4 agents (never more than 6)';
  return `The job:
"""
${goal.trim()}
"""

Design a team of ${size}. Guidelines:
- Each agent has a clear, non-overlapping area. Split by what they produce (e.g. engine, interface, content), not by vague skills.
- At least one agent reviews other people's work. Nobody reviews their own tasks.
- Every task has exactly one assignee. Most tasks name a reviewer.
- Do NOT create separate "review X" or "fix X" tasks. Reviewing and fixing happen automatically: when a task names a reviewer, the coordinator sends finished work to them and routes their requested changes back to the author.
- End with one final task that checks the whole result against the job ("check": true).
- Write for a non-technical reader: short, concrete sentences. No jargon, no hype.
- Keep tasks small enough for one focused work session each. 3 to 8 tasks total.
${abilities ? `\n${plannerAbilities(abilities)}\n` : ''}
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
  ]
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
  if (!tasks.length) {
    tasks.push({ title: 'Do the job', description: goal, assignee: agents[0].id, reviewer: agents[1]?.id ?? null });
    warnings.push('The planner returned no tasks; added one task for the whole job.');
  }
  if (!tasks.some((t) => t.reviewer) && agents.length > 1) {
    warnings.push('No task had a reviewer, so nothing would be checked.');
  }
  return { plan: { title: String(r.title ?? '').trim().slice(0, 60) || goal.slice(0, 40), agents, tasks }, warnings };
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
  let prompt = plannerPrompt(goal, opts.teamSize, opts.abilities);
  let lastError = '';
  for (let attempt = 1; attempt <= 2; attempt++) {
    opts.onActivity?.(attempt === 1 ? 'Drafting a team' : 'Asking again for a valid plan');
    const res = await provider.run({
      system: SYSTEM,
      prompt,
      textOnly: true,
      model: opts.model,
      signal: opts.signal,
    });
    try {
      const { plan, warnings } = normalizePlan(parseLooseJson(res.text), goal);
      return { plan, warnings, fallback: false };
    } catch (err) {
      lastError = (err as Error).message;
      prompt = `${plannerPrompt(goal, opts.teamSize, opts.abilities)}\n\nYour previous answer could not be used (${lastError}). Reply with the JSON object only.`;
    }
  }
  return {
    plan: fallbackPlan(goal),
    warnings: [`The planner's answer could not be read (${lastError}), so a simple two-person team was used. Edit it as you like.`],
    fallback: true,
  };
}
