import type { Agent, Criterion, Message, Task } from './types.ts';
import type { ProviderKind } from './providers/types.ts';
import { parseApproach, type ApproachRecord } from './approach.ts';

/**
 * The coordination protocol: how an agent learns what to do on a turn (the briefing)
 * and how it tells the board what happened (the report). It is deliberately plain text
 * so that any model, from a 1B local model to a coding CLI, can follow it.
 */

export type TurnKind = 'work' | 'fix' | 'review';

export interface ReportMessage {
  to: string;
  body: string;
}

export interface ReportTask {
  title: string;
  description?: string;
  assignee?: string;
  reviewer?: string | null;
}

/**
 * How a reviewer (or a check task) checked the work. `executed`: it ran the code or its
 * tests on this turn. `interacted`: Orchez clicked, typed or pressed keys on the page as it
 * asked, and every step passed. `rendered`: it judged from the page Orchez opened for it.
 * `read`: it only read the files.
 */
export type VerifyMethod = 'executed' | 'interacted' | 'rendered' | 'read';

export interface Verification {
  method: VerifyMethod;
  how: string;
}

export interface TurnReport {
  status: 'done' | 'in_progress' | 'blocked';
  summary: string;
  messages: ReportMessage[];
  newTasks: ReportTask[];
  /**
   * The verdict, on reviews and check tasks: "approve", "changes", or "unclear" (written, but not
   * one of the verdict words; or notes with no verdict). Null when there is none.
   */
  review: {
    verdict: Verdict;
    /** Free text: what must change, or beside an approval a remark for the person. Never read for meaning. */
    notes: string;
    reassign?: string;
    /** The verdict as written. */
    text: string;
  } | null;
  /** How the work was checked, on reviews and check tasks. Null when the agent didn't say. */
  verified: Verification | null;
  /** A question for the person: the task waits until they answer. Null when there is none. */
  question: string | null;
  /**
   * What a check that passes still wants the person to know before they merge: a change in
   * behaviour, an edge case that still fails, something it couldn't confirm. Empty when none.
   */
  concerns: Concern[];
  /** How a maker weighed the job's suggested approach against others. Null when it didn't say. */
  approach: ApproachRecord | null;
  /** A check's ticks of the job's acceptance criteria, each with what it ran or saw. Empty when none. */
  acceptance: AcceptanceTick[];
  /** Steps for Orchez to try on the page after the turn (interact.ts checks them). Null when none. */
  interact: unknown;
  /** The problems a check listed in "sendBack" (or "issues", "problems", "findings"), one per entry. Empty when none. */
  sendBack: Problem[];
  /** The status as written ("finished", "", "in_progress"), for quoting it back. */
  rawStatus: string;
  /** Other fields the report filled in that Orchez has no meaning for, quoted ("passed: false"). */
  other: string[];
  /** The JSON was broken and the report was pieced together from patterns: never read as clean. */
  salvaged: boolean;
  /** False when the agent did not send a readable report and we had to guess. */
  wellFormed: boolean;
}

/**
 * How much a note matters. `blocking`: the change is wrong or incomplete for the job.
 * `worth-a-look`: it works, but something deserves the person's eye (a change in behaviour, an
 * edge case that still fails, something nobody could confirm). `info`: context that doesn't
 * question the change. Only the first two make a finished run amber.
 */
export type NoteLevel = 'blocking' | 'worth-a-look' | 'info';

export interface Concern {
  text: string;
  level: NoteLevel;
}

/** A check's verdict on one acceptance criterion. Met without evidence doesn't count as met. */
export interface AcceptanceTick {
  id: string;
  met: boolean;
  evidence: string;
}

export type Verdict = 'approve' | 'changes' | 'unclear';

/** One entry of "sendBack": the task it names (null: none, or one Orchez couldn't read) and what is wrong. */
export interface Problem {
  task: string | null;
  notes: string;
  /** The entry as written, for quoting it back. */
  said: string;
  /** A task field Orchez couldn't read as one task id. */
  unreadable?: string;
}

export interface FileWrite {
  path: string;
  content: string;
}

