import { copyFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { hostname } from 'node:os';
import { basename, join } from 'node:path';
import type { Agent, Run, Task, TaskAnswer, TaskStatus } from './types.ts';
import type { Provider } from './providers/types.ts';
import { ProviderError, canReadFiles, codeAccessOf } from './providers/types.ts';
import type { ProviderRegistry } from './providers/index.ts';
import { scrubSecrets } from './providers/api/common.ts';
import type { Store } from './store.ts';
import { isRecordedProcess, type Lock } from './lease.ts';
import type { WorkPick } from './scheduler.ts';
import { TURN_FOLDER, Workspace, dirtyMainNote, git } from './git.ts';
import { slugify } from './prompt.ts';
import { askToSay, buildBriefing, decide, parseFileBlocks, parseReport, protocolInstructions, type Decision, type Problem, type TurnKind, type TurnReport, type Verification } from './protocol.ts';
import { turnAbilities } from './abilities.ts';
import { formatPageCheck, type PageRenderer } from './render.ts';
import { findEntryPage, pageFilesByKind } from './site.ts';
import { exercisesPage, parseSteps, tryFailureNote, trySummary, type PageTry, type Step } from './interact.ts';
import type { CodeAccess, SandboxPolicy } from './sandbox.ts';
import { linkEnvs, passiveLeftovers, projectRules, unlinkEnvs } from './project.ts';
import { baselineBriefing, countsText, evidenceBriefing, finalSuiteStep, judgeSuite, reusableEvidence, suiteOutcome, testSettingsFiles, type SuiteRecord, type SuiteRunner } from './suite.ts';
import { suiteBaseline, suiteRecords, toolchainOf } from './report.ts';
import { toolchainRules } from './toolchains.ts';
import { runSecondLook, secondLookBriefing } from './hygiene.ts';
import { proofBriefing, proveTests, provesWithPytest, type TestProof } from './proof.ts';
import { approachBriefing, suggestedApproach, type ApproachRecord } from './approach.ts';

/** A turn waits at most this long for Orchez's toolchains, then runs with what is there. */
export const TOOLCHAIN_WAIT_MS = 10 * 60_000;

export interface TurnContext {
  store: Store;
  providers: ProviderRegistry;
  /** Serialises git operations on one run's repository, across processes. */
  gitLock: Lock;
  /** The lease owner id of the engine running this turn. */
  owner: string;
  /** The Orchez home (database and every run): never readable from a sandboxed turn. */
  home: string;
  /** Opens web pages for checks; null when there is no Chrome. */
  renderer: PageRenderer | null;
  /** True while Orchez is still running the test suite on the run's starting commit. */
  baselinePending?: (runId: string) => boolean;
  /** Orchez's own sandbox for test runs (suite.ts), or null where it has none. */
  suiteRunner?: SuiteRunner | null;
  /** Ports Orchez's test runs must not reach (the daemon's, its page servers', Chrome's DevTools). */
  closedPorts?: () => number[];
  /** While Orchez is still preparing the run's interpreters and checkers: settles when it's done. */
  toolchainPending?: (runId: string) => Promise<void> | undefined;
  /** How long a turn waits for them (default TOOLCHAIN_WAIT_MS). */
  toolchainWaitMs?: number;
}

/** Above this, the starting commit's suite was too slow to run again after every maker's turn. */
export const QUICK_SUITE_MS = 120_000;

/**
 * Does Orchez run the project's suite itself on the code a maker hands over? Only where it has a
 * sandbox, checks are on, and the suite ran on the starting commit, in under two minutes.
 */
function orchezRunsSuite(ctx: TurnContext, run: Run, baseline: SuiteRecord | null): boolean {
  // With the plain shell (allowShell) the maker's folder has no links to installed dependencies.
  return !!ctx.suiteRunner && run.settings.verify && !run.settings.allowShell && !!run.project?.testCommand && !!baseline && baseline.outcome !== 'error' && (baseline.ms ?? Infinity) <= QUICK_SUITE_MS;
}

/**
 * What a turn may touch when it runs code in the provider's sandbox. `readOnly` are folders it
 * may also read: the installed dependencies of the person's project, linked into the worktree.
 */
export function sandboxPolicy(home: string, ws: Workspace, agentId: string, readOnly: string[] = []): SandboxPolicy {
  const root = ws.worktree(agentId);
  // main/ holds the run's repository; the worktree's own `.git` file points git at it. Both are
  // read by Orchez's unsandboxed git after the turn, so an agent must not be able to change them.
  return { root, denyRead: [home], denyWrite: [ws.repo, join(root, '.git'), ...readOnly], ...(readOnly.length ? { allowRead: readOnly } : {}) };
}

/**
 * A check that says it clicked, typed or pressed keys: only an interaction check can back that.
 * Not the words used about the page itself: a "pressed state", aria-pressed, a "typed array",
 * "typed values" (but "typed values into the form" is typing).
 */
const SAYS_TRIED =
  /(?<![-\w])(?<!(?:strongly|statically|dynamically|loosely) )(?:(?:clicked|tapped)\b(?![\s-]+(?:states?|styles?|look|appearance|variant|class(?:es)?|attributes?|css)\b)|(?:pressed|typed)\b(?![\s-]+(?:states?|styles?|look|appearance|arrays?|variant|class(?:es)?|attributes?|css|colou?rs?)\b)(?![\s-]+values?\b(?![\s,]+(?:into|in|on)\b)))|\b(?:keyboard (?:works|worked)|arrow keys? (?:work|worked|move|moved))\b/i;

/**
 * Hold a review to what really happened on its turn. A claim to have run code on a turn that
 * ran no command, or to have looked at a page Orchez never opened, counts as reading only.
 * Clicking, typing and pressing keys count only when Orchez tried the steps and every one
 * passed (`tried`); a passing try counts even if the agent undersold it.
 */
export function checkClaim(
  claimed: Verification | null,
  facts: { code: CodeAccess; commandsRun?: number; pageChecked: boolean; tried?: boolean; reusable?: SuiteRecord | null },
): { verified: Verification; stated: boolean; downgraded: string | null; reused?: SuiteRecord } {
  if (facts.tried && claimed?.method !== 'executed') {
    // Orchez saw every step pass; anything weaker than running the code becomes "tried".
    return { verified: { method: 'interacted', how: claimed?.how ?? '' }, stated: !!claimed, downgraded: null };
  }
  if (!claimed) return { verified: { method: 'read', how: '' }, stated: false, downgraded: null };
  // Running nothing is fine when Orchez recorded a passing run of the suite on exactly this code
  // and showed it to the check: that run is the execution, and it says whose it was.
  if (claimed.method === 'executed' && facts.reusable && (facts.code === 'none' || !facts.commandsRun)) {
    return { verified: claimed, stated: true, downgraded: null, reused: facts.reusable };
  }
  if (claimed.method === 'interacted' && !facts.tried) {
    return {
      verified: { method: facts.pageChecked ? 'rendered' : 'read', how: claimed.how },
      stated: true,
      downgraded: 'it said it tried the page, but Orchez did not try the page with passing steps on this turn',
    };
  }
  if (claimed.method === 'rendered' && facts.pageChecked && SAYS_TRIED.test(claimed.how)) {
    return { verified: { method: 'read', how: claimed.how }, stated: true, downgraded: 'it said it tried the page (clicked, typed or pressed keys), but Orchez ran no steps for it' };
  }
  if (claimed.method === 'executed' && (facts.code === 'none' || facts.commandsRun === 0)) {
    // It ran nothing itself, but Orchez saw its steps pass on the page.
    if (facts.tried) return { verified: { method: 'interacted', how: claimed.how }, stated: true, downgraded: null };
    return {
      verified: { method: 'read', how: claimed.how },
      stated: true,
      downgraded: facts.code === 'none' ? 'it said it ran the work, but it could not run anything on this turn' : 'it said it ran the work, but it ran no command on this turn',
    };
  }
  if (claimed.method === 'rendered' && !facts.pageChecked) {
    return { verified: { method: 'read', how: claimed.how }, stated: true, downgraded: 'it said it looked at the page, but Orchez did not open one on this turn' };
  }
  return { verified: claimed, stated: true, downgraded: null };
}

/** This process no longer drives the run: another one took it over. Touch nothing. */
class LeaseLost extends Error {
  constructor() {
    super('Another process took over this run.');
  }
}

/** The agent was removed from the team while it worked. */
class Removed extends Error {}

/**
 * One agent turn: sync the agent's worktree with main, brief it, run the provider, apply
 * file changes, commit, merge, then move the task on the board. Any failure puts the task
 * back where it was and pauses the run with a readable note; nothing is half-applied
 * on the board. Partial file work stays in the agent's own worktree.
 *
 * Before anything that changes shared state, the turn checks that this process still holds
 * the run's lease. And it only moves the task if nobody else changed it during the turn.
 */
export async function runTurn(ctx: TurnContext, runId: string, pick: WorkPick, signal: AbortSignal): Promise<void> {
  const { store } = ctx;
  const emit = store.addEvent.bind(store);
  const owns = () => store.ownsRun(runId, ctx.owner);
  const run = store.getRun(runId);
  const agent = store.getAgent(runId, pick.agent.id);
  const task = store.getTask(runId, pick.task.id);
  if (!run || !agent || agent.status === 'removed' || !task || !owns()) return;
  const ref = { agentId: agent.id, taskId: task.id };
  const statusBefore = task.status;
  const ws = new Workspace(run.workspace);

  let provider: Provider;
  try {
    provider = ctx.providers.get(agent.providerId ?? run.providerId);
  } catch (err) {
    pauseRun(store, runId, (err as Error).message);
    return;
  }

  // Never two agent processes in one worktree: a process left by an earlier owner must be gone.
  const leftover = store.processes(runId).find((p) => p.agentId === agent.id);
  if (leftover) {
    if (isRecordedProcess(leftover)) {
      pauseRun(store, runId, `${agent.name}'s earlier process (pid ${leftover.pid}) is still running in its folder. Stop it, then resume.`, 'error');
      return;
    }
    store.clearProcess(runId, agent.id, leftover.pid);
  }

  store.updateAgent(runId, agent.id, { status: 'working', currentTaskId: task.id });
  let atStart: Task = task;
  if (pick.kind !== 'review') {
    atStart = store.updateTask(runId, task.id, { status: 'doing' });
    emit(runId, 'task.updated', { status: 'doing', assignee: task.assignee }, { taskId: task.id });
  }
  emit(runId, 'turn.start', { kind: pick.kind, rev: agent.rev, provider: provider.id, title: task.title }, ref);

  /** Did someone else (the user, another process removing an agent) change the task during the turn? */
  const taskChanged = () => {
    const cur = store.getTask(runId, task.id);
    if (!cur) return null;
    const same = cur.status === atStart.status && cur.assignee === atStart.assignee && (pick.kind !== 'review' || cur.reviewer === agent.id);
    return same ? cur : null;
  };
  const stillOnTeam = () => store.getAgent(runId, agent.id)?.status !== 'removed';

  let lost = false;
  let pid: number | null = null;
  const startedAt = Date.now();
  try {
    const { conflicts, startTree } = await ctx.gitLock.run(async () => {
      if (!owns()) throw new LeaseLost();
      const synced = await ws.syncFromMain(agent.id);
      // The code this turn starts from, by content: a recorded test run counts for it only if it ran
      // on the same tree. Only a project with a test command has runs to match (and git is slow on Windows).
      return { ...synced, startTree: synced.conflicts.length || !run.project?.testCommand ? null : await ws.head(`${ws.branch(agent.id)}^{tree}`) };
    });
    const wt = ws.worktree(agent.id);
    // Agents that can't open files themselves (chat models, Codex with its shell off) get
    // the files' text in the briefing. A CLI agent's context is large, so it gets more of it.
    const filesInBriefing = !canReadFiles(provider, run.settings.allowShell);
    // Every turn may run code in the provider's sandbox (makers run their tests before handing
    // work over), and reviews and check tasks also get a look at the web page, unless the
    // person turned that off for this run.
    const verifying = pick.kind === 'review' || task.kind === 'check';
    const verify = verifying && run.settings.verify;
    const code = codeAccessOf(provider, { allowShell: run.settings.allowShell, sandbox: run.settings.verify });
    // The Python versions and checkers the project declares, for a turn in the sandbox: it waits
    // until they are ready, for at most TOOLCHAIN_WAIT_MS, then goes on with what is there.
    const sandboxed = run.settings.verify && code === 'sandbox' && !run.settings.allowShell && !!provider.takesPath;
    const pending = sandboxed ? ctx.toolchainPending?.(runId) : undefined;
    if (pending) {
      emit(runId, 'turn.activity', { kind: 'status', summary: 'Waiting for Orchez to finish preparing the project’s Python versions' }, ref);
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        pending,
        new Promise<void>((res) => signal.addEventListener('abort', () => res(), { once: true })),
        new Promise<void>((res) => (timer = setTimeout(res, ctx.toolchainWaitMs ?? TOOLCHAIN_WAIT_MS))),
      ]);
      clearTimeout(timer);
      if (signal.aborted) throw new ProviderError('Stopped', provider.id);
    }
    const toolchain = sandboxed ? toolchainOf(store, runId) : null;
    const toolRules = toolchain ? toolchainRules(toolchain) : null;
    const readOnly = [...new Set([...(run.project?.envs ?? []).flatMap((e) => e.readPaths), ...(toolRules ? toolchain!.readPaths : [])])];
    const sandbox = run.settings.verify && code === 'sandbox' && !run.settings.allowShell ? sandboxPolicy(ctx.home, ws, agent.id, readOnly) : undefined;
    // A project's installed dependencies aren't in git, so a sandboxed worktree gets links to
    // them, which the sandbox lets it read but not change. Without that sandbox an install
    // would follow the link into the person's own project, so there are no links then.
    if (run.project?.envs.length) {
      if (sandbox) linkEnvs(wt, run.project.envs);
      else unlinkEnvs(wt, run.project.envs);
    }
    let pageCheck: string | null = null;
    let pageState: 'given' | 'none' | 'failed' = 'none';
    const entry = verify && ctx.renderer ? findEntryPage(wt, ws.files(wt)) : null;
    if (verify && ctx.renderer) {
      if (entry) {
        emit(runId, 'turn.activity', { kind: 'status', summary: `Orchez is opening ${entry} in a headless browser` }, ref);
        const shots = canReadFiles(provider, run.settings.allowShell);
        // A fresh folder for the screenshots: whatever was left at that name goes first.
        rmSync(join(wt, TURN_FOLDER), { recursive: true, force: true });
        const attempt = () =>
          ctx.renderer!.check(wt, entry, {
            ...(shots ? { shotsDir: join(wt, TURN_FOLDER), shotsPrefix: `${TURN_FOLDER}/` } : {}),
            signal,
            // Recorded like an agent's process, so a restarted Orchez can stop a Chrome left running.
            onSpawn: (p) => {
              pid = p;
              store.setProcess({ runId, agentId: agent.id, pid: p, host: hostname(), owner: ctx.owner, startedAt: Date.now() });
            },
          });
        try {
          // A headless Chrome very rarely drops its connection; one more try for that, but not
          // for a page that is too slow or a turn that was stopped.
          const page = await attempt()
            .catch((err: Error) => {
              if (signal.aborted || /did not finish within|^Stopped$/.test(err.message)) throw err;
              rmSync(join(wt, TURN_FOLDER), { recursive: true, force: true });
              return attempt();
            })
            .finally(() => {
              if (pid !== null) store.clearProcess(runId, agent.id, pid);
              pid = null;
            });
          pageCheck = formatPageCheck(page);
          pageState = 'given';
          const errs = page.errors.length;
          emit(runId, 'turn.activity', { kind: 'status', summary: `Opened ${entry}: ${errs ? `${errs} error${errs === 1 ? '' : 's'} in the console` : 'no console errors'}${page.blocked.length ? `, ${page.blocked.length} blocked request${page.blocked.length === 1 ? '' : 's'}` : ''}` }, ref);
        } catch (err) {
          if (signal.aborted) throw new ProviderError('Stopped', provider.id);
          pageState = 'failed';
          const why = scrubSecrets((err as Error).message).split('\n')[0].slice(0, 200);
          pageCheck = `## Orchez could not open ${entry}\n${why}\nCheck the page by reading its code, and say so.`;
          emit(runId, 'run.warning', { message: `Orchez could not open ${entry} for ${agent.name}: ${why}` }, ref);
        }
      }
    }
    // The project's test suite: how it stood before the run, and for a check a recorded run of
    // exactly this code it may rely on instead of running everything again.
    const testCommand = run.project?.testCommand ?? null;
    let tests: string | null = null;
    let reusable: SuiteRecord | null = null;
    if (testCommand) {
      const baseline = suiteBaseline(store, runId);
      const parts = [baselineBriefing(testCommand, baseline, !!ctx.baselinePending?.(runId))];
      if (verifying) {
        const records = suiteRecords(store, runId);
        const evidence = startTree ? reusableEvidence(records, startTree, testCommand, baseline) : null;
        reusable = evidence?.record ?? null;
        const latest = startTree ? records.filter((r) => r.tree === startTree && r.command === testCommand).at(-1) : undefined;
        const byName = (id: string) => (id === 'orchez' ? 'Orchez' : (store.getAgent(runId, id)?.name ?? id));
        parts.push(evidenceBriefing(testCommand, evidence, byName, pick.kind === 'review' ? 'reviewing' : 'checking', latest ? { record: latest, verdict: judgeSuite(latest, baseline) } : null));
      }
      tests = parts.filter(Boolean).join('\n\n') || null;
    }
    // A review or check of code in a project gets Orchez's own maintainability look at the whole change.
    let secondLook: string | null = null;
    if (verifying && run.project && !conflicts.length) {
      const project = run.project;
      const look = await runSecondLook(ws.repo, project.base, ws.branch(agent.id));
      secondLook = secondLookBriefing(look.findings, pick.kind === 'review' ? 'review' : 'check', look);
    }
    // Whether the maker's new tests fail without the change, as Orchez found (tests.proof).
    if (verifying && secondLook !== null) {
      const proofs = store.eventsOfType(runId, 'tests.proof').filter((e) => (task.kind === 'check' ? true : e.taskId === task.id));
      const latest = [...new Map(proofs.map((e) => [e.taskId, e.data as unknown as TestProof])).values()];
      if (latest.length) secondLook = [...latest.map(proofBriefing), secondLook].join('\n\n');
    }
    // When the job says how to do it, makers weigh that against other options and reviews probe
    // the side effects of the one picked (approach.ts).
    const suggestion = run.project ? suggestedApproach(run.task) : null;
    let approach: string | null = null;
    if (suggestion) {
      const role = pick.kind === 'review' ? 'review' : task.kind === 'check' ? 'check' : 'make';
      const records = store.eventsOfType(runId, 'turn.end').filter((e) => e.data.approach && (role === 'check' || e.taskId === task.id));
      approach = approachBriefing(suggestion, role, (records.at(-1)?.data.approach as ApproachRecord | undefined) ?? null);
    }
    const earlier = lastFailedTry(store, runId, task.id);
    // A check task that sent work back runs again as a fresh turn: it still gets the steps that failed.
    if (earlier && (pick.kind === 'fix' || pick.kind === 'review' || task.kind === 'check')) {
      const lines: string[] = [];
      // The step that sent the work back, as Orchez saw it: for the fixer, and for the next review.
      const shot = earlier.failed?.shot ? join(run.workspace, 'checks', earlier.id, earlier.failed.shot) : null;
      if (shot && existsSync(shot) && canReadFiles(provider, run.settings.allowShell)) {
        // A fresh folder, never one (or a link) left at that name.
        if (pageState !== 'given') rmSync(join(wt, TURN_FOLDER), { recursive: true, force: true });
        mkdirSync(join(wt, TURN_FOLDER), { recursive: true });
        rmSync(join(wt, TURN_FOLDER, 'failed-step.jpg'), { force: true });
        copyFileSync(shot, join(wt, TURN_FOLDER, 'failed-step.jpg'));
        lines.push(`Orchez's screenshot of the failed step (step ${earlier.failed!.n}) is at ${TURN_FOLDER}/failed-step.jpg. Open it with your file tool.`);
      }
      if ((pick.kind === 'review' || task.kind === 'check') && earlier.request) {
        lines.push('Last time, Orchez tried these steps on the page and one failed. Ask for them again in "interact" (or better ones) to see whether it is fixed. If the owner says your step expected the wrong thing and the code agrees, correct the step:', '```json', JSON.stringify(earlier.request), '```');
      }
      if (lines.length) pageCheck = [pageCheck, `## The page try that failed before\n${lines.join('\n')}`].filter(Boolean).join('\n\n');
    }
    const lastMsgId = store.getMessages(runId).at(-1)?.id ?? 0;
    const briefing = buildBriefing({
      kind: pick.kind,
      agent,
      task,
      tasks: store.getTasks(runId),
      agents: store.getAgents(runId),
      inbox: store.inbox(runId, agent.id, agent.inboxCursor),
      workspace: ws.describe(wt, { withContents: filesInBriefing, maxChars: provider.kind === 'agentic' ? 100_000 : undefined, skip: ['.team/'] }),
      conflicts,
      previousSummary: statusBefore === 'todo' && task.note ? task.note : null,
      ask: lastAsk(store, runId, task.id, agent.id),
      pageCheck,
      tests,
      acceptance: run.acceptance,
      canRunCode: code !== 'none',
      pageShown: pageState === 'given',
      secondLook,
      approach,
    });
    let result;
    try {
      result = await provider.run({
        system: `${agent.prompt.trim()}\n\n${protocolInstructions(provider.kind, {
          filesInBriefing,
          verifying,
          acceptance: verifying && run.acceptance.length > 0,
          canRunCode: code !== 'none',
          pageShown: pageState === 'given',
          abilities: turnAbilities({ code, pageCheck: pageState, verifying }),
        })}${run.project ? `\n\n${projectRules(run.project, { linked: !!sandbox, orchezRunsSuite: orchezRunsSuite(ctx, run, testCommand ? suiteBaseline(store, runId) : null) })}` : ''}${toolRules ? `\n\n${toolRules}` : ''}`,
        prompt: briefing,
        cwd: wt,
        model: agent.model ?? run.model,
        maxSteps: run.settings.agentMaxSteps,
        allowShell: run.settings.allowShell,
        sandbox,
        ...(toolRules && toolchain?.bin ? { path: [toolchain.bin] } : {}),
        signal,
        onActivity: (a) => emit(runId, 'turn.activity', { ...a }, ref),
        onSpawn: (p) => {
          pid = p;
          store.setProcess({ runId, agentId: agent.id, pid: p, host: hostname(), owner: ctx.owner, startedAt: Date.now() });
        },
      });
    } finally {
      if (pid !== null) store.clearProcess(runId, agent.id, pid);
      pid = null;
      // The screenshots were for this turn only.
      rmSync(join(wt, TURN_FOLDER), { recursive: true, force: true });
    }
    if (!owns()) throw new LeaseLost();
    if (!stillOnTeam()) throw new Removed(`${agent.name} was removed from the team`);
    if (signal.aborted) throw new ProviderError('Stopped', provider.id);

    const report = parseReport(result.text, { tasks: store.getTasks(runId) });
    // The checker asked Orchez to try the page: do it now, on the files it is about to merge.
    let interaction: InteractionRecord | null = null;
    let sendBack: SendBack | null = null;
    let failedTry: string | null = null;
    /** The files the page asked for while Orchez tried it: code and data, and media. */
    let served: Served = { code: [], media: [] };
    /** The checker changed the page itself, and without its changes the steps didn't fail. */
    let checkersOwn = false;
    /** The try without the checker's changes couldn't run: why. */
    let compareFailed: string | null = null;
    if (verifying && report.interact != null) {
      const no = (why: string) => emit(runId, 'run.warning', { message: `${agent.name} asked Orchez to try the page, but ${why}, so nothing was tried.` }, ref);
      const parsed = parseSteps(report.interact);
      if (!verify) no('checks are turned off for this run');
      else if (!ctx.renderer?.tryPage) no('Chrome was not found on this computer');
      else if (!entry) no('there is no web page in the work yet');
      else if (!parsed.ok) {
        no(parsed.error);
        interaction = { id: null, entry, outcome: 'invalid', error: parsed.error, steps: [], skipped: 0, request: null };
      } else {
        const id = `${slugify(task.id)}-${Date.now().toString(36)}`;
        emit(runId, 'turn.activity', { kind: 'status', summary: `Orchez is trying ${entry}: ${parsed.steps.length} step${parsed.steps.length === 1 ? '' : 's'}` }, ref);
        let tried: PageTry;
        try {
          tried = await ctx.renderer.tryPage(wt, entry, parsed.steps, {
            shotsDir: join(run.workspace, 'checks', id),
            signal,
            onSpawn: (p) => {
              pid = p;
              store.setProcess({ runId, agentId: agent.id, pid: p, host: hostname(), owner: ctx.owner, startedAt: Date.now() });
            },
          });
        } finally {
          if (pid !== null) store.clearProcess(runId, agent.id, pid);
          pid = null;
        }
        if (signal.aborted) throw new ProviderError('Stopped', provider.id);
        if (!owns()) throw new LeaseLost();
        interaction = { id, entry, outcome: tried.outcome, error: tried.error, steps: tried.steps, skipped: tried.skipped, request: parsed.steps };
        served = { code: tried.served ?? [], media: tried.media ?? [] };
        emit(runId, tried.outcome === 'error' ? 'run.warning' : 'turn.activity', tried.outcome === 'error' ? { message: `${trySummary(tried)}. ${agent.name}'s check doesn't count as trying the page.` } : { kind: 'status', summary: trySummary(tried) }, ref);
        if (tried.outcome === 'failed') {
          failedTry = tryFailureNote(tried, { by: agent.name });
          if (pick.kind === 'review') {
            const approved = report.review?.verdict === 'approve';
            // Whatever else the reviewer wrote goes back with the step, approval notes included.
            const said = [report.review?.notes, ...report.sendBack.map(problemLine)].filter(Boolean).join('\n');
            const own = said ? `\n\n${agent.name}'s notes: ${said}` : '';
            report.review = { verdict: 'changes', text: report.review?.text ?? '', notes: `${failedTry}${own}`, ...(report.review?.reassign ? { reassign: report.review.reassign } : {}) };
            report.sendBack = [];
            if (approved) emit(runId, 'run.warning', { message: `${agent.name} approved ${task.id}, but a step Orchez tried on the page failed, so ${task.id} goes back with that step.` }, ref);
            failedTry = null;
          } else if (!report.sendBack.some((p) => p.task)) {
            // The try ran on the checker's folder. If the checker changed the page itself, try the
            // same steps on what it started from, without its changes: a copy of that commit, so
            // work merged into main/ meanwhile can't change it. Only a failure there at the same
            // step is someone else's; anything else is the checker's own.
            const files = triedFiles(ws, agent.id, entry, served);
            const mine = await ctx.gitLock.run(() => ws.worktreeChanges(agent.id));
            if (mine.some((f) => files.code.includes(f) || files.media.includes(f))) {
              emit(runId, 'turn.activity', { kind: 'status', summary: `${agent.name} changed the page itself, so Orchez is trying the same steps without those changes` }, ref);
              const copy = await ctx.gitLock.run(async () => {
                if (!owns()) throw new LeaseLost();
                return ws.checkoutCopy(agent.id, await ws.baseOf(agent.id));
              });
              let again: PageTry;
              try {
                again = await ctx.renderer.tryPage(copy, entry, parsed.steps, {
                  signal,
                  onSpawn: (p) => {
                    pid = p;
                    store.setProcess({ runId, agentId: agent.id, pid: p, host: hostname(), owner: ctx.owner, startedAt: Date.now() });
                  },
                });
              } finally {
                if (pid !== null) store.clearProcess(runId, agent.id, pid);
                pid = null;
                await ctx.gitLock.run(() => ws.removeCheckout(copy)).catch(() => undefined);
              }
              if (signal.aborted) throw new ProviderError('Stopped', provider.id);
              if (!owns()) throw new LeaseLost();
              const failedAt = (t: PageTry) => t.steps.find((st) => !st.ok)?.n ?? null;
              // A second try that couldn't run (Chrome) tells nothing about whose change it is.
              if (again.outcome === 'error') compareFailed = again.error ?? 'Chrome did not finish the second try';
              else checkersOwn = again.outcome !== 'failed' || failedAt(again) !== failedAt(tried);
            }
          }
        }
      }
    }
    // What the review or check comes to, from its structured fields only (protocol.ts `decide`):
    // a failed try or a "changes" verdict is a finding; "approve" with no problem listed is clean;
    // anything else is unclear, and is asked about once without using a round. Unclear again,
    // it vouches for nothing, a warning carries all it said, and nobody else's work is reopened.
    const judging = pick.kind === 'review' ? 'review' : task.kind === 'check' ? 'check' : null;
    const askedBefore = judging ? wasAsked(store, runId, task.id, judging, agent.id) : false;
    const decision: Decision | null = judging ? decide(report, judging, interaction?.outcome ?? null, { asked: askedBefore }) : null;
    let ask: string | null = null;
    if (decision?.kind === 'unclear') {
      if (askedBefore) {
        const then = judging === 'check' ? "it doesn't count as checking the work, and nothing was sent back" : `${task.id} is not approved and waits for you`;
        emit(runId, 'run.warning', { message: `${agent.name}'s ${judging} of ${task.id} was unclear again (${decision.why}), so ${then}. What it sent: ${decision.received}` }, ref);
      } else {
        const ids = idNotes(store, runId, agent, task, report.sendBack);
        ask = [`Orchez couldn't tell what your ${judging} found: ${decision.why}. You sent: ${decision.received}.`, ids, askToSay(judging!)].filter(Boolean).join('\n');
      }
    }
    if (judging === 'check' && decision) {
      if (decision.kind === 'unclear') {
        sendBack = askedBefore ? { note: '', to: null, fromTry: false, conflict: 'again' } : { note: ask!, to: null, fromTry: false, conflict: 'ask' };
      } else if (decision.kind === 'finding') {
        // The first task it named gets it all; problems for other tasks go with it, by task.
        const named = decision.problems.find((p) => p.task)?.task ?? null;
        const unreadable = decision.problems.find((p) => p.unreadable)?.unreadable;
        const unread = unreadable && !named ? `Orchez could not read which task you meant ("${unreadable}"): name one task id, such as "T1", in each "sendBack" entry.` : '';
        const listed = decision.problems.map((p) => (p.task && p.task !== named ? problemLine(p) : p.notes)).filter(Boolean);
        const own = [decision.notes, ...listed].filter(Boolean).join('\n') || (report.review?.verdict === 'changes' || named ? report.summary : '');
        const note = [failedTry, unread, own ? `${agent.name}'s notes: ${own}` : ''].filter(Boolean).join('\n\n') || report.summary;
        // Someone else's finished work is reopened only for a failed try or a task the checker
        // named. Anything else goes back to the checker (applyOutcome decides, within limits).
        const target = compareFailed
          ? { to: null, why: `Orchez could not try the page again without your own changes (${compareFailed}), so it can't tell whose change broke it. Look at the failing step again; this didn't use a round.` }
          : failedTry || named
            ? await ctx.gitLock.run(() => sendBackTarget(store, runId, ws, task, agent, named, interaction?.entry ?? entry, served, checkersOwn, failedStepText(interaction)))
            : { to: null };
        sendBack = {
          note: target.to ? note : [note, target.why].filter(Boolean).join('\n\n'),
          to: target.to,
          fromTry: !!failedTry,
          // Once: a second comparison that can't run uses a round, so this can't go on for ever.
          ...(compareFailed && !lastEnd(store, runId, task.id)?.data.compareFailed ? { noRound: true } : {}),
        };
      }
    }
    if (!report.wellFormed) {
      emit(runId, 'run.warning', { message: `${agent.name} did not send a readable report; treating the turn as unfinished.` }, ref);
    }
    if (provider.kind === 'chat') {
      for (const f of ws.writeFiles(agent.id, parseFileBlocks(result.text))) emit(runId, 'turn.activity', { kind: 'tool', summary: `Wrote ${f}` }, ref);
    }

    // A run of the exact test command with no change after it tells about the code this turn
    // hands over: the tree of the commit made from its folder.
    const suiteStep = testCommand && result.steps ? finalSuiteStep(result.steps, testCommand, wt) : null;
    let suiteRun: SuiteRecord | null = null;
    let endTree: string | null = null;
    let ignoredBySuite: string[] = [];
    const merge = await ctx.gitLock.run(async () => {
      if (!owns()) throw new LeaseLost();
      const subject = report.summary.split('\n')[0].slice(0, 72) || 'work';
      await ws.commitAll(agent.id, `${task.id}: ${subject}`, `${agent.name} <${agent.id}@agents.local>`);
      if (startTree) endTree = await ws.head(`${ws.branch(agent.id)}^{tree}`);
      // The run saw the folder, not the commit: files git ignores there (a build, generated code,
      // a .env.test) could have decided it. Then it says nothing for sure about the commit.
      if (suiteStep && testCommand && run.project) ignoredBySuite = await ws.ignoredExtras(agent.id, [...passiveLeftovers(run.project), ...TEST_LEFTOVERS]);
      if (suiteStep && testCommand && !ignoredBySuite.length) {
        const branch = ws.branch(agent.id);
        const commit = await ws.head(branch);
        const settingsChanged = run.project ? testSettingsFiles(await ws.changedBetween(run.project.base, commit)) : [];
        suiteRun = {
          command: testCommand,
          tree: await ws.head(`${branch}^{tree}`),
          commit,
          by: agent.id,
          taskId: task.id,
          ...suiteOutcome(suiteStep.output ?? '', !suiteStep.failed, { timedOut: suiteStep.interrupted }),
          ...(settingsChanged.length ? { settingsChanged } : {}),
          at: Date.now(),
        };
      }
      return ws.integrate(agent.id);
    });
    if (suiteRun) emit(runId, 'suite.run', suiteRun as unknown as Record<string, unknown>, ref);
    if (ignoredBySuite.length) {
      const list = ignoredBySuite.slice(0, 3).join(', ') + (ignoredBySuite.length > 3 ? ` and ${ignoredBySuite.length - 3} more` : '');
      emit(runId, 'turn.activity', { kind: 'status', summary: `${agent.name}’s run of \`${testCommand}\` isn’t counted for the commit: its folder has files git ignores (${list})` }, ref);
    }
    // A recorded run stands in for running the work only if this turn left the code exactly as it
    // found it: a check that changed it (with Edit, say) checked other code than the run did.
    // Clicking, typing and pressing keys count only for a try Orchez ran on this turn where every step passed.
    const claim = verifying
      ? checkClaim(report.verified, {
          code,
          commandsRun: result.commandsRun,
          pageChecked: pageState === 'given',
          tried: interaction?.outcome === 'passed' && exercisesPage(interaction.request ?? [], interaction.steps),
          reusable: startTree && endTree === startTree ? reusable : null,
        })
      : null;
    if (claim?.downgraded) {
      emit(runId, 'run.warning', { message: `${agent.name}'s check of ${task.id} counts as reading only: ${claim.downgraded}.` }, ref);
    }
    // A maker handed work over without a run of the whole suite on it: Orchez runs it once, on
    // exactly that code, so the review can rely on it instead of running everything itself.
    if (testCommand && pick.kind !== 'review' && task.kind === 'work' && report.status === 'done' && !merge.conflicts.length && !merge.markers.length && !signal.aborted) {
      const baseline = suiteBaseline(store, runId);
      if (orchezRunsSuite(ctx, run, baseline)) {
        const branch = ws.branch(agent.id);
        const [tree, commit, settingsChanged] = await ctx.gitLock.run(async () => {
          const c = await ws.head(branch);
          return [await ws.head(`${branch}^{tree}`), c, testSettingsFiles(await ws.changedBetween(run.project!.base, c))] as const;
        });
        if (!suiteRecords(store, runId).some((r) => r.tree === tree && r.command === testCommand)) {
          emit(runId, 'turn.activity', { kind: 'status', summary: `Orchez is running \`${testCommand}\` on the handed-over code` }, ref);
          const rec = await orchezSuiteRun(ctx, run, ws, agent.id, commit, testCommand, baseline!, signal);
          if (!owns()) throw new LeaseLost();
          if (rec) emit(runId, 'suite.run', { ...rec, tree, commit, taskId: task.id, ...(settingsChanged.length ? { settingsChanged } : {}) } as unknown as Record<string, unknown>, ref);
        }
      }
    }
    // Do the maker's new tests fail without the change? Orchez tries them on the starting code.
    if (run.project && provesWithPytest(testCommand) && ctx.suiteRunner && run.settings.verify && !run.settings.allowShell && pick.kind !== 'review' && task.kind === 'work' && report.status === 'done' && merge.merged && !signal.aborted) {
      const branch = ws.branch(agent.id);
      const commit = await ctx.gitLock.run(() => ws.head(branch));
      const known = store.eventsOfType(runId, 'tests.proof').some((e) => e.data.commit === commit);
      if (!known) {
        const baseline = suiteBaseline(store, runId);
        const proof = await proveTests({
          repo: ws.repo,
          project: run.project,
          commit,
          runner: ctx.suiteRunner,
          scratch: join(run.workspace, 'proof', agent.id),
          denyRead: [ctx.home],
          denyPorts: ctx.closedPorts?.() ?? [],
          timeoutMs: Math.min(300_000, Math.max(60_000, (baseline?.ms ?? 0) * 2)),
          signal,
          lock: (fn) => ctx.gitLock.run(fn),
          older: (() => {
            const tc = toolchainOf(store, runId);
            const v = tc?.bin ? tc.pythons.find((p) => p.packages)?.version : undefined;
            return tc?.bin && v ? { version: v, python: join(tc.bin, `python${v}`), readPaths: tc.readPaths } : null;
          })(),
        }).catch(() => null);
        if (!owns()) throw new LeaseLost();
        if (proof) emit(runId, 'tests.proof', { ...proof, by: 'orchez' } as unknown as Record<string, unknown>, ref);
      }
    }
    if (!owns()) throw new LeaseLost();
    if (ws.repaired.has(agent.id)) {
      emit(runId, 'run.warning', { message: `${agent.name} changed its worktree's .git link. Orchez put it back; nothing was committed anywhere else.` }, ref);
    }
    if (merge.merged) emit(runId, 'git.merged', { files: merge.files }, ref);
    if (merge.conflicts.length) emit(runId, 'git.conflict', { files: merge.conflicts }, ref);
    if (merge.dirty.length) {
      // The work is safe on the agent's branch; it merges on the next turn once main/ is clean.
      const note = dirtyMainNote(merge.dirty);
      if (pick.kind !== 'review' && taskChanged()) {
        const back: TaskStatus = statusBefore === 'changes' ? 'changes' : 'todo';
        const nt = store.updateTask(runId, task.id, {
          status: back,
          ...(back === 'todo' ? { note: `Finished (${report.summary.slice(0, 200)}) but not merged yet, because main/ had unsaved changes. Check it is complete and report done.` } : {}),
        });
        emit(runId, 'task.updated', { status: back, assignee: nt.assignee, note: nt.note }, { taskId: task.id, agentId: agent.id });
      }
      keepQuestion(store, runId, agent, task.id, report, false);
      if (store.getRun(runId)?.status === 'running') pauseRun(store, runId, note, 'dirty');
      // The try stays on record, so the next turn still gets the step that failed.
      emit(
        runId,
        'turn.end',
        { kind: pick.kind, status: report.status, verdict: null, summary: report.summary, ms: Date.now() - startedAt, usage: result.usage ?? null, ...(verifying ? { check: task.kind === 'check' } : {}), ...(interaction ? { interaction } : {}) },
        ref,
      );
      return;
    }
    if (merge.markers.length) {
      emit(runId, 'git.conflict', { files: merge.markers, markers: true }, ref);
      emit(runId, 'run.warning', { message: `${agent.name}'s work still has conflict markers in ${merge.markers.join(', ')}, so it was not merged.` }, ref);
    }

    store.updateAgent(runId, agent.id, { inboxCursor: Math.max(agent.inboxCursor, lastMsgId) });
    postMessages(store, runId, agent, task, report);
    const current = taskChanged();
    let sentBack: string | null = null;
    let delivered = false;
    if (current) {
      addDiscoveredTasks(store, runId, agent, report);
      ({ sentBack, asked: delivered } = applyOutcome(store, run, agent, current, pick.kind, report, merge, sendBack, decision ? { decision, again: askedBefore } : null));
    } else {
      keepQuestion(store, runId, agent, task.id, report, true);
      emit(
        runId,
        'run.warning',
        { message: `${task.id} was changed while ${agent.name} was working on it, so this turn didn't move it on the board. The files are kept.` },
        ref,
      );
    }
    emit(
      runId,
      'turn.end',
      {
        kind: pick.kind,
        status: report.status,
        // What the turn came to: approve (clean, with a verdict), changes (a finding), or null.
        verdict: decision?.kind === 'clean' ? (report.review ? 'approve' : null) : decision?.kind === 'finding' ? 'changes' : pick.kind === 'review' ? null : (report.review?.verdict ?? null),
        ...(report.review?.text ? { verdictText: report.review.text } : {}),
        // Notes beside a clean approval: shown to the person as a remark, never read for meaning.
        ...(decision?.kind === 'clean' && decision.remark ? { remark: decision.remark } : {}),
        // A check that gave no verdict ends without reopening anything, but only "approve" vouches.
        ...(decision?.kind === 'clean' && !decision.vouches ? { vouches: false } : {}),
        // Unclear: asked (only once the question really went out), or again after asking.
        ...(decision?.kind === 'unclear' ? (askedBefore ? { unclear: 'again' } : delivered ? { unclear: 'asked', ask } : {}) : {}),
        ...(compareFailed ? { compareFailed: true } : {}),
        summary: report.summary,
        ms: Date.now() - startedAt,
        usage: result.usage ?? null,
        ...(report.approach ? { approach: report.approach } : {}),
        ...(claim
          ? {
              verified: {
                ...claim.verified,
                stated: claim.stated,
                ...(claim.downgraded ? { downgraded: claim.downgraded } : {}),
                ...(claim.reused ? { reused: { by: claim.reused.by, command: claim.reused.command, commit: claim.reused.commit, counts: countsText(claim.reused.counts) } } : {}),
              },
              check: task.kind === 'check',
              ...(report.concerns.length ? { concerns: report.concerns } : {}),
              ...(acceptanceTicks(run, report).length ? { acceptance: acceptanceTicks(run, report) } : {}),
            }
          : {}),
        ...(pick.kind === 'review' ? { reviewedTree: startTree, merged: merge.merged } : {}),
        ...(result.commandsRun !== undefined ? { commands: result.commandsRun } : {}),
        ...(interaction ? { interaction } : {}),
        ...(sentBack ? { sentBack } : {}),
        // The check found something wrong, or was unclear: this turn never vouches for the work (report.ts).
        ...(sendBack || decision?.kind === 'unclear' || decision?.kind === 'finding' ? { found: true } : {}),
      },
      ref,
    );
  } catch (err) {
    if (err instanceof LeaseLost || !owns()) {
      // The new owner has reset the board and will run this step again. Stay out of its way.
      lost = true;
      return;
    }
    const aborted = signal.aborted || err instanceof Removed;
    // Whatever a provider or CLI said goes into the database; no key may go with it.
    const message = scrubSecrets((err as Error).message);
    if (pick.kind !== 'review' && taskChanged()?.status === 'doing') {
      const back: TaskStatus = statusBefore === 'changes' ? 'changes' : 'todo';
      store.updateTask(runId, task.id, { status: back });
      emit(runId, 'task.updated', { status: back, assignee: task.assignee }, { taskId: task.id });
    }
    emit(runId, 'turn.error', { message, aborted, kind: pick.kind }, ref);
    if (!aborted && store.getRun(runId)?.status === 'running') pauseRun(store, runId, `${agent.name} hit a problem: ${message.slice(0, 300)}`, 'error');
  } finally {
    if (!lost && owns()) {
      const latest = store.getAgent(runId, agent.id);
      if (latest && latest.status !== 'removed') store.updateAgent(runId, agent.id, { status: 'idle', currentTaskId: null, turns: latest.turns + 1 });
      const r = store.getRun(runId);
      if (r) store.updateRun(runId, { turnsUsed: r.turnsUsed + 1 });
      // A removed agent's folder is taken away only now that nothing runs in it.
      if (latest?.status === 'removed') await ctx.gitLock.run(() => ws.removeWorktree(agent.id)).catch(() => undefined);
    }
  }
}

