import type { Store } from './store.ts';
import type { RunEvent, Task } from './types.ts';
import { parseConcerns, type NoteLevel, type VerifyMethod } from './protocol.ts';
import { countsText, flakyTests, judgeSuite, type SuiteRecord, type SuiteVerdict } from './suite.ts';
import type { Toolchain } from './toolchains.ts';
import { proofState, type TestProof } from './proof.ts';
import type { TriedStep } from './interact.ts';

/** An interaction check as the report shows it: the steps Orchez tried, with a screenshot each. */
export interface TaskTry {
  /** The screenshots' folder (GET /api/runs/:id/checks/:id/:shot), or null when nothing ran. */
  id: string | null;
  entry: string;
  outcome: 'passed' | 'failed' | 'error' | 'invalid';
  error: string | null;
  steps: TriedStep[];
  skipped: number;
}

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
  /** The check relied on a recorded run of the test suite on exactly this code instead of running it again. */
  reused?: { by: string; command: string; commit: string; counts: string };
  /** The steps Orchez tried on the page for this check, if it was asked to. */
  interaction?: TaskTry | null;
  /** A final check that didn't need a turn: this task's review already ran the work on the same code. */
  coveredBy?: string;
  /** Nobody reviewed this task (or its review only read it): the final check that covers it (it waited for it). */
  inFinalCheck?: string | null;
}

/**
 * Something to read before relying on the result. A blocking or worth-a-look note makes a
 * finished run "Done, with notes"; info notes are shown folded away and leave it green.
 */
export interface RunNote {
  kind: 'concern' | 'flaky' | 'new-failures' | 'untested' | 'acceptance' | 'hygiene' | 'proof';
  level: NoteLevel;
  taskId?: string;
  by?: string;
  text: string;
}

/** The notes that make a finished run amber: blocking first, then worth a look. */
export function amberNotes(notes: RunNote[]): RunNote[] {
  return [...notes.filter((n) => n.level === 'blocking'), ...notes.filter((n) => n.level === 'worth-a-look')];
}

/** The project's test suite in this run: before it started, and on the final code. */
export interface SuiteSummary {
  command: string;
  /** The run on the starting commit. Outcome "error" says why it couldn't run (`why`). Null while it is still running. */
  baseline: SuiteRecord | null;
  /** Tests that already failed on the starting commit. */
  alreadyFailing: string[];
  /** The latest recorded run on the final code, judged against the baseline. */
  final: { record: SuiteRecord; verdict: SuiteVerdict } | null;
  /** Tests that gave different results on the same code. */
  flaky: string[];
  /** The tree the run ended on, once it has finished (or when the caller says). */
  finalTree?: string;
}

/** One acceptance criterion and the latest check's tick of it. */
export interface AcceptanceItem {
  id: string;
  text: string;
  /** met: a check saw it work; not-met: a check saw it fail; open: no check ticked it. */
  state: 'met' | 'not-met' | 'open';
  evidence: string;
  /** Who ticked it, and on which task's check. */
  by: string | null;
  taskId: string | null;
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
  /** What the person should read before relying on the result (amber). */
  notes: RunNote[];
  /** Test-suite runs, for runs in a project with a test command. */
  suite: SuiteSummary | null;
  /** The job's acceptance criteria and how the checks ticked them. Empty when the run has none. */
  acceptance: AcceptanceItem[];
  /** The Python versions and checkers Orchez prepared for the team, and what it couldn't. Null when it prepared none. */
  toolchain: Toolchain | null;
  /** Every try on the page, oldest first: also the failed ones that sent work back. */
  tries: (TaskTry & { taskId: string; by: string | null; at: number })[];
  /**
   * What reviewers and checkers wrote beside a clean approval, oldest first: for the person to
   * read. Orchez never reads meaning into them, so they never send work back.
   */
  remarks: { taskId: string; by: string | null; text: string; at: number }[];
}

const STRONG = new Set<VerifyMethod>(['executed', 'interacted', 'rendered']);