export function protocolInstructions(
  kind: ProviderKind,
  opts: {
    filesInBriefing?: boolean;
    /** The "What you can do on this turn" section (abilities.ts). */
    abilities?: string;
    /** A review or a check task: the report must say how the work was checked. */
    verifying?: boolean;
    /** The run has acceptance criteria, which checks tick in their report. */
    acceptance?: boolean;
    /** Whether this turn can run code: when it can't, reading alone never ticks a criterion met. */
    canRunCode?: boolean;
    /** Orchez opened the page for this turn: what it shows is seen work, even when no code can run. */
    pageShown?: boolean;
  } = {},
): string {
  const files =
    kind === 'agentic'
      ? [
          '- Your current working directory is your own git worktree. Make changes there with your file tools.',
          ...(opts.filesInBriefing
            ? [
                '- The current text of the project files is in your briefing, under "Project files", inside <current path="..."> blocks. Read the files there; it is up to date at the start of your turn. Files too large to include are listed by name only.',
              ]
            : []),
          '- Do not run git commands; the coordinator commits and merges your work after each turn.',
          '- Stay inside the working directory.',
        ]
      : [
          '- You cannot run tools. To create or change a file, write the complete new file like this:',
          '  <file path="relative/path.ext">',
          '  ...entire file content...',
          '  </file>',
          '- Always write whole files, never diffs or fragments. Paths are relative to the project root.',
        ];
  files.push('- Teammates see only the project files and the messages sent to them. Work that should last (code, text, results) goes in files, not only in your reply.');
  return [
    '# How this team works',
    'A coordinator runs the team. Each turn you get a briefing with one task, the shared board and your messages.',
    'Do that one task, then stop. Keep your reply short; the work is what matters.',
    '',
    '## Files',
    ...files,
    '',
    '## Report (required)',
    'End every reply with exactly one report block. It must be valid JSON:',
    '<report>',
    '{"status": "done", "summary": "One or two sentences on what you did.", "messages": [{"to": "agent-id", "body": "..."}]}',
    '</report>',
    '- status: "done" when the task is finished, "in_progress" if you need another turn, "blocked" if you cannot continue (say why in summary).',
    '- messages: optional notes to teammates by id, or "all", or "user" for the person running the team.',
    '- question: optional. Something only the person running the team can tell you. Your task waits until they answer, and their answer is shown to the whole team. Never report a task done while you are still waiting for an answer, and never guess one.',
    '- newTasks: optional, only if you discover necessary work nobody owns: [{"title": "...", "description": "...", "assignee": "agent-id"}].',
    '- When you are asked to REVIEW, also include "review": {"verdict": "approve"} if the work is done, or "review": {"verdict": "changes", "notes": "what must change, concretely"}. The verdict is exactly one of those two words; anything else does not count. Notes beside "approve" are shown to the person as your remark; they never send the work back.',
    ...(opts.verifying
      ? [
          '- On this turn you check work, so also include "verified": {"method": "executed" | "rendered" | "read", "how": "what you ran or looked at, and what you saw"}.',
          '  "executed" means you ran the code or its tests on this turn; "interacted" means you asked Orchez to try the page ("interact") and judge by those steps; "rendered" means you judged from the page Orchez opened for you; "read" means you only read the files. Pick the strongest one that is true.',
          ...(opts.acceptance
            ? [
                opts.canRunCode === false
                  ? // "met" means a check saw it work (report.ts). Not being able to run it isn't "not met" either.
                    `- acceptance: tick the job's acceptance criteria (listed in your briefing) that you checked: "acceptance": [{"id": "A1", "met": true, "evidence": "what ${opts.pageShown ? 'the page Orchez opened or ' : ''}a run Orchez recorded showed"}, {"id": "A2", "met": false, "evidence": "what in the code shows it isn't done"}]. This turn can't run code, so reading alone never makes a criterion met: "met" is true only when ${opts.pageShown ? 'a run Orchez recorded on exactly this code, or the page Orchez opened for you at the start of this turn, shows it work; the page shows the code as it was then, so not a criterion whose code you changed after' : 'a run Orchez recorded on exactly this code shows it work'}. Mark it false when the code, its tests or what you were shown clearly show it isn't done, with what you saw. Leave out every criterion only running could confirm: it stays open for the person.`
                  : '- acceptance: tick the job\'s acceptance criteria (listed in your briefing) that you checked: "acceptance": [{"id": "A1", "met": true, "evidence": "what you ran or read, and what you saw"}]. "met" is true only when you saw it work on this turn or in a run Orchez recorded on exactly this code; otherwise false, with what you saw. A criterion you did not check is left out, and an unticked one stays open for the person.',
              ]
            : []),
          '- concerns: when the work passes but something is still worth the person\'s attention, list each as one short sentence with a level: "concerns": [{"text": "...", "level": "blocking" | "worth-a-look" | "info"}]. Leave it out when there is nothing. Don\'t hide a reservation in the summary. Relying on a test run Orchez recorded is not a concern.',
          '  "blocking": the change is wrong or incomplete for the job, so it shouldn\'t be merged as it is (on a review, ask for changes instead). "worth-a-look": it works, but there is a change in behaviour, a trade-off, an edge case that still fails, or something about the change you could not confirm. "info": context that doesn\'t question the change: something that is the same on the starting code or lies outside the change, or a tool that isn\'t available here (a docs build). When unsure, pick the higher level.',
        ]
      : []),
    '- Be honest. Never claim something works if you did not check it.',
    ...(opts.abilities ? ['', opts.abilities] : []),
  ].join('\n');
}

const flat = (text: string) => text.replace(/\s*\n\s*/g, ' ').trim();

function boardTable(tasks: Task[], agents: Agent[]): string {
  const name = (id: string | null) => (id ? (agents.find((a) => a.id === id)?.name ?? id) : 'unassigned');
  return tasks
    .map((t) => {
      const deps = t.dependsOn.length ? ` (after ${t.dependsOn.join(', ')})` : '';
      return `- ${t.id} [${t.status}] ${t.title} - ${name(t.assignee)}${t.reviewer ? `, reviewed by ${name(t.reviewer)}` : ''}${deps}`;
    })
    .join('\n');
}