/** What test runs leave in a folder that can't change what the next run shows: coverage reports. */
const TEST_LEFTOVERS = ['coverage/', 'htmlcov/', '.nyc_output/'];

/**
 * Orchez's own run of the suite on an agent's commit, in its sandbox. It runs in a fresh checkout
 * of exactly that commit (plus the linked environments), never in the agent's folder: files git
 * ignores there don't decide the result, and whatever the tests write goes with the checkout.
 * Null when it was stopped.
 */
async function orchezSuiteRun(ctx: TurnContext, run: Run, ws: Workspace, agentId: string, commit: string, command: string, baseline: SuiteRecord, signal: AbortSignal): Promise<Omit<SuiteRecord, 'tree' | 'commit' | 'taskId'> | null> {
  const dir = join(run.workspace, 'suite', agentId);
  const tmp = join(run.workspace, 'suite-tmp', agentId);
  // Recorded like an agent's process, so a restarted Orchez or deleting the run stops it.
  const procId = `orchez:suite:${agentId}`;
  let pid: number | null = null;
  try {
    await ctx.gitLock.run(() => ws.addDetached(dir, commit));
    if (signal.aborted) return null;
    linkEnvs(dir, run.project?.envs ?? []);
    const res = await ctx.suiteRunner!.run({
      command,
      cwd: dir,
      tmp,
      allowRead: [...new Set((run.project?.envs ?? []).flatMap((e) => e.readPaths))],
      denyRead: [ctx.home],
      denyWrite: [join(dir, '.git'), ws.repo],
      denyPorts: ctx.closedPorts?.() ?? [],
      // A few times what the starting commit took, at least a minute, at most ten.
      timeoutMs: Math.min(600_000, Math.max(60_000, (baseline.ms ?? 0) * 3)),
      signal,
      onSpawn: (p) => {
        pid = p;
        ctx.store.setProcess({ runId: run.id, agentId: procId, pid: p, host: hostname(), owner: ctx.owner, startedAt: Date.now() });
      },
    });
    if (signal.aborted) return null;
    return { command, by: 'orchez', ...suiteOutcome(res.output, res.ok, { timedOut: res.timedOut }), ms: res.ms, at: Date.now() };
  } catch (err) {
    if (signal.aborted) return null;
    return { command, by: 'orchez', outcome: 'error', counts: null, failing: [], complete: false, why: `it could not start: ${scrubSecrets((err as Error).message).split('\n')[0].slice(0, 200)}`, at: Date.now() };
  } finally {
    if (pid !== null) ctx.store.clearProcess(run.id, procId, pid);
    rmSync(tmp, { recursive: true, force: true });
    await ctx.gitLock.run(() => ws.removeDetached(dir)).catch(() => undefined);
  }
}