function tryOf(data: Record<string, unknown>): TaskTry | null {
  const i = data.interaction as (TaskTry & { request?: unknown }) | undefined;
  if (!i || typeof i !== 'object') return null;
  return { id: i.id ?? null, entry: i.entry, outcome: i.outcome, error: i.error ?? null, steps: i.steps ?? [], skipped: i.skipped ?? 0 };
}


/** The check that counts for a task: the review that approved it, or a check task's own report. */
function checkOf(task: Task, events: RunEvent[]): RunEvent | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.taskId !== task.id) continue;
    if (e.data.kind === 'review' && e.data.verdict === 'approve') return e;
    // A check turn that found something wrong (a failed try, or work it sent back) never
    // vouches for anything, even if the task was later marked done by hand.
    if (task.kind === 'check' && e.data.kind !== 'review' && e.data.status === 'done') {
      if (e.data.found || e.data.sentBack || e.data.vouches === false || (e.data.interaction as { outcome?: string } | undefined)?.outcome === 'failed') return null;
      return e;
    }
  }
  return null;
}

/**
 * A done work task without an approving review of its own (nobody reviewed it), or whose review
 * only read it, is covered by a
 * finished check task that waited for it (`dependsOn`), as long as that check's vouching turn came
 * after the task's last turn, reviews included: a check can't vouch for work changed after it
 * looked. A task with no turn at all was marked done by hand, and nobody's work is covered.
 */
function coverOf(task: Task, tasks: Task[], events: RunEvent[]): { taskId: string; event: RunEvent } | null {
  if (task.kind !== 'work') return null;
  const lastTurn = events.reduce((n, e) => (e.taskId === task.id ? Math.max(n, e.seq) : n), -1);
  if (lastTurn < 0) return null;
  for (const c of tasks) {
    if (c.kind !== 'check' || c.status !== 'done' || !c.dependsOn.includes(task.id)) continue;
    const e = checkOf(c, events);
    if (e && e.seq > lastTurn) return { taskId: c.id, event: e };
  }
  return null;
}

const methodOf = (e: RunEvent) => (e.data.verified as { method?: VerifyMethod } | undefined)?.method;