export function buildBriefing(input: {
  kind: TurnKind;
  agent: Agent;
  task: Task;
  tasks: Task[];
  agents: Agent[];
  inbox: Message[];
  workspace: string;
  conflicts?: string[];
  previousSummary?: string | null;
  /** The agent's last review or check of this task was unclear: what Orchez asked it. */
  ask?: string | null;
  /** Orchez's report on the web page it opened (render.ts), or why it couldn't. */
  pageCheck?: string | null;
  /** The project's test suite: before the run, and a recorded run a check may rely on (suite.ts). */
  tests?: string | null;
  /** The job's acceptance criteria. */
  acceptance?: Criterion[];
  /** Whether this turn can run code (for how checks tick the criteria). */
  canRunCode?: boolean;
  /** Orchez opened the page for this turn (pageCheck is its report). */
  pageShown?: boolean;
  /** For a review or check of code: Orchez's maintainability look at the change (hygiene.ts). */
  secondLook?: string | null;
  /** When the job suggests how to do it: weigh that approach (approach.ts). */
  approach?: string | null;
}): string {
  const { kind, agent, task, tasks, agents, inbox } = input;
  const out: string[] = [];
  const header =
    kind === 'review'
      ? `## Your turn: REVIEW ${task.id}`
      : kind === 'fix'
        ? `## Your turn: FIX ${task.id} after review`
        : `## Your turn: ${task.id}`;
  out.push(header);
  out.push(`Title: ${task.title}`);
  if (task.description) out.push(`Details: ${task.description}`);
  const assignee = agents.find((a) => a.id === task.assignee);
  if (kind === 'review') {
    out.push(
      '',
      `${assignee?.name ?? task.assignee} says this task is finished. Check the work against the task and against your "Done when" criteria.`,
      'Approve only if it is genuinely done. If not, ask for changes and say exactly what to fix.',
    );
    if (input.ask) out.push(input.ask);
  }
  if (kind !== 'review' && task.kind === 'check') {
    out.push(
      '',
      'This is a check task: test or check the work the team produced against the job, then report what passed and what did not. Fix only small, obvious things yourself.',
      'End with a verdict. If nothing is wrong: "review": {"verdict": "approve"} and no "sendBack" (a remark for the person can go in "notes"; it never sends anything back).',
      'If something is wrong: "review": {"verdict": "changes"} and one "sendBack" entry per problem, naming the task that made it: "sendBack": [{"task": "T1", "notes": "what is wrong, where, and how you saw it"}]. Orchez reopens that task for its owner as a fix round, and your check runs again once it is fixed. A problem without a task comes back to you. A message alone does not reopen finished work. A step Orchez tries on the page that fails sends the work back the same way.',
    );
  }
  // A check that was unclear hears the question as Orchez's, not as its own notes or a reviewer's.
  if (input.ask && kind !== 'review') out.push('', input.ask);
  if (kind === 'fix' && task.note && task.note !== input.ask) {
    out.push('', task.kind === 'check' ? 'Your check came back to you:' : 'The reviewer asked for these changes:', task.note);
  }
  if (input.previousSummary && kind === 'work' && input.previousSummary !== input.ask) {
    out.push('', `Your notes from your last turn on this task: ${input.previousSummary}`);
  }
  if (task.question) {
    out.push(
      '',
      `${task.id} is still waiting for the person's answer to: ${task.question}`,
      'Do not guess the answer. If the task cannot be finished without it, report "blocked".',
    );
  }
  if (input.conflicts?.length) {
    out.push(
      '',
      `Heads up: these files in your worktree contain conflict markers (<<<<<<<, =======, >>>>>>>): ${input.conflicts.join(', ')}.`,
      'They come from merging the latest shared work. Resolve them first, keeping both sides\' intent. Work with markers left in is never merged.',
    );
  }
  if (input.approach) out.push('', input.approach);
  if (input.acceptance?.length) out.push('', acceptanceBriefing(input.acceptance, kind === 'review' ? 'review' : task.kind === 'check' ? 'check' : 'make', { canRunCode: input.canRunCode, pageShown: input.pageShown }));
  out.push('', '## Board', boardTable(tasks, agents));
  // Every answer the person gave in the run, newest last; a long run keeps the latest 20.
  const answered = tasks
    .flatMap((t) => t.answers.map((a) => ({ id: t.id, ...a })))
    .sort((a, b) => a.at - b.at)
    .slice(-20);
  if (answered.length) {
    out.push('', '## Answers from the person', 'The person running the team answered these questions. Orchez recorded them; they are what the person decided.');
    for (const a of answered) out.push(`- ${a.id}: ${flat(a.question).slice(0, 500) || '(their question)'}`, `  Answer: ${a.answer.slice(0, 2000).replace(/\n/g, '\n  ')}`);
  }
  if (inbox.length) {
    out.push('', '## Messages for you');
    for (const m of inbox) {
      const from = m.from === 'user' ? 'The user (the person running this team)' : (agents.find((a) => a.id === m.from)?.name ?? m.from);
      out.push(`- From ${from}${m.taskId ? ` about ${m.taskId}` : ''}: ${m.body}`);
    }
    if (inbox.some((m) => m.from === 'user')) out.push('Messages from the user take priority over everything else.');
  }
  if (input.tests) out.push('', input.tests);
  if (input.secondLook) out.push('', input.secondLook);
  out.push('', '## Project files', input.workspace || '(empty so far)');
  if (input.pageCheck) out.push('', input.pageCheck);
  out.push('', `Remember: you are ${agent.name} (\`${agent.id}\`). Finish with a <report> block.`);
  return out.join('\n');
}

/** The job's acceptance criteria, and what this turn does with them. */
export function acceptanceBriefing(criteria: Criterion[], role: 'make' | 'review' | 'check', opts: { canRunCode?: boolean; pageShown?: boolean } = {}): string {
  const lines = ['## Acceptance criteria for the whole job'];
  for (const c of criteria) {
    lines.push(`- ${c.id}: ${c.text}`);
    if (c.reference) lines.push(`  Reference today: ${c.reference}`);
    if (c.check) lines.push(`  Check: ${c.check}`);
  }
  const parity = criteria.some((c) => c.reference);
  if (role === 'make') {
    lines.push('Your work counts as done only when the criteria your task covers are met. A check will try each one, so test them yourself first, and add a test for each one your change makes true.');
    if (parity) {
      lines.push(
        'Before you build, read the code of each reference above and confirm what it does today in each case. Where a criterion says less than the reference does (or says it wrong), follow the reference, test that case too, and tell your reviewer in a message.',
      );
    }
  } else if (opts.canRunCode === false) {
    // Windows (no Claude Code sandbox), Linux without bubblewrap, or checks turned off: nobody can
    // see a criterion work on this turn. Read-only isn't "met" (a check saw it work), and couldn't
    // run isn't "not met" (the run would turn amber-blocking for the computer's sake): it stays open.
    const how = opts.pageShown ? 'reading the code and its tests, and the page Orchez opened for you' : 'reading the code and its tests';
    lines.push(
      role === 'review'
        ? `Go through each criterion this task covers by ${how}. Approve when that shows the code does what each criterion this task covers asks; for one it clearly doesn’t, ask for changes and say which criterion fails and how.`
        : `This is the final check: go through every criterion by ${how}. If one is clearly not met and the fix is small, fix it and say so; otherwise mark it not met and add a new task for the person who owns that part (newTasks).`,
      // The page Orchez opened is seen work (a UI criterion like "the bar shows 50%"), so it can tick met.
      `${opts.pageShown ? 'This turn can’t run code; it sees the work only through the page Orchez opened for you, which shows the code as it was when your turn started. Tick met a criterion that page shows working and whose code you didn’t change afterwards, and say what it shows.' : 'This turn can’t run code, so you can’t see a criterion work.'} Leave out of "acceptance" each one only running could confirm: it stays open for the person, which is not a failure. Mark one not met only when the code or its tests clearly don’t do it, never only because you couldn’t run it.`,
    );
  } else if (role === 'review') {
    lines.push(
      'Try each criterion this task covers, by running its check where you can, and tick it in your report ("acceptance"). Approve only when every criterion this task covers is met; for one that is not, ask for changes and say which criterion fails and how.',
    );
  } else {
    lines.push(
      'This is the final check: try every criterion and tick each one in your report ("acceptance"), with what you ran and saw. If one is not met and the fix is small, fix it, test it and tick it; otherwise mark it not met and add a new task for the person who owns that part (newTasks).',
    );
  }
  if (role !== 'make' && parity && opts.canRunCode === false) {
    lines.push(
      'For a criterion with a reference: read the new code and the reference’s code side by side, in every case the reference covers (with and without the optional values), and work out what each would show. Mark it not met when they clearly differ and the job doesn’t ask for the difference; otherwise leave it open, as above. If the reference does something the criterion leaves out, that case counts too.',
    );
  } else if (role !== 'make' && parity) {
    lines.push(
      'For a criterion with a reference: run the new thing and the reference set up the same way, side by side, in every case the reference covers (with and without the optional values), and compare what they show. It is met only when they match, or when the job asks for the difference. If the reference does something the criterion leaves out, that case counts too.',
    );
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Parsing what came back

/** Lenient JSON: tolerates code fences, trailing commas and leading prose. */
export function parseLooseJson(text: string): unknown {
  let t = text.trim();
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(t);
  if (fence) t = fence[1].trim();
  const start = t.search(/[{[]/);
  if (start < 0) throw new Error('no JSON object found');
  t = t.slice(start);
  // cut at the matching closing bracket so trailing prose doesn't break parsing
  let depth = 0;
  let inStr = false;
  let esc = false;
  let end = -1;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === '{' || c === '[') depth++;
    else if (c === '}' || c === ']') {
      depth--;
      if (depth === 0) {
        end = i + 1;
        break;
      }
    }
  }
  if (end > 0) t = t.slice(0, end);
  t = t.replace(/,\s*([}\]])/g, '$1');
  return JSON.parse(t);
}