/** A check's ticks of criteria the run really has, in the run's order. */
function acceptanceTicks(run: Run, report: TurnReport) {
  return run.acceptance.flatMap((c) => report.acceptance.filter((t) => t.id === c.id));
}

/** A note with more added to it, at most `max` long: the newest part is kept whole, the oldest words go first. */
export function addNote(note: string | null, more: string, max = 4000): string {
  const add = more.slice(0, max);
  if (!note) return add;
  const room = max - add.length - 2;
  return room > 0 ? `${note.slice(-room)}\n\n${add}` : add;
}

/** What a turn's interaction check left in its turn.end event. */
export interface InteractionRecord {
  /** The screenshots' folder under <run>/checks/, or null when nothing ran. */
  id: string | null;
  entry: string;
  outcome: PageTry['outcome'] | 'invalid';
  error: string | null;
  steps: PageTry['steps'];
  skipped: number;
  /** The steps as Orchez understood them, so the next review can ask again. */
  request: Step[] | null;
}

/** What a check task found wrong, and the finished task it goes back to (null: back to the checker). */
export interface SendBack {
  note: string;
  to: Task | null;
  /** Orchez's own try failed (not only the checker's word). */
  fromTry: boolean;
  /**
   * The report was unclear (protocol.ts `decide`). `ask`: the checker is asked, once, without
   * using a round. `again`: it was asked already; the check vouches for nothing.
   */
  conflict?: 'ask' | 'again';
  /** Goes back to the checker without using a round (Orchez's own second try couldn't run). */
  noRound?: boolean;
}