export function runReport(store: Store, runId: string, opts: { finalTree?: string } = {}): RunReport {
  const tasks = store.getTasks(runId);
  // Only turn ends matter, and the app asks again after every event, so read only those.
  const events = store.eventsOfType(runId, 'turn.end');
  const verified: RunReport['verified'] = [];
  const notVerified: RunReport['notVerified'] = [];
  const notes: RunNote[] = [];
  const covered = coveredChecks(store, runId);
  for (const t of tasks) {
    if (t.status !== 'done') continue;
    const own = checkOf(t, events);
    // A final check Orchez marked done without a turn: its review's run of the same code stands in.
    const skipped = !own ? covered.get(t.id) : undefined;
    if (skipped) {
      const review = verified.find((v) => v.taskId === skipped.taskId);
      if (review) {
        verified.push({ ...review, taskId: t.id, title: t.title, coveredBy: skipped.taskId, how: `Skipped: ${skipped.taskId}'s review already ran the work on this exact code.` });
        continue;
      }
    }
    // Work nobody reviewed, or a review that only read it, is covered by a final check that did
    // better after it (ran the work, tried or opened the page).
    const found = own && STRONG.has(methodOf(own)!) ? null : coverOf(t, tasks, events);
    const cover = found && (!own || STRONG.has(methodOf(found.event)!)) ? found : null;
    const e = cover?.event ?? own;
    const v = (e?.data.verified ?? null) as { method?: VerifyMethod; how?: string; stated?: boolean; downgraded?: string; reused?: CheckedTask['reused'] } | null;
    const base = {
      taskId: t.id,
      title: t.title,
      by: e?.agentId ?? null,
      how: v?.how ?? '',
      stated: !!v?.stated,
      downgraded: v?.downgraded ?? null,
      interaction: e ? tryOf(e.data) : null,
      ...(cover ? { inFinalCheck: cover.taskId } : {}),
      ...(v?.reused ? { reused: v.reused } : {}),
    };
    if (v?.method && STRONG.has(v.method)) verified.push({ ...base, method: v.method });
    // Approved before 0.2.0 recorded methods, or marked done by hand: nobody said how.
    else notVerified.push({ ...base, method: e ? (v?.method ?? 'read') : 'none' });
    // Stored as {text, level} since levels came in; older runs stored plain strings (worth a look).
    // The task's own check's concerns: a covering final check's are listed under that check.
    for (const c of parseConcerns(own?.data.concerns)) notes.push({ kind: 'concern', level: c.level, taskId: t.id, by: own!.agentId ?? undefined, text: c.text });
  }
  const suite = suiteSummary(store, runId, opts.finalTree);
  // Flaky tests are worth a look: Orchez can't tell whether the change made them so.
  if (suite?.flaky.length) notes.push({ kind: 'flaky', level: 'worth-a-look', text: `Tests gave different results on the same code, so they are flaky: ${listOf(suite.flaky)}.` });
  const final = suite?.final;
  if (final?.verdict.state === 'new-failures') {
    const f = final.verdict.newFailures;
    // Failures that are all in tests Orchez saw flake are worth a look; any other is blocking.
    const flaky = new Set(suite!.flaky);
    notes.push({ kind: 'new-failures', level: f.every((x) => flaky.has(x)) ? 'worth-a-look' : 'blocking', by: final.record.by, text: `${f.length} test${f.length === 1 ? '' : 's'} failed on the final code that passed before this run: ${listOf(f)}.` });
  } else if (final?.verdict.state === 'unknown' && final.record.outcome !== 'passed') {
    // Failing, or not finishing, with nothing to compare against: never quietly green.
    const r = final.record;
    notes.push({
      kind: 'new-failures',
      level: 'blocking',
      by: r.by,
      text:
        r.outcome === 'error'
          ? `The last run of the tests on the final code didn’t give results (${r.why ?? 'no reason given'}).`
          : `Tests fail on the final code${r.failing.length ? ` (${listOf(r.failing)})` : ` (${countsText(r.counts)})`}, and Orchez can’t tell whether they failed before this run.`,
    });
  }
  if (suite && !final && suite.finalTree && suite.finalTree !== suite.baseline?.tree && verified.length) {
    // The checks ran something, but not the whole suite on the code the run ends with. (A run
    // that ran nothing at all is "not tested" already.)
    notes.push({ kind: 'untested', level: 'worth-a-look', text: `Nobody ran \`${suite.command}\` on the final code, so Orchez can’t say its tests pass there.` });
  }
  // Orchez's maintainability look at the final code, when it is the code the run ended with.
  const hygiene = store.eventsOfType(runId, 'hygiene.checked').at(-1);
  const finalTree = opts.finalTree ?? (store.eventsOfType(runId, 'run.status').filter((e) => e.data.status === 'done' && typeof e.data.tree === 'string').at(-1)?.data.tree as string | undefined);
  if (hygiene && Array.isArray(hygiene.data.findings) && (!finalTree || hygiene.data.tree === finalTree)) {
    // A binary file may be the work (an image the job asked for), so it is only for information
    // here; the review was already asked about it. A tool's cache never is.
    for (const f of hygiene.data.findings as { kind?: string; text: string }[]) notes.push({ kind: 'hygiene', level: f.kind === 'binary-file' ? 'info' : 'worth-a-look', text: f.text });
    // Imports Orchez couldn't look at are about this computer's Python, not the work: for information.
    const unread = Array.isArray(hygiene.data.importsUnread) ? (hygiene.data.importsUnread as string[]) : [];
    // Nothing could be looked at (git failed, or the look failed part way): one note for all of it.
    if (hygiene.data.strayChecked === false && hygiene.data.patternsChecked === false && hygiene.data.importsChecked !== true) {
      notes.push({ kind: 'hygiene', level: 'info', text: 'Orchez couldn’t run its second look at the final code, so unused or doubled imports, files still on a pattern the change removed, and new caches or binary files went unchecked.' });
    } else {
      if (hygiene.data.importsChecked === false) notes.push({ kind: 'hygiene', level: 'info', text: 'Orchez couldn’t check Python imports in the final code (Python 3.8 or newer is missing here, or it failed).' });
      else if (unread.length) notes.push({ kind: 'hygiene', level: 'info', text: `Orchez couldn’t read the imports in ${unread.length} Python file${unread.length === 1 ? '' : 's'} of the final code (${listOf(unread)}).` });
      if (hygiene.data.strayChecked === false) notes.push({ kind: 'hygiene', level: 'info', text: 'Orchez couldn’t tell whether the final code adds binary files (git’s list of them failed).' });
      if (hygiene.data.patternsChecked === false) notes.push({ kind: 'hygiene', level: 'info', text: 'Orchez couldn’t look for files in the final code still on a pattern the change removed (git failed, or its output was too large).' });
    }
  }
  // New tests that pass on the starting code too can't tell the change from no change.
  const proofs = new Map(store.eventsOfType(runId, 'tests.proof').map((e) => [e.taskId, e.data as unknown as TestProof]));
  for (const [taskId, p] of proofs) {
    if (proofState(p) !== 'unproven' || !tasks.some((t) => t.id === taskId && t.status === 'done')) continue;
    // A test that can't fail is never folded away.
    notes.push({ kind: 'proof', level: 'worth-a-look', ...(taskId ? { taskId } : {}), text: `None of the new or changed tests (${p.files.join(', ')}) fail on the starting code, so none of them shows the change is needed.` });
  }
  const acceptance = acceptanceOf(store, runId, events);
  for (const a of acceptance) {
    if (a.state === 'met') continue;
    notes.push(
      a.state === 'not-met'
        ? { kind: 'acceptance', level: 'blocking', ...(a.taskId ? { taskId: a.taskId } : {}), ...(a.by ? { by: a.by } : {}), text: `${a.id} is not met: ${a.text}${a.evidence ? ` (${a.evidence})` : ''}` }
        : { kind: 'acceptance', level: 'worth-a-look', text: `No check confirmed ${a.id}: ${a.text}` },
    );
  }
  // A concern filed as info that names a criterion still open or failing is about the job: it
  // is worth a look at least.
  const unmet = acceptance.filter((a) => a.state !== 'met').map((a) => a.id);
  for (const n of notes) {
    if (n.kind === 'concern' && n.level === 'info' && unmet.some((id) => new RegExp(`\\b${id}\\b`).test(n.text))) n.level = 'worth-a-look';
  }
  const requests = openQuestions(tasks);
  const tries = events.flatMap((e) => {
    const x = tryOf(e.data);
    return x && e.taskId ? [{ ...x, taskId: e.taskId, by: e.agentId ?? null, at: e.createdAt }] : [];
  });
  const remarks: RunReport['remarks'] = [];
  for (const e of events) {
    if (typeof e.data.remark !== 'string' || !e.taskId) continue;
    const text = e.data.remark;
    // The latest remark of each agent on each task: a later approval's replaces an earlier one's.
    const same = remarks.findIndex((r) => r.taskId === e.taskId && r.by === (e.agentId ?? null));
    if (same >= 0) remarks.splice(same, 1);
    remarks.push({ taskId: e.taskId, by: e.agentId ?? null, text, at: e.createdAt });
  }
  return { tested: verified.length > 0, verified, notVerified, requests, notes, suite, acceptance, toolchain: toolchainOf(store, runId), tries, remarks };
}