const asStr = (v: unknown, d = '') => (typeof v === 'string' ? v : v == null ? d : String(v));

/** `tasks`: the board, so a sendBack that names a task with its title reads as just the id. */
export function parseReport(text: string, opts: { tasks?: BoardTask[] } = {}): TurnReport {
  const blocks = [...text.matchAll(/<report>([\s\S]*?)<\/report>/gi)];
  let raw: unknown = null;
  let wellFormed = false;
  let salvaged = false;
  const candidates = blocks.length ? [blocks[blocks.length - 1][1]] : [];
  // Fallback: a bare JSON object with a status field at the end of the reply.
  if (!candidates.length) {
    const lastBrace = text.lastIndexOf('{"status"');
    if (lastBrace >= 0) candidates.push(text.slice(lastBrace));
  }
  for (const c of candidates) {
    try {
      raw = parseLooseJson(c);
      wellFormed = true;
      break;
    } catch {
      // fall through to the heuristic report below
    }
  }
  if ((!raw || typeof raw !== 'object') && candidates.length) {
    // Salvage: models sometimes put unescaped quotes inside "summary", which breaks JSON.
    // The key fields are simple enough to pull out with patterns.
    raw = salvageReport(candidates[0]);
    if (raw) wellFormed = salvaged = true;
  }
  if (!raw || typeof raw !== 'object') {
    const plain = text.replace(/<file[\s\S]*?<\/file>/g, '').trim();
    return {
      status: 'in_progress',
      summary: plain.slice(0, 300) || 'No report was sent.',
      messages: [],
      newTasks: [],
      review: null,
      verified: null,
      question: null,
      concerns: [],
      approach: null,
      acceptance: [],
      interact: null,
      sendBack: [],
      rawStatus: '',
      other: [],
      salvaged: false,
      wellFormed: false,
    };
  }
  const r = raw as Record<string, unknown>;
  const statusRaw = asStr(r.status).trim();
  const st = normalised(statusRaw);
  // A report with a verdict and no status is a finished review or check.
  const hasVerdict = r.review != null || r.verdict != null || r.decision != null;
  const status: TurnReport['status'] = DONE_WORDS.has(st) || (!st && hasVerdict) ? 'done' : st === 'blocked' ? 'blocked' : 'in_progress';
  const messages = Array.isArray(r.messages)
    ? r.messages
        .filter((m): m is Record<string, unknown> => !!m && typeof m === 'object')
        .map((m) => ({ to: asStr(m.to, 'all') || 'all', body: asStr(m.body ?? m.text ?? m.message) }))
        .filter((m) => m.body)
    : [];
  const newTasks = Array.isArray(r.newTasks ?? r.new_tasks)
    ? ((r.newTasks ?? r.new_tasks) as unknown[])
        .filter((t): t is Record<string, unknown> => !!t && typeof t === 'object' && !!(t as Record<string, unknown>).title)
        .map((t) => ({
          title: asStr(t.title),
          description: asStr(t.description),
          assignee: t.assignee ? asStr(t.assignee) : undefined,
          reviewer: t.reviewer ? asStr(t.reviewer) : null,
        }))
    : [];
  const review = readReview(r);
  // Problems: "sendBack" in any case or spelling, and lists of issues, problems or findings.
  const sbKey = Object.keys(r).find((k) => /^send_?back$/i.test(k));
  const sendBack = [
    ...parseSendBack(sbKey ? r[sbKey] : undefined, opts.tasks ?? []),
    ...LIST_KEYS.flatMap((k) => (k in r && (k !== 'comments' || Array.isArray(r[k])) ? parseSendBack(r[k], opts.tasks ?? []) : [])),
  ];
  // Anything else filled in that Orchez has no meaning for: kept, so a check that said something there is asked.
  const other = Object.entries(r)
    .filter(([k, v]) => !KNOWN_KEYS.has(k.toLowerCase()) && !/^send_?back$/i.test(k) && !isEmptyValue(v))
    .map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`.slice(0, 500));
  const question = asStr(r.question).trim().slice(0, 2000) || null;
  return {
    status,
    summary: asStr(r.summary).slice(0, 2000),
    messages,
    newTasks,
    review,
    verified: parseVerified(r.verified ?? r.verifiedBy ?? r.verified_by ?? (r.review as Record<string, unknown> | undefined)?.verified),
    question,
    concerns: parseConcerns(r.concerns ?? r.reservations ?? (r.review as Record<string, unknown> | undefined)?.concerns),
    approach: parseApproach(r.approach),
    acceptance: parseAcceptance(r.acceptance ?? r.acceptanceCriteria ?? (r.review as Record<string, unknown> | undefined)?.acceptance),
    interact: r.interact ?? r.interactions ?? null,
    sendBack,
    rawStatus: statusRaw.slice(0, 100),
    other,
    salvaged,
    wellFormed,
  };
}

/**
 * Ticks as a list of `{id, met, evidence}`, or as an object keyed by id. "met" may be a boolean or
 * a word ("yes", "met", "pass"); anything else is not met. A tick without evidence is not met.
 */
export function parseAcceptance(v: unknown): AcceptanceTick[] {
  const entries: [unknown, unknown][] = Array.isArray(v)
    ? v.map((x) => [x && typeof x === 'object' ? (x as Record<string, unknown>).id : null, x])
    : v && typeof v === 'object'
      ? Object.entries(v as Record<string, unknown>)
      : [];
  const out = new Map<string, AcceptanceTick>();
  for (const [rawId, val] of entries) {
    const id = asStr(rawId).trim().toUpperCase();
    if (!/^A\d{1,2}$/.test(id)) continue;
    const o = (val && typeof val === 'object' ? val : { met: val }) as Record<string, unknown>;
    const m = o.met ?? o.status ?? o.ok ?? o.passed;
    const yes = m === true || (typeof m === 'string' && /^(true|yes|met|pass(ed)?|ok|done)$/i.test(m.trim()));
    const evidence = asStr(o.evidence ?? o.how ?? o.notes ?? o.why).trim().slice(0, 600);
    out.set(id, { id, met: yes && !!evidence, evidence });
  }
  return [...out.values()];
}

/** A level as an agent might write it; anything unclear is worth a look, never info. */
export function noteLevel(v: unknown): NoteLevel {
  const w = typeof v === 'string' ? v.trim().toLowerCase() : '';
  if (/^(block|must|high|critical|error|fail)/.test(w)) return 'blocking';
  if (/^(info|fyi|context|low|minor|note)/.test(w)) return 'info';
  return 'worth-a-look';
}

/**
 * Words that say the change broke or still misses something. An "info" concern with one of
 * these is read as worth a look: a real problem is never folded away by its own label.
 */
const SERIOUS = /\b(regress\w*|breaks?|broke|broken|rais(?:es?|ing)|[A-Z]\w*Error|Traceback|crash\w*|hangs?|data loss|fail\w*|no longer|not met|wrong|incorrect|does(?:n't| not) work|not (?:shown|handled|supported)|new (?:\w+ )?(?:errors?|warnings?|failures?)|(?:label|row|section|output|value|text|entry|field)s? (?:is|are) missing)\b/i;

/** Concerns as strings (worth a look) or as `{text, level}`. */
export function parseConcerns(v: unknown): Concern[] {
  const list = Array.isArray(v) ? v : typeof v === 'string' ? [v] : [];
  const out: Concern[] = [];
  for (const x of list) {
    const o = x && typeof x === 'object' ? (x as Record<string, unknown>) : null;
    const raw = o ? (o.text ?? o.concern ?? o.note ?? o.body) : x;
    const text = (typeof raw === 'string' ? raw : typeof raw === 'number' ? String(raw) : '').trim().slice(0, 500);
    if (!text) continue;
    let level = o ? noteLevel(o.level ?? o.severity ?? o.kind) : 'worth-a-look';
    if (level === 'info' && SERIOUS.test(text)) level = 'worth-a-look';
    out.push({ text, level });
    if (out.length === 8) break;
  }
  return out;
}

/** Statuses that mean the turn is finished. */
const DONE_WORDS = new Set(['done', 'complete', 'completed', 'finished', 'success', 'successful', 'approved', 'passed', 'ok']);
/** Report fields Orchez reads; the verdict's and the problems' own included. */
const KNOWN_KEYS = new Set(['status', 'summary', 'messages', 'question', 'newtasks', 'new_tasks', 'verified', 'verifiedby', 'verified_by', 'interact', 'interactions', 'concerns', 'reservations', 'approach', 'acceptance', 'acceptancecriteria', 'review', 'verdict', 'decision', 'result', 'notes', 'note', 'feedback', 'comments', 'comment', 'issues', 'problems', 'findings', 'reassign']);
/** Top-level lists whose entries are problems, like "sendBack"'s. "comments" only as a list. */
const LIST_KEYS = ['issues', 'problems', 'findings', 'comments'];
/** Fields of a "review" object Orchez reads. */
const REVIEW_KEYS = new Set(['verdict', 'decision', 'result', 'status', 'notes', 'note', 'feedback', 'comments', 'comment', 'reassign', 'verified', 'concerns', 'acceptance']);

const isEmptyValue = (v: unknown) => v == null || v === '' || (Array.isArray(v) && !v.length) || (typeof v === 'object' && !Array.isArray(v) && !Object.keys(v as object).length);

/**
 * The verdict: "review" as an object ({"verdict"|"decision"|"result"|"status": ..., "notes"|"comments": ...})
 * or a plain word ("review": "changes"), or "verdict"/"decision"/"result" at the top level. Notes
 * at the top level go with it. Notes with no verdict, or a "review" with fields Orchez doesn't
 * read ({"approved": false}), are an unclear verdict, quoted whole.
 */
function readReview(r: Record<string, unknown>): TurnReport['review'] {
  const rv = r.review;
  const o = rv && typeof rv === 'object' && !Array.isArray(rv) ? (rv as Record<string, unknown>) : null;
  const first = (x: Record<string, unknown>, keys: string[]) => keys.map((k) => x[k]).find((v) => !isEmptyValue(v));
  let text = o ? textOf(first(o, ['verdict', 'decision', 'result', 'status'])) : typeof rv === 'string' || typeof rv === 'boolean' ? String(rv) : '';
  if (!text) text = textOf(first(r, ['verdict', 'decision', 'result']));
  const topNotes = textOf(first(r, ['notes', 'note', 'feedback', ...(Array.isArray(r.comments) ? [] : ['comments', 'comment'])]));
  const notes = [o ? textOf(first(o, ['notes', 'note', 'feedback', 'comments', 'comment'])) : '', topNotes].map((x) => x.trim()).filter(Boolean).join('\n').slice(0, 2000);
  const odd = o ? Object.entries(o).filter(([k, v]) => !REVIEW_KEYS.has(k) && !isEmptyValue(v)) : [];
  const unread = (rv != null && !o && typeof rv !== 'string' && typeof rv !== 'boolean') || odd.length > 0;
  text = text.trim().slice(0, 200);
  if (!text && !notes && !unread) return null;
  const reassign = o?.reassign ? asStr(o.reassign) : undefined;
  if (unread) return { verdict: 'unclear', text: JSON.stringify(rv).slice(0, 200), notes, ...(reassign ? { reassign } : {}) };
  return { verdict: text ? verdictOf(text) : 'unclear', text, notes, ...(reassign ? { reassign } : {}) };
}

// ---------------------------------------------------------------------------
// Verdicts and problems. Structured fields decide; the words around them never do. A verdict is
// one of a few exact words, and a problem is an entry in "sendBack". Notes beside a clean
// approval are kept and shown to the person as a remark, never read for meaning. What the engine
// does with a report that is neither (turn.ts) asks once, never drops it, never reopens work.

/** Lower case, letters and digits only (and "/" for "n/a"), single spaces: emoji, ":)", "." and "-" go. */
export function normalised(s: string): string {
  return s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}/]+/gu, ' ')
    .replace(/\s*\/\s*/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .trim();
}

const APPROVE_WORDS = new Set(['approve', 'approved', 'lgtm', 'pass', 'passed', 'ok', 'accept', 'accepted']);
const CHANGES_WORDS = new Set(['changes', 'request changes', 'requested changes', 'changes requested', 'needs changes', 'reject', 'rejected', 'fail', 'failed', 'needs work']);

/**
 * A verdict: "approve" (approve, approved, lgtm, pass, passed, ok), "changes" (changes, request
 * changes, reject, fail, needs work...) or "unclear": anything with more words, or a question.
 * Case, punctuation, emoji and spaces don't count.
 */
export function verdictOf(text: string): Verdict {
  if (/[?？]/.test(text)) return 'unclear';
  const n = normalised(text);
  if (APPROVE_WORDS.has(n)) return 'approve';
  if (CHANGES_WORDS.has(n)) return 'changes';
  // "Approved — looks good", "LGTM: no issues": an approving word, a dash or colon, and only a "nothing" phrase.
  const m = /^\s*([^—–:\-]+?)\s*[—–:-]+\s*(.+)$/s.exec(text);
  if (m && APPROVE_WORDS.has(normalised(m[1])) && isNothing(m[2])) return 'approve';
  return 'unclear';
}

/** What a model writes in "sendBack" when there is nothing to send: matched on the whole entry. */
const NOTHING_WORDS = new Set([
  '', 'none', 'n/a', 'na', 'no', 'nothing', 'null', 'nil', 'false', 'empty', 'not applicable',
  'no issues', 'no issues found', 'no problems', 'no problems found', 'no bugs', 'no bugs found', 'none found', 'nothing found',
  'nothing to report', 'nothing to fix', 'nothing to send back', 'nothing wrong',
  'no changes', 'no changes needed', 'no changes required', 'none needed',
  'all good', 'lgtm', 'ok', 'okay', 'looks good', 'looks good to me', '0',
  'all checks pass', 'all checks passed', 'all tests pass', 'all tests passed', 'all steps passed', 'everything works', 'works as expected',
]);

/**
 * An entry that says there is nothing: empty, or made only of a few fixed phrases ("none", "n/a",
 * "All good ✅", "No issues — all good"). The whole entry must be such phrases, nothing else.
 */
export function isNothing(s: string): boolean {
  const n = normalised(s);
  if (NOTHING_WORDS.has(n)) return true;
  const w = n.split(' ');
  // Can the words be cut into "nothing" phrases, end to end?
  const ok: boolean[] = [true];
  for (let i = 1; i <= w.length; i++) ok[i] = false;
  for (let i = 0; i < w.length; i++) {
    if (!ok[i]) continue;
    for (let j = i + 1; j <= w.length && j - i <= 6; j++) if (NOTHING_WORDS.has(w.slice(i, j).join(' '))) ok[j] = true;
  }
  return ok[w.length];
}

/** A board task, for telling a task's title after its id from a problem. */
type BoardTask = { id: string; title: string };

/** Fields a problem's text may come in. */
const TEXT_KEYS = ['notes', 'note', 'why', 'reason', 'issue', 'issues', 'problem', 'problems', 'description', 'details', 'finding', 'message', 'text', 'comment', 'comments', 'summary'];
const TASK_KEYS = ['task', 'taskId', 'task_id', 'id', 'to'];

/**
 * The task an entry names: one id at the start ("T1", "T01", "t1: what is wrong"), and the rest.
 * Two ids ("T1, T2") or no id at the start ("Build the grid") can't be read as one task.
 */
function readTask(s: string): { id: string; rest: string } | { id: null; unreadable: string } | null {
  if (isNothing(s)) return null;
  const ids = new Set((s.match(/\bT\d{1,4}\b/gi) ?? []).map((x) => `T${Number(x.slice(1))}`));
  const lead = /^\s*T(\d{1,4})\b\s*[:(\-–—.,]?\s*([\s\S]*)$/i.exec(s);
  if (!lead || ids.size !== 1) return { id: null, unreadable: s.slice(0, 100) };
  return { id: `T${Number(lead[1])}`, rest: lead[2].replace(/[\s)\]}]+$/, '').trim() };
}

/** The task's own title after its id ("T1 (Build grid)", "T1 — Build the grid (index.html)"): an address, not a problem. */
function isTitle(rest: string, id: string, tasks: BoardTask[]): boolean {
  const title = tasks.find((t) => t.id === id)?.title;
  if (!title) return false;
  const w = (s: string) => new Set(normalised(s.replace(/\([^)]*\)|\[[^\]]*\]|\S+\.\w{1,5}\b/g, ' ')).split(' ').filter(Boolean));
  const a = w(rest);
  const b = w(title);
  if (!a.size) return true;
  const extra = [...a].filter((x) => !b.has(x)).length;
  return extra <= 1 && [...b].filter((x) => !a.has(x)).length <= 1;
}

const clip = (s: string) => s.trim().slice(0, 2000);
const textOf = (v: unknown): string => (Array.isArray(v) ? v.map(textOf).filter(Boolean).join('\n') : v == null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v));

/**
 * The problems in "sendBack": an object ({"task": "T1", "notes": "..."}), a string ("T1: what is
 * wrong", or just what is wrong), a map ({"T1": "what is wrong"}), or a list of these. An entry
 * that is empty or exactly a "nothing" word ("none", "n/a", "All good") is no entry; every other
 * entry is a problem, kept whole. The task's title after its id is only its address.
 */
export function parseSendBack(v: unknown, tasks: BoardTask[] = []): Problem[] {
  if (v == null || v === false) return [];
  if (Array.isArray(v)) return v.flatMap((x) => parseSendBack(x, tasks));
  if (typeof v === 'string') return fromTask(v, null, tasks);
  if (typeof v !== 'object') return v === true ? [{ task: null, notes: '', said: 'true' }] : fromTask(String(v), null, tasks);
  const o = v as Record<string, unknown>;
  const keys = Object.keys(o);
  if (!keys.length) return [];
  if (keys.every((k) => /^T\d{1,4}$/i.test(k))) {
    return keys.flatMap((k) => {
      const x = o[k];
      return x && typeof x === 'object' && !Array.isArray(x) ? parseSendBack({ task: k, ...(x as object) }, tasks) : fromTask(k, textOf(x), tasks, JSON.stringify({ [k]: x }));
    });
  }
  const taskKey = TASK_KEYS.find((k) => k in o);
  const textKey = TEXT_KEYS.find((k) => k in o);
  if (!taskKey && !textKey) return [{ task: null, notes: clip(JSON.stringify(o)), said: JSON.stringify(o).slice(0, 2000) }];
  return fromTask(taskKey ? textOf(o[taskKey]) : '', textKey ? textOf(o[textKey]) : null, tasks, JSON.stringify(o));
}

/** One entry from its task field and its text field (null: it has none). */
function fromTask(taskField: string, text: string | null, tasks: BoardTask[], said?: string): Problem[] {
  const t = readTask(taskField);
  const entry = said ?? taskField;
  if (text !== null && !isNothing(text)) {
    // The text says it; the task field is its address. Words after the id that aren't the title go with it.
    const rest = t?.id && t.rest && !isNothing(t.rest) && !isTitle(t.rest, t.id, tasks) ? `${t.rest}\n` : '';
    return [{ task: t?.id ?? null, notes: clip(rest + text), said: entry.slice(0, 2000), ...(t && t.id === null ? { unreadable: t.unreadable } : {}) }];
  }
  if (!t) return [];
  // A task field Orchez can't read ("T1, T2", "Build the grid") is kept whole.
  if (t.id === null) return [{ task: null, notes: clip(taskField), said: entry.slice(0, 2000), unreadable: t.unreadable }];
  // Only the task field: "T1" asks to send it back; "T1: what is wrong" says what; "T1: none" and
  // "T1 (its title)" with notes that say nothing are no entry.
  if (t.rest && (isNothing(t.rest) || (text !== null && isTitle(t.rest, t.id, tasks)))) return [];
  if (!t.rest && text !== null) return [];
  return [{ task: t.id, notes: clip(t.rest), said: entry.slice(0, 2000) }];
}

/** What a review or a check's report comes to. */
export type Decision =
  /**
   * Approved with no problem listed (`vouches`), or a check that said nothing at all (it doesn't
   * vouch). `remark`: the approval's notes, shown to the person.
   */
  | { kind: 'clean'; remark: string; vouches: boolean }
  /** A failed try, a "changes" verdict: `notes` are what to fix, `problems` what "sendBack" listed. */
  | { kind: 'finding'; notes: string; problems: Problem[] }
  /** Neither: `why`, and everything it sent, quoted. */
  | { kind: 'unclear'; why: string; received: string };

/** Everything a report said about the work, for quoting it back. */
export function quoteReport(report: Pick<TurnReport, 'review' | 'sendBack' | 'summary' | 'status' | 'rawStatus' | 'other'>): string {
  const parts: string[] = [];
  if (report.status !== 'done' || !DONE_WORDS.has(normalised(report.rawStatus))) parts.push(`status ${JSON.stringify(report.rawStatus || '(none)')}`);
  if (report.review?.text) parts.push(`verdict ${JSON.stringify(report.review.text)}`);
  if (report.review?.notes) parts.push(`notes ${JSON.stringify(report.review.notes)}`);
  if (report.sendBack.length) parts.push(`sendBack ${report.sendBack.map((p) => JSON.stringify(p.said)).join(', ')}`);
  for (const o of report.other) parts.push(JSON.stringify(o));
  if (!report.review?.text) parts.push(`no verdict; summary ${JSON.stringify(report.summary)}`);
  return parts.join('; ');
}

/**
 * The one decision for reviews and checks alike, from structured fields only:
 * - Orchez's try failed: a finding.
 * - The verdict is "changes": a finding.
 * - "approve", no problem listed, finished (for a review: not blocked), and the report read as
 *   JSON: clean, and it vouches. Its notes are a remark for the person.
 * - A check that said nothing at all (no verdict, no problems, no other fields, its JSON whole,
 *   and not asked before): clean, so nothing is reopened and no round used, but it doesn't vouch.
 * - Anything else is unclear.
 */
export function decide(
  report: Pick<TurnReport, 'status' | 'review' | 'sendBack' | 'summary' | 'rawStatus' | 'other' | 'salvaged'>,
  kind: 'review' | 'check',
  tried: 'passed' | 'failed' | 'error' | 'invalid' | null,
  opts: { asked?: boolean } = {},
): Decision {
  const v = report.review;
  const problems = report.sendBack;
  const unclear = (why: string): Decision => ({ kind: 'unclear', why, received: quoteReport(report) });
  const broken = 'Orchez could not read your report as JSON (check the quotes inside your text)';
  if (tried === 'failed' || v?.verdict === 'changes') return { kind: 'finding', notes: v?.notes ?? '', problems };
  if (v?.verdict === 'unclear') return unclear(v.text ? `the verdict ${JSON.stringify(v.text)} is neither "approve" nor "changes"` : 'it gave notes but no verdict');
  if (v?.verdict === 'approve') {
    if (problems.length) return unclear('it approved and also listed problems');
    if (kind === 'review' ? report.status === 'blocked' : report.status !== 'done') return unclear(`it approved, but its status was ${JSON.stringify(report.rawStatus || '(none)')}`);
    if (report.salvaged) return unclear(broken);
    // A remark that only says "none" or "LGTM" says nothing to show.
    return { kind: 'clean', remark: isNothing(v.notes) ? '' : v.notes.trim(), vouches: true };
  }
  if (kind === 'review') return unclear('there was no verdict');
  if (problems.length) return unclear('it listed problems without the verdict "changes"');
  if (report.other.length) return unclear(`it gave no verdict, and also sent ${report.other.map((o) => JSON.stringify(o)).join(', ')}`);
  if (report.salvaged) return unclear(broken);
  if (opts.asked) return unclear('it still gave no verdict');
  return { kind: 'clean', remark: '', vouches: false };
}

/** What to send instead, for the ask. */
export function askToSay(kind: 'review' | 'check'): string {
  return kind === 'review'
    ? 'Send exactly one of these, as valid JSON: "status": "done" with "review": {"verdict": "approve"} if the work is done (a remark for the person can go in "notes"), or "status": "done" with "review": {"verdict": "changes", "notes": "what must change"}.'
    : 'Send exactly one of these, as valid JSON: "status": "done" with "review": {"verdict": "approve"} and no "sendBack" if nothing is wrong (a remark for the person can go in "notes"), or "status": "done" with "review": {"verdict": "changes"} and one "sendBack" entry per problem, such as "sendBack": [{"task": "T1", "notes": "what is wrong"}].';
}

/** `{"method": "executed", "how": "..."}`, or a plain string such as "executed: ran node test.js". */
export function parseVerified(v: unknown): Verification | null {
  let method = '';
  let how = '';
  if (typeof v === 'string') {
    const m = /^\s*(executed|interacted|tried|rendered|read)\b[\s:,.-]*([\s\S]*)$/i.exec(v);
    if (!m) return null;
    method = m[1];
    how = m[2];
  } else if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    method = asStr(o.method ?? o.by ?? o.how_verified);
    how = asStr(o.how ?? o.details ?? o.notes);
  } else {
    return null;
  }
  const word = method.trim().toLowerCase();
  const normal: VerifyMethod | null = /^(executed|ran|run|tested)/.test(word) ? 'executed' : /^(interact|tried|clicked|pressed)/.test(word) ? 'interacted' : /^(rendered|page|screenshot|looked)/.test(word) ? 'rendered' : /^(read|reading|traced|code[- ]?review)/.test(word) ? 'read' : null;
  return normal ? { method: normal, how: how.trim().slice(0, 1000) } : null;
}

function salvageReport(text: string): Record<string, unknown> | null {
  const status = /"status"\s*:\s*"(\w+)"/.exec(text)?.[1];
  if (!status) return null;
  const field = (name: string) => {
    const m = new RegExp(`"${name}"\\s*:\\s*"([\\s\\S]*?)"\\s*(?:,\\s*"\\w+"\\s*:|\\})`).exec(text);
    return m ? m[1].replace(/\\"/g, '"').replace(/\\n/g, '\n') : '';
  };
  const verdict = /"verdict"\s*:\s*"([^"]{0,80})"/.exec(text)?.[1];
  const method = /"method"\s*:\s*"(\w+)"/.exec(text)?.[1];
  // The problems, if their own JSON is whole; else whatever is there, kept as text.
  const sb = /"(send_?back|issues|problems|findings)"\s*:\s*/i.exec(text);
  let sendBack: unknown;
  if (sb) {
    const rest = text.slice(sb.index + sb[0].length);
    const str = /^"((?:[^"\\]|\\.)*)"/.exec(rest);
    try {
      sendBack = str ? JSON.parse(str[0]) : /^[[{]/.test(rest) ? parseLooseJson(rest) : rest.slice(0, 500);
    } catch {
      sendBack = rest.slice(0, 500);
    }
  }
  return {
    status,
    summary: field('summary'),
    question: field('question') || undefined,
    review: verdict ? { verdict, notes: field('notes') } : undefined,
    verified: method ? { method, how: field('how') } : undefined,
    ...(sb ? { sendBack } : {}),
  };
}

export function parseFileBlocks(text: string): FileWrite[] {
  const out: FileWrite[] = [];
  // A block ends at the last </file> before the next <file ...> or the final <report>, so
  // content that itself mentions </file> (docs about markup, this protocol...) stays whole.
  const openers = [...text.matchAll(/<file\s+path=["']([^"']+)["']\s*>(?:\r?\n)?/g)];
  const report = text.lastIndexOf('<report>');
  openers.forEach((m, i) => {
    const start = m.index! + m[0].length;
    let end = i + 1 < openers.length ? openers[i + 1].index! : text.length;
    if (report >= start && report < end) end = report;
    const close = text.lastIndexOf('</file>', end - '</file>'.length);
    if (close < start) return; // unterminated: don't guess
    let content = text.slice(start, close);
    // Models often wrap the content in a code fence inside the block.
    const fenced = /^\s*```[\w-]*(\r?\n)([\s\S]*?)\r?\n```\s*$/.exec(content);
    if (fenced) content = fenced[2] + fenced[1];
    out.push({ path: m[1].trim(), content });
  });
  return out;
}