/** A problem as one line: "T2: what is wrong". */
const problemLine = (p: Problem) => (p.task ? `${p.task}: ${p.notes || '(no notes)'}` : p.notes);

/** The text after the failing step of a try: what it did and the error. */
function failedStepText(i: InteractionRecord | null): string {
  const st = i?.steps.find((x) => !x.ok);
  return st ? `${st.label} ${st.error ?? ''} ${i?.error ?? ''}` : '';
}

const lastEnd = (store: Store, runId: string, taskId: string) => store.lastTaskEvent(runId, taskId, 'turn.end');

/**
 * This agent's last review (or check) turn on this task was unclear and was asked about, or
 * unclear again. Another agent's (a reviewer that left) doesn't count: the new one is asked too.
 */
function wasAsked(store: Store, runId: string, taskId: string, kind: 'review' | 'check', agentId: string): boolean {
  const last = lastEnd(store, runId, taskId);
  if (!last || last.agentId !== agentId || (last.data.kind === 'review') !== (kind === 'review')) return false;
  return last.data.unclear === 'asked' || last.data.unclear === 'again';
}

/** What this agent was asked after its last, unclear review or check of this task. */
function lastAsk(store: Store, runId: string, taskId: string, agentId: string): string | null {
  const last = lastEnd(store, runId, taskId);
  if (!last || last.agentId !== agentId || last.data.unclear !== 'asked') return null;
  return typeof last.data.ask === 'string' ? last.data.ask : null;
}