/** Each criterion with the latest tick a review or check gave it. */
export function acceptanceOf(store: Store, runId: string, turnEnds: RunEvent[] = store.eventsOfType(runId, 'turn.end')): AcceptanceItem[] {
  const criteria = store.getRun(runId)?.acceptance ?? [];
  if (!criteria.length) return [];
  const latest = new Map<string, { met: boolean; evidence: string; by: string | null; taskId: string | null }>();
  for (const e of turnEnds) {
    const ticks = e.data.acceptance;
    if (!Array.isArray(ticks)) continue;
    for (const t of ticks as { id?: unknown; met?: unknown; evidence?: unknown }[]) {
      if (typeof t?.id !== 'string') continue;
      latest.set(t.id, { met: t.met === true, evidence: typeof t.evidence === 'string' ? t.evidence : '', by: e.agentId, taskId: e.taskId });
    }
  }
  return criteria.map((c) => {
    const t = latest.get(c.id);
    return { id: c.id, text: c.text, state: !t ? 'open' : t.met ? 'met' : 'not-met', evidence: t?.evidence ?? '', by: t?.by ?? null, taskId: t?.taskId ?? null };
  });
}

const listOf = (items: string[], max = 5) => (items.length <= max ? items.join(', ') : `${items.slice(0, max).join(', ')} and ${items.length - max} more`);

