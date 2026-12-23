import type { AgentBlueprint, PlannedCriterion, TaskBlueprint, TeamPlan } from './types.ts';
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
   * The person's project, as Orchez read it (`projectOverview`), when the run works in one. A
   * planner that can't open files (see `projectDir`) sees only this of the code.
   */
  project?: string | null;
  /**
   * A copy of the project at its starting commit. When the provider can read files on a
   * read-only call (`Provider.readsForPlanning`), the planner opens the code there, so its
   * criteria can say what a reference does today instead of guessing.
   */
  projectDir?: string | null;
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

function plannerPrompt(goal: string, opts: Pick<PlanOptions, 'teamSize' | 'abilities' | 'maxTurns' | 'project'> & { reads?: boolean } = {}): string {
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

${opts.reads ? 'You can open the project\'s files yourself (Read, Grep, Glob): your folder is a copy of it at its starting commit. Read what the plan and the acceptance criteria need, above all the code of anything the job asks to match; don\'t explore beyond that, and change nothing. You have at most ' + PLANNER_READ_STEPS + ' tool steps: stop reading well before that, and end with the JSON answer alone.\n\n' : ''}In this project:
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
- Name a reviewer only where a second look adds something: code that must work, facts or numbers that must be right, text a reader will rely on. Leave "reviewer" null for small, low-risk tasks (a short note, a readme): the final check covers every task without a reviewer, and can send it back if it is wrong.
- Do NOT create separate "review X" or "fix X" tasks. Reviewing and fixing happen automatically: when a task names a reviewer, the coordinator sends finished work to them and routes their requested changes back to the author.
- Agents work at the same time. Add "dependsOn" only when a task really needs another task's result; tasks that can be done side by side must not wait for each other.
- End with one final task that checks the whole result against the job ("check": true). Give it to the agent who reviewed the work, not to the one who built most of it (with a one-agent team, that agent does it).
- Write for a non-technical reader: short, concrete sentences. No jargon, no hype.
- Keep job cards short: at most 3 items in each list, one short sentence each. The agents read the job and the code themselves; the card only says who does what and when it is done.${budget}
- Write the job's acceptance criteria: 3 to 8 short, checkable statements of what the finished result must do, taken from the job's own words. The checks try each one and tick it with evidence. Each is an object: {"text": "what the finished result does, in one sentence", "check": "one concrete way to try it: the command, input or test, and what it must show"}.
  - When the job asks for something "like", "the same way as" or "as for" something that exists (the reference), write one criterion per behaviour of the reference that must carry over, including the less obvious ones (labels, flags, edge cases, what shows when a value is empty, missing or off). Give each of these a "reference": what the reference does today in exactly that case, and where (file and function). Its "check" sets up the new thing and the reference the same way, runs both side by side and compares what they show.
  - Write a parity criterion in the reference's direction: take over every case the reference covers, don't narrow it to the job's example. If the reference shows a label even when another value is missing, the criterion says the new thing does too ("with or without help"), not only "with help".
  - When the job shows several cases, examples or shapes, write one criterion per case, and one for the variants an obvious fix would miss (other names, settings or orderings that lead to the same place).
  - Add what must keep working unchanged, and the docs or text that must stay true after the change.
  - Say what the result must do, not how to build it. When the job suggests a way to do it ("by moving the imports into X"), don't copy that way into a criterion: the team weighs it against others. Write what it is for (what must load, run or stay true) instead.
  - Before you answer, check each criterion: could a person or a test try it with its "check" and see it pass or fail? Does each "reference" say what the code does today${opts.reads ? ' (you read it)' : ' (you can only see the overview, so end it with "(not read: the maker confirms it first)")'}, not what you expect? Does any criterion cover fewer cases than its reference? Fix what fails before you answer.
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
  "acceptance": [{"text": "one checkable statement", "check": "how to try it"}, {"text": "...", "reference": "what the reference does today, and where", "check": "both side by side, compared"}]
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
    const named = String(t.assignee ?? '').trim();
    const isCheck = t.check === true || t.check === 'true';
    // A check for an agent the plan named but never defined, when everyone defined builds: give
    // the check to that agent rather than to a maker, who would check its own work (S0b-Q4-r1).
    if (!assignee && isCheck && named && named !== 'null' && agents.length < 8 && agents.every((a) => tasks.some((x) => x.assignee === a.id && !x.check))) {
      const name = named.replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
      const id = slugify(named);
      agents.push({ id, name, role: 'Checks the finished work against the job.', why: 'Nobody checks their own work.', responsibilities: ['Check the whole result against the job and its acceptance criteria.'], rules: ['Fix only small, obvious things; send the rest back to the owner.'], handoffs: [], reviewCriteria: ['Every acceptance criterion was tried, with evidence.'] });
      idMap.set(named.toLowerCase(), id);
      assignee = id;
      warnings.push(`Task "${title}" was for ${name}, who wasn't on the team; added ${name} so the maker doesn't check its own work.`);
    }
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
  // The final check checks the whole result, so it waits for all the work, reviewed or not: it
  // never tries a page whose build is still in review. Its check covers the work nobody
  // reviewed (report.ts), and it can send any of it back if it is wrong (turn.ts).
  if (last?.check && tasks.length > 1) {
    const work = tasks.flatMap((t, i) => (t !== last && !t.check ? [i + 1] : []));
    last.dependsOn = [...new Set([...(last.dependsOn ?? []), ...work])].sort((a, b) => a - b);
  }
  if (!tasks.length) {
    tasks.push({ title: 'Do the job', description: goal, assignee: agents[0].id, reviewer: agents[1]?.id ?? null });
    warnings.push('The planner returned no tasks; added one task for the whole job.');
  }
  if (!tasks.some((t) => t.reviewer || t.check) && agents.length > 1) {
    warnings.push('No task had a reviewer, so nothing would be checked.');
  }
  const acceptance: PlannedCriterion[] = [];
  for (const c of (Array.isArray(r.acceptance ?? r.acceptanceCriteria) ? ((r.acceptance ?? r.acceptanceCriteria) as unknown[]) : []).map(plannedCriterion)) {
    if (c && !acceptance.some((x) => x.text === c.text)) acceptance.push(c);
    if (acceptance.length === MAX_CRITERIA) break;
  }
  return { plan: { title: String(r.title ?? '').trim().slice(0, 60) || goal.slice(0, 40), agents, tasks, ...(acceptance.length ? { acceptance } : {}) }, warnings };
}