/** For the ask: the tasks a report named that are not on the board, or that nobody can take back. */
function idNotes(store: Store, runId: string, checker: Agent, check: Task, problems: Problem[]): string {
  const tasks = store.getTasks(runId);
  const active = new Set(store.getAgents(runId).filter((a) => a.status !== 'removed').map((a) => a.id));
  const out = new Set<string>();
  for (const p of problems) {
    if (p.unreadable) out.add(`Orchez could not read "${p.unreadable}" as one task id: name one, such as "T1".`);
    if (!p.task) continue;
    const t = tasks.find((x) => x.id === p.task);
    if (!t) out.add(`There is no task ${p.task} on the board.`);
    else if (t.id === check.id || t.assignee === checker.id) out.add(`${p.task} is your own task: problems in it come back to you.`);
    else if (!t.assignee) out.add(`${p.task} has nobody assigned, so it can't be sent back.`);
    else if (!active.has(t.assignee)) out.add(`${p.task}'s owner is no longer on the team, so it can't be sent back.`);
  }
  return [...out].join(' ');
}

/**
 * The finished task a check task's finding goes back to, or null: the check returns to its
 * checker. The one the checker named, if it can take it. Else, for a failed try, the task with
 * the newest change to a file the page asked for, whoever made it: work, or another check's own
 * fix. Scripts, styles and data come first, then the page itself; images and other media only
 * when the failing step mentions one. Among those, the tasks this check waited for come first.
 * That is read from the history the try ran on (the checker's branch), so work merged since
 * doesn't count. If the newest change is the checker's own (this turn, or an earlier round of
 * this check), or by a task that can't take it now, nothing goes to anyone else. A named task
 * that can't take it says why.
 */