/** Final checks Orchez marked done without a turn, with the task whose review covered them. */
function coveredChecks(store: Store, runId: string): Map<string, { taskId: string }> {
  const out = new Map<string, { taskId: string }>();
  for (const e of store.eventsOfType(runId, 'task.updated')) {
    if (e.taskId && typeof e.data.coveredBy === 'string') out.set(e.taskId, { taskId: e.data.coveredBy });
    else if (e.taskId && e.data.by === 'user') out.delete(e.taskId);
  }
  return out;
}

/** What Orchez prepared for the run's agents (the latest `toolchain.ready`), or null. */
export function toolchainOf(store: Store, runId: string): Toolchain | null {
  return (store.eventsOfType(runId, 'toolchain.ready').at(-1)?.data as unknown as Toolchain | undefined) ?? null;
}

export function suiteRecords(store: Store, runId: string): SuiteRecord[] {
  return store.eventsOfType(runId, 'suite.run').map((e) => e.data as unknown as SuiteRecord);
}

export function suiteBaseline(store: Store, runId: string): SuiteRecord | null {
  return (store.eventsOfType(runId, 'suite.baseline').at(-1)?.data as unknown as SuiteRecord | undefined) ?? null;
}

/** The test suite's story in a project run: before, after, flaky. Null for runs without a test command. */
export function suiteSummary(store: Store, runId: string, finalTreeNow?: string): SuiteSummary | null {
  const run = store.getRun(runId);
  const command = run?.project?.testCommand;
  if (!command) return null;
  const baseline = suiteBaseline(store, runId);
  const records = suiteRecords(store, runId);
  // The final code: the tree the run ended on (recorded when it finished), else the newest recorded run.
  const finalTree = finalTreeNow ?? (store.eventsOfType(runId, 'run.status').filter((e) => e.data.status === 'done' && typeof e.data.tree === 'string').at(-1)?.data.tree as string | undefined);
  const onFinal = records.filter((r) => r.command === command && (finalTree ? r.tree === finalTree : true));
  const last = onFinal.at(-1);
  return {
    command,
    baseline,
    alreadyFailing: baseline && baseline.outcome === 'failed' ? baseline.failing : [],
    final: last ? { record: last, verdict: judgeSuite(last, baseline) } : null,
    flaky: flakyTests([...(baseline ? [baseline] : []), ...records]),
    ...(finalTree ? { finalTree } : {}),
  };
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
export function doneNote(report: Pick<RunReport, 'tested' | 'notVerified'> & Partial<Pick<RunReport, 'notes'>>): string {
  if (!report.tested) return 'Every task is done, but nobody ran the work or opened the page. Try it yourself before you rely on it.';
  const amber = amberNotes(report.notes ?? []);
  const info = (report.notes?.length ?? 0) - amber.length;
  const more = info ? ` (and ${info} for information)` : '';
  if (amber.length) {
    const blocking = amber.filter((n) => n.level === 'blocking').length;
    return `Every task is done and the checks ran the work, with ${amber.length} note${amber.length === 1 ? '' : 's'} to read before you rely on it${blocking ? `, ${blocking} of them blocking` : ''}${more}.`;
  }
  if (report.notVerified.length) return `Every task is done. Some work was run or opened; ${report.notVerified.length} task${report.notVerified.length === 1 ? ' was' : 's were'} only read${info ? `. ${info} note${info === 1 ? '' : 's'} for information` : ''}.`;
  return `Every task is done, and the checks ran the work or opened the page${info ? `; ${info} note${info === 1 ? '' : 's'} for information` : ''}.`;
}