/** At most this many acceptance criteria: more is a spec, not a checklist. */
export const MAX_CRITERIA = 10;

const line = (v: unknown, max: number) => (typeof v === 'string' ? v : '').replace(/\s+/g, ' ').trim().slice(0, max);

/** A criterion: a string, or an object with its text (under a usual name), a reference and a check. */
function plannedCriterion(v: unknown): PlannedCriterion | null {
  if (typeof v === 'string') return line(v, 300) ? { text: line(v, 300) } : null;
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  const text = line(o.text ?? o.criterion ?? o.description, 300);
  if (!text) return null;
  const reference = line(o.reference ?? o.referenceToday ?? o.reference_today, 400);
  const check = line(o.check ?? o.how ?? o.test, 400);
  return { text, ...(reference ? { reference } : {}), ...(check ? { check } : {}) };
}

/** "Like X", "the same way as X", "as for X": the job asks to match something that exists. */
const PARITY = /\b(?:the same way (?:as|that)|in the same way|just like|parity with|mirror(?:s|ing)? (?:the|how|what)|(?:as|like) (?:it )?(?:is done|works|does) (?:for|with|in)|like (?!to\b)(?:the |an? |its |other |existing )?[\w`'.-]+ (?:does|do|has|have|already)\b)/i;

/** The job's own words that ask for parity, or null. */
export function parityWording(goal: string): string | null {
  const m = PARITY.exec(goal);
  if (!m) return null;
  // The sentence around it, so the planner sees what it said.
  const start = Math.max(goal.lastIndexOf('.', m.index) + 1, goal.lastIndexOf('\n', m.index) + 1, 0);
  const ends = ['.', '\n'].map((c) => goal.indexOf(c, m.index + m[0].length)).filter((i) => i >= 0);
  const end = ends.length ? Math.min(...ends) : goal.length;
  return goal.slice(start, end).replace(/\s+/g, ' ').trim().slice(0, 200);
}

/**
 * Orchez's own look at the criteria, before it takes the plan: what a person couldn't try, and
 * parity the job asks for that no criterion pins to what the reference does. The planner gets
 * one more try with these; what is left is a warning.
 */
export function lintCriteria(goal: string, criteria: PlannedCriterion[]): string[] {
  const out: string[] = [];
  // A plan without criteria (a planner that doesn't write them) is not sent back for them.
  if (!criteria.length) return out;
  const parity = parityWording(goal);
  if (parity && !criteria.some((c) => c.reference)) {
    out.push(`The job asks for parity ("${parity}"), but no criterion has a "reference" saying what that thing does today, with a "check" that compares the two.`);
  }
  criteria.forEach((c, i) => {
    const id = `A${i + 1}`;
    if (!c.check) out.push(`${id} has no "check": say how to try it and what it must show.`);
    else if (c.reference && !/\b(both|compar\w*|same|side by side|match\w*|against|identical|as the|like the|versus|vs)\b/i.test(c.check)) {
      out.push(`${id} names a reference, but its "check" doesn't compare the new behaviour with the reference's.`);
    }
    // The Q1 miss: the reference covers a case "even without X", the criterion only "with X".
    if (c.reference && /\b(?:without|even (?:when|if|with)|with no|no \w+ (?:text|value)|empty|missing|none)\b/i.test(c.reference) && /\bwith\b/i.test(c.text) && !/\b(?:without|with or without|whether|either|with no|empty|missing|even)\b/i.test(c.text)) {
      out.push(`${id} covers fewer cases than its reference: the reference also covers the case without it ("${c.reference.slice(0, 120)}"). Take over every case.`);
    }
  });
  return out;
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
  // A planner that can open the project reads the code its criteria rely on.
  const reads = !!(opts.project && opts.projectDir && provider.kind === 'agentic' && provider.readsForPlanning);
  const base = plannerPrompt(goal, { ...opts, reads });
  let prompt = base;
  let lastError = '';
  let usage: ProviderUsage | null = null;
  let linted = false;
  // The first usable plan, kept in case the retry for sharper criteria comes back unreadable.
  let first: { plan: TeamPlan; warnings: string[]; findings: string[] } | null = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    opts.onActivity?.(attempt === 1 ? (reads ? 'Reading the code and drafting a team' : 'Drafting a team') : linted ? 'Asking the planner to sharpen the acceptance criteria' : 'Asking again for a valid plan');
    let res;
    try {
      res = await provider.run({
        system: SYSTEM,
        prompt,
        ...(reads ? { readOnly: true, cwd: opts.projectDir!, maxSteps: PLANNER_READ_STEPS } : { textOnly: true }),
        model: opts.model,
        signal: opts.signal,
      });
    } catch (err) {
      // The retry for sharper criteria failed: the first plan is still a usable plan.
      if (first && !opts.signal?.aborted) return keepFirst(first, usage);
      // A first answer that wasn't usable still cost something: the caller can count it.
      if (usage && err instanceof Error) Object.assign(err, { planUsage: usage });
      throw err;
    }
    usage = addUsage(usage, res.usage);
    let parsed;
    try {
      parsed = normalizePlan(parseLooseJson(res.text), goal);
    } catch (err) {
      lastError = (err as Error).message;
      if (first) break;
      prompt = `${base}\n\nYour previous answer could not be used (${lastError}). Reply with the JSON object only.`;
      continue;
    }
    const { plan, warnings } = parsed;
    const findings = lintCriteria(goal, plan.acceptance ?? []);
    if (findings.length && attempt === 1) {
      // One more try, with its own answer to edit, so it needn't plan everything again.
      linted = true;
      first = { plan, warnings, findings };
      prompt = `${base}\n\nYour previous answer:\n${JSON.stringify(plan).slice(0, 12_000)}\n\nIts acceptance criteria need another pass:\n${findings.map((f) => `- ${f}`).join('\n')}\nFix them${reads ? ' (open the code where a reference needs it)' : ''} and reply with the whole JSON object again.`;
      continue;
    }
    // A retry that came back worse (more findings, or its criteria gone) doesn't replace the first plan.
    if (first && (findings.length > first.findings.length || (!plan.acceptance?.length && first.plan.acceptance?.length))) return keepFirst(first, usage);
    for (const f of findings) warnings.push(`Acceptance criteria: ${f}`);
    return { plan, warnings, fallback: false, usage };
  }
  if (first) return keepFirst(first, usage);
  return {
    plan: fallbackPlan(goal),
    warnings: [`The planner's answer could not be read (${lastError}), so a simple two-person team was used. Edit it as you like.`],
    fallback: true,
    usage,
  };
}

function keepFirst(first: { plan: TeamPlan; warnings: string[]; findings: string[] }, usage: ProviderUsage | null): PlanResult {
  return { plan: first.plan, warnings: [...first.warnings, ...first.findings.map((f) => `Acceptance criteria: ${f}`)], fallback: false, usage };
}

/** Tool steps a planner that reads the code may take: enough to find and read a few files. */
export const PLANNER_READ_STEPS = 30;