async function sendBackTarget(store: Store, runId: string, ws: Workspace, check: Task, checker: Agent, named: string | null, entry: string | null, served: Served = { code: [], media: [] }, checkersOwn = false, failText = ''): Promise<{ to: Task | null; why?: string }> {
  const tasks = store.getTasks(runId);
  const active = new Set(store.getAgents(runId).filter((a) => a.status !== 'removed').map((a) => a.id));
  const ok = (t: Task) => t.assignee !== checker.id && !!t.assignee && active.has(t.assignee);
  // Finished work (or another finished check), or one already reopened (its fix to do, under
  // way, or in review): the check then waits for that fix instead of sending it back again.
  const done = (t: Task) => t.id !== check.id && ['done', 'changes', 'doing', 'review'].includes(t.status);
  if (named) {
    // A task it named that can't go back (its own, unfinished, or not on the board) is not
    // swapped for a guess: the check goes back to the checker, who is told why.
    const chosen = tasks.find((t) => t.id === named);
    if (!chosen) return { to: null, why: `There is no task ${named} on the board, so nothing went to anyone else. Name a task from the board, such as ${tasks.find((t) => t.kind === 'work')?.id ?? 'T1'}.` };
    if (chosen.id === check.id || chosen.assignee === checker.id) return { to: null, why: `${named} is your own task, so this comes back to you.` };
    if (!chosen.assignee) return { to: null, why: `${named} has nobody assigned, so this comes back to you.` };
    if (!ok(chosen)) return { to: null, why: `${named}'s owner is no longer on the team, so this comes back to you.` };
    if (!done(chosen)) return { to: null, why: `${named} can't be sent back now (it is ${chosen.status}), so this comes back to you.` };
    return { to: chosen };
  }
  // Its own edit to the page on this turn is what broke it.
  if (!entry || checkersOwn) return { to: null };
  const files = triedFiles(ws, checker.id, entry, served);
  const said = failText.toLowerCase();
  const media = files.media.filter((f) => said.includes(basename(f).toLowerCase()) || /\b(?:img|image|picture|photo|logo|icon|font|video|audio)\b/.test(said));
  const all = tasks.map((t) => t.id);
  // What this check waited for, and every check's own fixes (its own included: those come back to it).
  const waited = all.filter((id) => check.dependsOn.includes(id) || tasks.find((t) => t.id === id)?.kind === 'check');
  for (const list of [files.code.filter((f) => f !== entry), [entry], media]) {
    if (!list.length) continue;
    const last = (waited.length ? await ws.lastTaskToChange(waited, list, ws.branch(checker.id)) : null) ?? (await ws.lastTaskToChange(all, list, ws.branch(checker.id)));
    if (!last) continue;
    const found = last === check.id ? null : tasks.find((t) => t.id === last);
    return { to: found && ok(found) && done(found) ? found : null };
  }
  return { to: null };
}

/** The folder's files a try asked for: code and data, and media. */
type Served = { code: string[]; media: string[] };

/** The files the page really asked for on the try; else what its markup loads. Never the favicon. */
function triedFiles(ws: Workspace, checkerId: string, entry: string, served: Served): Served {
  const notIcon = (f: string) => !/(?:^|\/)favicon\.ico$/i.test(f);
  const files = served.code.length ? { code: [...new Set([entry, ...served.code])], media: served.media } : pageFilesByKind(ws.worktree(checkerId), entry);
  return { code: files.code.filter(notIcon), media: files.media.filter(notIcon) };
}

/** The latest try on this task, if it failed: the step that failed and the steps asked for. */
function lastFailedTry(store: Store, runId: string, taskId: string): { id: string; failed: PageTry['steps'][number] | null; request: Step[] | null } | null {
  // Only the latest check of the task counts: an old failure that later checks moved past is not
  // news. A check task's try that sent this task back counts as a check of it.
  const checks = store.eventsOfType(runId, 'turn.end').filter((e) => (e.taskId === taskId && (e.data.kind === 'review' || e.data.check === true)) || e.data.sentBack === taskId);
  const last = checks.at(-1)?.data.interaction as InteractionRecord | undefined;
  if (!last || last.outcome !== 'failed' || !last.id) return null;
  return { id: last.id, failed: last.steps.find((s) => !s.ok) ?? null, request: last.request };
}

function pauseRun(store: Store, runId: string, note: string, reason?: string) {
  store.updateRun(runId, { status: 'paused', statusNote: note });
  store.addEvent(runId, 'run.status', { status: 'paused', note, ...(reason ? { reason } : {}) });
}

function resolveAgent(store: Store, runId: string, ref: string | undefined | null): string | null {
  if (!ref) return null;
  const id = slugify(ref);
  const a = store.getAgent(runId, id);
  return a && a.status !== 'removed' ? id : null;
}

function postMessages(store: Store, runId: string, agent: Agent, task: Task, report: TurnReport) {
  for (const m of report.messages) {
    const to = m.to === 'all' || m.to === 'user' ? m.to : (resolveAgent(store, runId, m.to) ?? 'all');
    const msg = store.addMessage({ runId, from: agent.id, to, body: m.body, taskId: task.id });
    store.addEvent(runId, 'message', { id: msg.id, from: msg.from, to: msg.to, body: msg.body }, { agentId: agent.id, taskId: task.id });
  }
}

/** Agents may add up to 3 tasks per turn for work they found that nobody owns. */
function addDiscoveredTasks(store: Store, runId: string, agent: Agent, report: TurnReport) {
  for (const nt of report.newTasks.slice(0, 3)) {
    const assignee = resolveAgent(store, runId, nt.assignee) ?? agent.id;
    const reviewer = resolveAgent(store, runId, nt.reviewer);
    const created = store.addTask({
      runId,
      title: nt.title,
      description: nt.description ?? '',
      assignee,
      reviewer: reviewer === assignee ? null : reviewer,
      createdBy: agent.id,
    });
    store.addEvent(runId, 'task.created', { title: created.title, assignee, by: agent.id }, { taskId: created.id, agentId: agent.id });
  }
}

/**
 * What the agent asked the person on this turn: its report's "question", and any message to
 * the person that asks something. A plain note to the person ("try it on your phone") isn't
 * a question and doesn't hold the task. A question the person already answered on this task
 * isn't asked again: an answer given while the agent's turn was running reaches it on the next.
 */
export function questionsAsked(report: TurnReport, answered: TaskAnswer[] = []): string | null {
  const asked = questionList(report, answered);
  return asked.length ? asked.join('\n\n') : null;
}

function questionList(report: TurnReport, answered: TaskAnswer[] = []): string[] {
  const asked = [report.question, ...report.messages.filter((m) => m.to === 'user' && asksSomething(m.body)).map((m) => m.body)]
    .map((q) => q?.trim())
    .filter((q): q is string => !!q && !answered.some((a) => a.question.includes(q)));
  return [...new Set(asked)];
}

/** "Want me to add tests too?" offers more work; it doesn't ask for anything the task needs. */
const OFFER = /^(?:(?:and|or|also|so)\b[,\s]*)?(?:do you want me to|want me to|would you like (?:me|us) to|should i also|shall i|anything else)\b/i;

/**
 * Does a note to the person ask them something? A sentence that ends in "?", not one inside a
 * link (http://localhost:5173/?tab=1) or a code span.
 */
export function asksSomething(body: string): boolean {
  const prose = body
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`]*`/g, ' ')
    .replace(/\b\w+:\/\/\S+/g, ' ');
  const questions = prose.match(/[^.!?？。\n]*[?？](?=\s|$|["')\]*_])/g) ?? [];
  return questions.some((q) => !OFFER.test(q.replace(/^[^\p{L}\p{N}]+/u, '')));
}

/**
 * A question asked on a turn that doesn't move the task (main/ had unsaved changes, or someone
 * changed the task meanwhile) is still recorded, and still reaches the person.
 */
function keepQuestion(store: Store, runId: string, agent: Agent, taskId: string, report: TurnReport, messagesPosted: boolean) {
  const cur = store.getTask(runId, taskId);
  const asked = cur ? questionsAsked(report, cur.answers) : null;
  if (!asked || !cur || cur.status === 'done') return;
  const question = addQuestion(cur.question, asked);
  if (question !== cur.question) store.updateTask(runId, taskId, { question });
  const unsent = messagesPosted ? (report.question && !report.messages.some((m) => m.to === 'user' && m.body.includes(report.question!)) ? [report.question] : []) : questionList(report, cur.answers);
  for (const body of unsent) {
    const msg = store.addMessage({ runId, from: agent.id, to: 'user', body, taskId });
    store.addEvent(runId, 'message', { id: msg.id, from: msg.from, to: msg.to, body: msg.body }, { agentId: agent.id, taskId });
  }
}

/** An open question plus what was asked now, without saying the same thing twice. */
function addQuestion(open: string | null, asked: string | null): string | null {
  if (!asked) return open;
  if (!open || asked.includes(open)) return asked.slice(0, 4000);
  if (open.includes(asked)) return open;
  return `${open}\n\n${asked}`.slice(0, 4000);
}

/** Move the task on the board according to what kind of turn it was and what the agent reported. */
export function applyOutcome(
  store: Store,
  run: Run,
  agent: Agent,
  task: Task,
  kind: TurnKind,
  report: TurnReport,
  merge: { conflicts: string[]; markers: string[] },
  /** A check task found something wrong: what, and the finished task it goes back to. */
  sendBack: SendBack | null = null,
  /** What the review or check came to (protocol.ts `decide`), and whether it was asked already. Worked out from the report if not given. */
  judged: { decision: Decision; again: boolean } | null = null,
): { sentBack: string | null; asked: boolean } {
  let delivered = false;
  const sentBack = moveTask();
  return { sentBack, asked: delivered };
  function moveTask(): string | null {
  const runId = run.id;
  const asked = questionsAsked(report, task.answers);
  // A question stays open until the person answers it; nothing done on a turn closes it.
  const question = addQuestion(task.question, asked);
  const set = (status: TaskStatus, extra: Partial<Task> = {}): null => {
    const nt = store.updateTask(runId, task.id, { status, ...(question !== task.question ? { question } : {}), ...extra });
    store.addEvent(runId, 'task.updated', { status, assignee: nt.assignee, note: nt.note, ...(nt.question ? { question: nt.question } : {}) }, { taskId: task.id, agentId: agent.id });
    return null;
  };
  // A question nobody saw as a message (the report's "question" field) goes to the person too.
  const tellPerson = (body: string) => {
    const msg = store.addMessage({ runId, from: agent.id, to: 'user', body, taskId: task.id });
    store.addEvent(runId, 'message', { id: msg.id, from: msg.from, to: msg.to, body: msg.body }, { agentId: agent.id, taskId: task.id });
  };
  if (report.question && asked?.includes(report.question.trim()) && !report.messages.some((m) => m.to === 'user' && m.body.includes(report.question!))) tellPerson(report.question);
  const waiting = (q: string) => `Waiting for your answer before ${task.id} can be done: ${q}`;

  if (kind === 'review') {
    const d = judged?.decision ?? decide(report, 'review', null);
    // Work can't be approved while the person still has a question on it to answer.
    if (question && (asked || d.kind === 'clean')) {
      return set('blocked', { note: report.review?.notes || (d.kind === 'clean' ? waiting(question) : report.summary) });
    }
    if (d.kind === 'unclear') {
      // Never approval. The reviewer is asked once, without a round (its briefing quotes what it
      // sent and says what to send); unclear again, the task waits for the person, with all it said.
      if (judged?.again ?? wasAsked(store, runId, task.id, 'review', agent.id)) {
        return set('blocked', {
          note: `${agent.name}'s review was unclear twice (${d.why}), so ${task.id} is not approved. What it sent: ${d.received}\nCheck it yourself and mark it done, or send it back.`,
        });
      }
      store.addEvent(runId, 'run.warning', { message: `${agent.name}'s review of ${task.id} was unclear (${d.why}), so it doesn't count. Asking again.` }, { agentId: agent.id, taskId: task.id });
      delivered = true;
      return null;
    }
    if (d.kind === 'clean') return set('done', { note: d.remark || report.summary });
    const what = [d.notes, ...d.problems.map(problemLine)].filter(Boolean).join('\n') || report.summary;
    const attempts = task.attempts + 1;
    if (attempts > run.settings.maxFixCycles) {
      const reviews = `${attempts} review${attempts === 1 ? '' : 's'}`;
      const limit = `${run.settings.maxFixCycles} fix round${run.settings.maxFixCycles === 1 ? '' : 's'}`;
      return set('blocked', { attempts, note: `Not approved after ${reviews} (this run allows ${limit}). Last notes: ${what}` });
    }
    const reassign = resolveAgent(store, runId, report.review?.reassign);
    return set('changes', { attempts, note: what, ...(reassign ? { assignee: reassign } : {}) });
  }

  if (merge.markers.length) {
    // Unresolved markers never reach main. Each refusal counts as a round, so an agent
    // that keeps ignoring them ends up under "Needs you" instead of spending the budget.
    const attempts = task.attempts + 1;
    const files = merge.markers.join(', ');
    if (attempts > run.settings.maxFixCycles) {
      return set('blocked', {
        attempts,
        note: `Conflict markers are still in ${files} after ${attempts} tries, so nothing was merged. Resolve them in worktrees/${agent.id}/, then try again.`,
      });
    }
    return set('changes', {
      attempts,
      note: `Conflict markers (<<<<<<<, =======, >>>>>>>) are still in ${files}, so your work was not merged. Resolve them, keeping both sides' intent.`,
    });
  }
  if (merge.conflicts.length) {
    return set('changes', { note: `Your work conflicts with work already merged (${merge.conflicts.join(', ')}). Bring it in line with the current files.` });
  }
  if (sendBack?.conflict === 'again') {
    // Unclear after being asked: it vouches for nothing and reopens nobody. Unfinished, it goes on,
    // but each such turn uses a round, so it can't go round for ever.
    sendBack = null;
    if (report.status === 'in_progress' && !question) {
      const attempts = task.attempts + 1;
      if (attempts > run.settings.maxFixCycles) return set('blocked', { attempts, note: `${agent.name}'s check stayed unclear after ${attempts} turns. ${report.summary}` });
      return set('todo', { attempts, note: report.summary });
    }
  }
  // Unclear: asked, whatever its status: done goes back to the checker, unfinished stays to do, and
  // nobody else is reopened. Blocked is a question for the person (below), and nobody else is either.
  if (sendBack?.conflict === 'ask' && !asked && report.status !== 'blocked') {
    delivered = true;
    return set(report.status === 'done' ? 'changes' : 'todo', { note: sendBack.note });
  }
  if (sendBack?.conflict === 'ask') sendBack = null;
  const found = sendBack;
  const target = sendBack?.to ? store.getTask(runId, sendBack.to.id) : null;
  if (found && target && target.status === 'done' && !asked) {
    // A check task found something wrong in finished work: that task goes back to its owner as
    // a fix round, and the check waits for the fix and runs again. These rounds count on the
    // check, not on the task that goes back (its reviewer's rounds are its own), so a check that
    // keeps failing stops at the run's limit, under "Needs you".
    const owner = store.getAgent(runId, target.assignee!)?.name ?? target.assignee;
    const limit = `${run.settings.maxFixCycles} fix round${run.settings.maxFixCycles === 1 ? '' : 's'}`;
    const attempts = task.attempts + 1;
    if (attempts > run.settings.maxFixCycles) {
      return set('blocked', {
        attempts,
        note: `${found.note}\n${task.id} already sent work back ${task.attempts} time${task.attempts === 1 ? '' : 's'} (this run allows ${limit}), so this waits for you. Fix ${target.id}, or mark ${task.id} done if the check is wrong.`,
      });
    }
    const first = found.note.split('\n')[0].slice(0, 300);
    // Both moves land together: a check must never run again before its target is reopened.
    store.transaction(() => {
      const nt = store.updateTask(runId, target.id, { status: 'changes', note: `${agent.name}'s check (${task.id}) sent ${target.id} back:\n${found.note}` });
      store.addEvent(runId, 'task.updated', { status: 'changes', assignee: nt.assignee, note: nt.note, by: task.id }, { taskId: target.id, agentId: agent.id });
      set('todo', {
        attempts,
        note: `Sent ${target.id} back to ${owner}: ${first} Check it again now that it is fixed.`,
        ...(task.dependsOn.includes(target.id) ? {} : { dependsOn: [...task.dependsOn, target.id] }),
      });
    });
    return target.id;
  }
  if (found && target && !asked) {
    // That task is already being changed (another check sent it back, or the person reopened it
    // while this check ran): the check waits for it and runs again. Nothing new went back, so
    // no round is used. A fix still to start hears what this check found too.
    const first = found.note.split('\n')[0].slice(0, 300);
    let told = false;
    store.transaction(() => {
      if (target.status === 'changes') {
        const nt = store.updateTask(runId, target.id, { note: addNote(target.note, `${agent.name}'s check (${task.id}) also found:\n${found.note}`) });
        store.addEvent(runId, 'task.updated', { status: 'changes', assignee: nt.assignee, note: nt.note, by: task.id }, { taskId: target.id, agentId: agent.id });
        told = true;
      }
      set('todo', {
        note: `${target.id} is being changed already, so ${task.id} checks again once it is done. What this check found: ${first}`,
        ...(task.dependsOn.includes(target.id) ? {} : { dependsOn: [...task.dependsOn, target.id] }),
      });
    });
    return told ? target.id : null;
  }
  if (report.status === 'blocked') {
    // Being blocked is a question for the person: it stays open until they answer it.
    // A fix round keeps the reviewer's notes, as below.
    const nt = store.updateTask(runId, task.id, { status: 'blocked', note: kind === 'fix' ? task.note : report.summary, question: question ?? (report.summary || `${agent.name} is blocked.`) });
    store.addEvent(runId, 'task.updated', { status: 'blocked', assignee: nt.assignee, note: nt.note, question: nt.question }, { taskId: task.id, agentId: agent.id });
    if (!asked) tellPerson(`I'm blocked on ${task.id}: ${report.summary}`);
    return null;
  }
  if (question) {
    // Done, or another turn, while the person hasn't answered yet: it waits for them instead.
    // A fix round keeps the reviewer's notes: they are still what has to change.
    return set('blocked', { note: kind === 'fix' ? task.note : report.status === 'done' ? waiting(question) : report.summary });
  }
  if (sendBack && report.status === 'done') {
    // Nobody else to send it to (the checker made it, or it can't tell which task): not done.
    // The checker gets another round to fix it, within the run's fix rounds.
    if (sendBack.noRound) return set('changes', { note: sendBack.note });
    const attempts = task.attempts + 1;
    if (attempts > run.settings.maxFixCycles) {
      return set('blocked', { attempts, note: `${sendBack.note}\nStill failing after ${attempts} tries (this run allows ${run.settings.maxFixCycles} fix round${run.settings.maxFixCycles === 1 ? '' : 's'}).` });
    }
    return set('changes', { attempts, note: sendBack.note });
  }
  if (report.status === 'done') {
    const reviewer = task.reviewer && task.reviewer !== agent.id ? resolveAgent(store, runId, task.reviewer) : null;
    return set(reviewer ? 'review' : 'done', { note: report.summary });
  }
  // In progress: a fix turn keeps the reviewer's notes; a work turn keeps the agent's own notes for next time.
  if (kind === 'fix') return set('changes');
  // A check still at work keeps what it found for its next turn.
  return set('todo', { note: sendBack?.note ?? report.summary });
  }
}
