import { hostname } from 'node:os';
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { Agent, Run, RunSettings, Task, TeamPlan } from './types.ts';
import type { ProviderRegistry } from './providers/index.ts';
import { Store, newRunId } from './store.ts';
import { Workspace, dirtyMainNote } from './git.ts';
import { planTeam, planUsageOf } from './planner.ts';
import { cutAtWord, renameSelfInPrompt, renderPrompt, slugify, toCardFile, updateTeammateInPrompt } from './prompt.ts';
import { FileLock, LEASE_STALE_MS, isRecordedProcess, killGroupSync, leaseOwnerIsDead, recordedProcess, type Lock } from './lease.ts';
import { pickWork, stallReason } from './scheduler.ts';
import { runTurn } from './turn.ts';
import { scrubSecrets } from './providers/api/common.ts';
import { validateSettings, validateTeamSize } from './settings.ts';
import { chromeRenderer, type PageRenderer } from './render.ts';
import { devToolsPorts } from './chrome.ts';
import { configuredDaemonPort, servedPorts } from './ports.ts';
import { amberNotes, doneNote, runReport, suiteBaseline, suiteRecords } from './report.ts';
import { defaultSuiteRunner, provesWholeSuite, reusableEvidence, suiteOutcome, type SuiteRecord, type SuiteRunner } from './suite.ts';
import { budgetNote, estimateTurns, moreTurns } from './estimate.ts';
import { runSecondLook } from './hygiene.ts';
import { installedVersions, pathVenv, provisionToolchain, range, toolchainSpec, toolchainsEnabled, type Toolchain, type ToolchainSpec } from './toolchains.ts';
import {
  ProjectError,
  cloneProject,
  envExcludes,
  handBackProject,
  linkEnvs,
  inspectProject,
  projectChanges,
  projectFileDiff,
  projectOverview,
  projectRef,
  type ChangedFile,
  type HandBackResult,
  type ProjectInfo,
} from './project.ts';

/** The largest turn budget a run can have (the same limit as the settings). */
const MAX_BUDGET = 1000;
import { codeAccessOf, type Provider, type ProviderUsage } from './providers/types.ts';
import type { TeamAbilities } from './abilities.ts';

const PAUSING_NOTE = 'Pausing. Agents finish their current step first.';

export interface EngineOptions {
  store: Store;
  providers: ProviderRegistry;
  /** Where run workspaces live. */
  home: string;
  /** How often the loop re-checks the database for pauses and edits made elsewhere. */
  pollMs?: number;
  /**
   * Opens web pages for reviews and check tasks. Default: a headless Chrome if one is
   * installed. Null turns the page check off (tests use a stand-in).
   */
  renderer?: PageRenderer | null;
  /** Folders a run's project may be in. Default: the home folder. */
  projectRoots?: string[];
  /**
   * Runs the project's tests on the starting commit, in a sandbox. Default: Orchez's own sandbox
   * where it has one (macOS). Null: no baseline (the reason is recorded).
   */
  suiteRunner?: SuiteRunner | null;
  /**
   * Ports on this computer that Orchez's test runs must never reach: the daemon's own and its
   * page servers'. Read at every test run, since they are only known once the servers listen.
   */
  protectedPorts?: () => number[];
  /**
   * Prepares the Python versions and checkers a project declares (toolchains.ts). Default: with
   * uv, into the shared cache, unless ORCHEZ_TOOLCHAINS=off. Null: never.
   */
  provisionToolchain?: ((spec: ToolchainSpec, opts: { signal: AbortSignal; onStatus: (s: string) => void }) => Promise<Toolchain>) | null;
  /** How long a turn waits for them before it goes on without (default TOOLCHAIN_WAIT_MS). */
  toolchainWaitMs?: number;
}

/** How the baseline's test process is recorded in the process list (it belongs to no agent). */
const BASELINE_PROCESS = 'orchez:baseline';

/** How long the suite may take on the starting commit. */
const BASELINE_TIMEOUT_MS = 10 * 60_000;

/**
 * The coordinator. It plans a team, then loops: pick the next piece of work for each idle
 * agent, run one turn, merge the result, update the board. Everything it knows is in the
 * store, so any process can pick a run back up after a crash.
 */
export class Engine {
  readonly store: Store;
  readonly providers: ProviderRegistry;
  readonly home: string;
  readonly ownerId = `${hostname()}:${process.pid}:${randomBytes(3).toString('hex')}`;
  private loops = new Map<string, Promise<void>>();
  private aborts = new Map<string, Map<string, AbortController>>();
  private locks = new Map<string, FileLock>();
  /** Runs this process is planning right now, with a way to cancel the planner call. */
  private planning = new Map<string, AbortController>();
  /** Planning calls in flight, so shutdown can wait until they have stopped writing. */
  private planners = new Set<Promise<void>>();
  private wakers = new Map<string, () => void>();
  private pollMs: number;
  private shuttingDown = false;
  readonly renderer: PageRenderer | null;
  private projectRoots: string[] | undefined;
  private suiteRunner: SuiteRunner | null;
  private protectedPorts: () => number[];
  /** Baseline test runs in flight, with a way to stop them. */
  private baselines = new Map<string, { ac: AbortController; done: Promise<void> }>();
  private readonly toolchainWaitMs: number | undefined;
  private provision: EngineOptions['provisionToolchain'];
  /** Toolchains being prepared, with a way to stop them. */
  private toolchains = new Map<string, { ac: AbortController; done: Promise<void> }>();

  constructor(opts: EngineOptions) {
    this.store = opts.store;
    this.providers = opts.providers;
    this.home = opts.home;
    this.projectRoots = opts.projectRoots;
    this.pollMs = opts.pollMs ?? 400;
    this.renderer = opts.renderer === undefined ? chromeRenderer() : opts.renderer;
    this.suiteRunner = opts.suiteRunner === undefined ? defaultSuiteRunner() : opts.suiteRunner;
    this.protectedPorts = opts.protectedPorts ?? (() => []);
    this.toolchainWaitMs = opts.toolchainWaitMs;
    this.provision = opts.provisionToolchain === undefined ? (toolchainsEnabled() ? (spec, o) => provisionToolchain(spec, o) : null) : opts.provisionToolchain;
  }

  /** What agents of a run on this provider can do: the planner and the app show it. */
  abilities(provider: Provider, settings: RunSettings): TeamAbilities {
    return {
      checksRunCode: codeAccessOf(provider, { allowShell: settings.allowShell, sandbox: settings.verify }),
      // Makers get the same sandbox as checks, so they run their tests before handing work over.
      workRunsCode: codeAccessOf(provider, { allowShell: settings.allowShell, sandbox: settings.verify }),
      pageCheck: settings.verify && !!this.renderer,
    };
  }

  private ws(run: Run) {
    return new Workspace(run.workspace);
  }

  /** Git operations on a run's repository, serialised across every process on this machine. */
  private lock(runId: string): Lock {
    let m = this.locks.get(runId);
    if (!m) this.locks.set(runId, (m = new FileLock(join(this.mustRun(runId).workspace, '.git-lock'))));
    return m;
  }

  private emit = (...args: Parameters<Store['addEvent']>) => this.store.addEvent(...args);

  // ---------------------------------------------------------------------------
  // Creating and planning

  /**
   * Can a run work in this folder? What Orchez found there, or a ProjectError that says why not.
   * `cwd` resolves a relative path (the CLI's working folder).
   */
  inspectProject(path: string, opts: { cwd?: string } = {}): Promise<ProjectInfo> {
    return inspectProject(path, { roots: this.projectRoots, forbidden: [this.home], cwd: opts.cwd });
  }

  async createRun(input: {
    task: string;
    providerId: string;
    model?: string | null;
    settings?: Partial<RunSettings>;
    teamSize?: number;
    /** Work in this folder of the person's (a git repository) instead of an empty one. */
    project?: string | null;
    /** Resolves a relative project path. */
    cwd?: string;
    /** Plan in the background and return immediately (daemon), or wait (CLI). */
    wait?: boolean;
  }): Promise<Run> {
    const goal = input.task.trim();
    if (!goal) throw new Error('Describe the job first.');
    const model = checkModel(input.model);
    this.providers.get(input.providerId); // validate early
    // Types and ranges are checked here for every caller; whether shell access may be
    // turned on is the caller's decision (it needs the user's consent on this machine).
    const settings = validateSettings(input.settings, { allowShell: true });
    const teamSize = validateTeamSize(input.teamSize);
    // Checked before the run exists: a folder Orchez can't use never becomes a failed run.
    const project = input.project?.trim() ? projectRef(await this.inspectProject(input.project, { cwd: input.cwd })) : null;
    const id = newRunId();
    const run = this.store.createRun({
      id,
      title: cutAtWord(goal.split('\n')[0], 60),
      task: goal,
      providerId: input.providerId,
      model,
      workspace: join(this.home, 'runs', id),
      settings,
      status: 'planning',
      // Planning holds the lease from the first moment, so no sweep mistakes it for abandoned.
      owner: this.ownerId,
      project,
    });
    this.emit(run.id, 'run.created', {
      task: goal,
      providerId: run.providerId,
      ...(teamSize ? { teamSize } : {}),
      ...(project ? { project: { root: project.root, base: project.base, branch: project.branch } } : {}),
    });
    const planning = this.track(this.plan(run.id, teamSize));
    if (input.wait === false) {
      planning.catch(() => undefined);
      return run;
    }
    await planning;
    return this.store.getRun(run.id)!;
  }

  /**
   * Plan a run again after its planning failed: a bad or missing key, a used-up limit, a
   * CLI that wasn't signed in. The job, the provider and the settings are kept, so the
   * person fixes the cause and tries again instead of typing the job again. Only a run
   * that never got a team can be planned again. Like `createRun`, it takes the lease
   * before planning, so the recovery sweep leaves it alone.
   */
  async replan(runId: string, opts: { wait?: boolean } = {}): Promise<Run> {
    const run = this.mustRun(runId);
    if (!canReplan(run, this.store.getAgents(runId, { includeRemoved: true }).length)) {
      throw new Error('Only a run whose planning failed, and that has no team yet, can be planned again.');
    }
    this.providers.get(run.providerId); // the provider may have been removed since
    if (!this.store.acquireLease(runId, this.ownerId, LEASE_STALE_MS)) throw new Error('Another Orchez process is working on this run.');
    this.store.updateRun(runId, { status: 'planning', statusNote: null });
    this.emit(runId, 'run.status', { status: 'planning', note: 'Planning again' });
    const created = this.store.eventsAfter(runId, 0, 50).find((e) => e.type === 'run.created');
    const teamSize = typeof created?.data.teamSize === 'number' ? created.data.teamSize : undefined;
    const planning = this.track(this.plan(runId, teamSize));
    if (opts.wait === false) {
      planning.catch(() => undefined);
      return this.store.getRun(runId)!;
    }
    await planning;
    return this.store.getRun(runId)!;
  }

  private track(p: Promise<void>): Promise<void> {
    const settled = p.then(
      () => undefined,
      () => undefined,
    );
    this.planners.add(settled);
    void settled.finally(() => this.planners.delete(settled));
    return p;
  }

  private async plan(runId: string, teamSize?: number) {
    const run = this.store.getRun(runId)!;
    const ac = new AbortController();
    this.planning.set(runId, ac);
    // Heartbeats while planning; if another process declared the run dead, stop planning it.
    const hb = setInterval(() => {
      if (!this.store.heartbeat(runId, this.ownerId)) ac.abort();
    }, 3000);
    const stillMine = () => {
      const r = this.store.getRun(runId);
      return r?.status === 'planning' && r.owner === this.ownerId;
    };
    // What the planner used, kept for the cost line even when planning fails after it answered.
    let planUsage: ProviderUsage | null = null;
    try {
      const ws = this.ws(run);
      let overview: string | null = null;
      if (run.project) {
        const project = run.project;
        this.store.updateRun(runId, { statusNote: `Copying ${project.name} from its last commit` });
        await ws.initFrom((repo) => cloneProject(project, repo), envExcludes(project));
        // The tests run on the starting commit while the planner thinks, so they add no wait.
        this.startBaseline(runId);
        const tools = this.startToolchain(runId);
        overview = await projectOverview(project, ws.repo);
        if (tools) {
          overview += `\n\nOrchez is preparing Python ${range(tools.pythons)} for the team, each with the project's dependencies and pytest${tools.tools.length ? `, and the project's checkers (${tools.tools.map((t) => /^[A-Za-z0-9._-]+/.exec(t)![0]).join(', ')})` : ''}. Every agent that runs code can use them, so a check can cover each Python version the project supports.`;
        }
      } else {
        await ws.init(run.task);
      }
      const provider = this.providers.get(run.providerId);
      this.store.updateRun(runId, { statusNote: `Planning a team with ${provider.label}` });
      const res = await planTeam(provider, run.task, {
        teamSize,
        maxTurns: run.settings.maxTurns,
        abilities: this.abilities(provider, run.settings),
        project: overview,
        projectDir: run.project ? ws.repo : null,
        model: run.model,
        signal: ac.signal,
        onActivity: (summary) => this.emit(runId, 'turn.activity', { kind: 'status', summary }, { agentId: 'planner' }),
      });
      planUsage = res.usage;
      if (!stillMine()) return;
      // Stopped while the planner was answering (shutdown): don't build a team now.
      if (ac.signal.aborted) throw new Error('Planning was stopped.');
      await this.applyPlan(runId, res.plan);
      for (const w of res.warnings) this.emit(runId, 'run.warning', { message: w });
      // Before Start, say whether the plan fits the turn budget.
      const estimate = estimateTurns(res.plan.tasks.map((t) => ({ reviewer: t.reviewer ?? null })));
      const fit = budgetNote(estimate, run.settings.maxTurns);
      this.store.updateRun(runId, {
        title: res.plan.title || run.title,
        status: 'draft',
        statusNote: fit ?? 'Review the team, then start the run.',
      });
      this.emit(runId, 'run.planned', { agents: res.plan.agents.length, tasks: res.plan.tasks.length, fallback: res.fallback, turns: estimate, usage: res.usage });
      this.emit(runId, 'run.status', { status: 'draft' });
    } catch (err) {
      if (!stillMine()) return;
      // The run is left "failed" with the reason, and can be planned again once that is fixed
      // (`replan`): nothing was built yet, so there is nothing to pause or resume.
      const msg = this.shuttingDown
        ? 'Orchez shut down before the team was planned. Plan it again, or start a new run.'
        : `Planning failed: ${scrubSecrets((err as Error).message)}`;
      this.store.updateRun(runId, { status: 'failed', statusNote: msg });
      const usage = planUsage ?? planUsageOf(err);
      this.emit(runId, 'run.status', { status: 'failed', note: msg, ...(usage ? { usage } : {}) });
      throw err;
    } finally {
      clearInterval(hb);
      this.planning.delete(runId);
      this.store.releaseLease(runId, this.ownerId);
    }
  }

  /**
   * Run the project's test command once on the commit the run started from, in a sandbox, so
   * failures that were there before are known and never blamed on the team. In the background:
   * nothing waits for it, and a turn that starts before it ends is told so.
   */
  private startBaseline(runId: string) {
    const run = this.store.getRun(runId);
    const command = run?.project?.testCommand;
    if (!run?.project || !command) return;
    const current = this.baselines.get(runId);
    if (current) {
      // Stopped, and still cleaning up (a Stop and a quick Resume): once it has ended, start again
      // if the run is still going on, or it would stay "stopped" for the rest of the session.
      if (current.ac.signal.aborted) {
        void current.done.then(() => {
          const now = this.store.getRun(runId);
          if (now && (now.status === 'running' || now.status === 'planning') && !this.shuttingDown && this.store.ownsRun(runId, this.ownerId)) this.startBaseline(runId);
        });
      }
      return;
    }
    // One record per run, unless the last one was cut short by a stop or a shutdown.
    const last = suiteBaseline(this.store, runId);
    if (last && !last.stopped) return;
    const project = run.project;
    const skip = (why: string) => {
      const rec: SuiteRecord = { command, tree: '', commit: project.base, by: 'orchez', taskId: null, outcome: 'error', counts: null, failing: [], complete: false, why, at: Date.now() };
      this.emit(runId, 'suite.baseline', rec as unknown as Record<string, unknown>);
    };
    if (!run.settings.verify) return skip('checks that run code are turned off for this run');
    const runner = this.suiteRunner;
    if (!runner) return skip('Orchez can run the tests by itself only on macOS so far');
    // A baseline an Orchez that crashed left running (while planning, say): stop it before its
    // record is replaced by this one's, or nothing would ever stop it. One whose Orchez is alive
    // is that Orchez's to stop; it runs in a folder of its own.
    for (const p of this.store.processes(runId)) {
      if (p.agentId !== BASELINE_PROCESS || p.owner === this.ownerId || !leaseOwnerIsDead(p.owner)) continue;
      const state = recordedProcess(p);
      if (state === 'ours') killGroupSync(p);
      else if (state === 'unknown') this.warnUnknownProcess(runId, p, 'Orchez’s test run');
      this.store.clearProcess(runId, p.agentId, p.pid);
    }
    const ac = new AbortController();
    // Stopped with a reason (the run stopped or finished, Orchez shut down): say so, so no screen
    // shows it as still running. Deleting the run gives none.
    const stopped = () => {
      const why = typeof ac.signal.reason === 'string' ? ac.signal.reason : null;
      if (!why || !this.store.getRun(runId)) return;
      try {
        this.emit(runId, 'suite.baseline', { command, tree: '', commit: project.base, by: 'orchez', taskId: null, outcome: 'error', counts: null, failing: [], complete: false, why, stopped: true, at: Date.now() });
      } catch {
        // the database is already closed
      }
    };
    // A folder per attempt, named for this Orchez's process: a baseline still stopping (or another
    // Orchez's) cleans up only its own, and one whose Orchez died is swept (removeDeadBaselines).
    const attempt = `${process.pid}-${randomBytes(4).toString('hex')}`;
    const dir = join(run.workspace, `baseline-${attempt}`);
    const tmp = join(run.workspace, `baseline-tmp-${attempt}`);
    const ws = this.ws(run);
    const work = async () => {
      try {
        const tree = await this.lock(runId).run(async () => {
          await this.removeDeadBaselines(run);
          await ws.addDetached(dir, project.base);
          return ws.head(`${project.base}^{tree}`);
        });
        if (ac.signal.aborted) return stopped();
        linkEnvs(dir, project.envs);
        let pid: number | null = null;
        const res = await runner.run({
          command,
          cwd: dir,
          tmp,
          allowRead: [...new Set(project.envs.flatMap((e) => e.readPaths))],
          denyRead: [this.home],
          denyWrite: [join(dir, '.git'), ws.repo],
          denyPorts: this.closedPorts(),
          timeoutMs: BASELINE_TIMEOUT_MS,
          signal: ac.signal,
          // Recorded like an agent's process: a restarted Orchez, or deleting the run, stops it.
          onSpawn: (p) => {
            if (!this.store.getRun(runId)) return;
            pid = p;
            this.store.setProcess({ runId, agentId: BASELINE_PROCESS, pid: p, host: hostname(), owner: this.ownerId, startedAt: Date.now() });
          },
        }).finally(() => {
          if (pid !== null && this.store.getRun(runId)) this.store.clearProcess(runId, BASELINE_PROCESS, pid);
        });
        if (ac.signal.aborted) return stopped();
        const rec: SuiteRecord = { command, tree, commit: project.base, by: 'orchez', taskId: null, ...suiteOutcome(res.output, res.ok, { timedOut: res.timedOut }), ms: res.ms, at: Date.now() };
        if (res.timedOut) rec.why = `it took longer than ${Math.round(BASELINE_TIMEOUT_MS / 60_000)} minutes`;
        if (this.store.getRun(runId)) this.emit(runId, 'suite.baseline', rec as unknown as Record<string, unknown>);
      } catch (err) {
        if (ac.signal.aborted) stopped();
        else if (this.store.getRun(runId)) skip(`it could not start: ${scrubSecrets((err as Error).message).split('\n')[0].slice(0, 200)}`);
      } finally {
        if (existsSync(run.workspace)) await this.lock(runId).run(() => ws.removeDetached(dir)).catch(() => undefined);
        rmSync(dir, { recursive: true, force: true });
        rmSync(tmp, { recursive: true, force: true });
      }
    };
    const done = work().finally(() => this.baselines.delete(runId));
    this.baselines.set(runId, { ac, done });
  }

  /**
   * Prepare the interpreters and checkers the project declares, in the background (toolchains.ts),
   * once per run: the result is the `toolchain.ready` event. Turns that start before it ends wait
   * for it. Returns what is being prepared, or null when there is nothing to do.
   */
  private startToolchain(runId: string): ToolchainSpec | null {
    const run = this.store.getRun(runId);
    if (!run?.project || !this.provision || this.toolchains.has(runId)) return null;
    // Only for turns in the provider's sandbox, where agents can read the cache but not change it,
    // and only for a provider that puts them on its PATH.
    if (!run.settings.verify || run.settings.allowShell) return null;
    const provider = this.providers.has(run.providerId) ? this.providers.get(run.providerId) : null;
    if (!provider?.takesPath || codeAccessOf(provider, { allowShell: false, sandbox: true }) !== 'sandbox') return null;
    if (this.store.eventsOfType(runId, 'toolchain.ready').length) return null;
    // No newer pytest or checkers than the person's own venv has: the project's, or the one on PATH that its test command runs with.
    const venvs = run.project.envs.filter((e) => e.kind === 'python').map((e) => e.path);
    const onPath = venvs.length ? null : pathVenv();
    const ceilings = Object.assign({}, ...[...venvs, ...(onPath ? [onPath] : [])].map(installedVersions));
    const spec = toolchainSpec(join(run.workspace, 'main'), { ceilings });
    if (!spec) return null;
    const ac = new AbortController();
    const done = this.provision(spec, { signal: ac.signal, onStatus: (summary) => this.emit(runId, 'turn.activity', { kind: 'status', summary }) })
      .then((tc) => {
        if (!ac.signal.aborted && this.store.getRun(runId)) this.emit(runId, 'toolchain.ready', tc as unknown as Record<string, unknown>);
      })
      .catch((err: Error) => {
        if (!ac.signal.aborted && this.store.getRun(runId)) this.emit(runId, 'toolchain.ready', { bin: null, readPaths: [], pythons: [], tools: [], srcLayout: false, notes: [`Orchez couldn't prepare Python ${range(spec.pythons)}: ${scrubSecrets(err.message).slice(0, 200)}`], ms: 0 });
      })
      .finally(() => this.toolchains.delete(runId));
    this.toolchains.set(runId, { ac, done });
    return spec;
  }

  /**
   * The ports Orchez's test runs may not connect to right now: the daemon's, its page servers',
   * live Chromes' DevTools. An engine without a daemon of its own (the CLI's) still closes the
   * daemon's usual port and whatever a daemon on this home announced: one may be running.
   */
  closedPorts(): number[] {
    return [...new Set([...this.protectedPorts(), configuredDaemonPort(), ...servedPorts(this.home), ...devToolsPorts()])].filter((p) => p > 0);
  }

  /**
   * The checkouts and temp folders of baselines whose Orchez died (`baseline-<pid>-<nonce>`): nothing
   * else would ever remove them, or their registration in the run's repository. Call under the lock.
   */
  private async removeDeadBaselines(run: Run) {
    let names: string[];
    try {
      names = readdirSync(run.workspace);
    } catch {
      return;
    }
    const ws = this.ws(run);
    let removed = false;
    for (const name of names) {
      const m = /^baseline-(tmp-)?(\d+)-[0-9a-f]+$/.exec(name);
      if (!m || !leaseOwnerIsDead(`${hostname()}:${m[2]}`)) continue;
      const dir = join(run.workspace, name);
      if (m[1]) rmSync(dir, { recursive: true, force: true });
      else await ws.removeDetached(dir).catch(() => rmSync(dir, { recursive: true, force: true }));
      removed = true;
    }
    if (removed) await ws.pruneWorktrees();
  }

  /** Resolves once the run's baseline test run (if any) has ended. */
  async waitForBaseline(runId: string) {
    await this.baselines.get(runId)?.done;
  }

  /** Stop the baseline; `why` is recorded ("the run was stopped before it finished"). */
  private stopBaseline(runId: string, why?: string) {
    this.baselines.get(runId)?.ac.abort(why);
  }

  private async applyPlan(runId: string, plan: TeamPlan) {
    const run = this.store.getRun(runId)!;
    const team = plan.agents.map((a) => ({ id: a.id, name: a.name, role: a.role }));
    for (const bp of plan.agents) {
      const agent = this.store.addAgent({
        runId,
        id: bp.id,
        name: bp.name,
        role: bp.role,
        prompt: renderPrompt(bp, run.task, team),
        providerId: null,
        model: null,
      });
      this.emit(runId, 'agent.added', { name: agent.name, role: agent.role }, { agentId: agent.id });
    }
    const ids: string[] = [];
    for (const t of plan.tasks) {
      const task = this.store.addTask({
        runId,
        title: t.title,
        description: t.description,
        kind: t.check ? 'check' : 'work',
        assignee: t.assignee,
        reviewer: t.reviewer ?? null,
        dependsOn: (t.dependsOn ?? []).map((n) => ids[n - 1]).filter(Boolean),
        createdBy: 'planner',
      });
      ids.push(task.id);
      this.emit(runId, 'task.created', { title: task.title, assignee: task.assignee }, { taskId: task.id });
    }
    this.store.updateRun(runId, { acceptance: (plan.acceptance ?? []).map((c, i) => ({ id: `A${i + 1}`, ...c })) });
    await this.syncTeamFolder(runId, 'Team proposed by the planner');
  }

  /** Mirror the job cards into `.team/` in the run's repo, so every edit is a git diff. */
  async syncTeamFolder(runId: string, message: string) {
    const run = this.store.getRun(runId)!;
    const agents = this.store.getAgents(runId, { includeRemoved: true });
    const active = agents.filter((a) => a.status !== 'removed');
    const roster = [
      `# Team`,
      '',
      `Job: ${run.task.split('\n')[0]}`,
      '',
      ...active.map((a) => `- **${a.name}** (\`${a.id}\`, rev ${a.rev}): ${a.role}`),
      '',
    ].join('\n');
    await this.lock(runId).run(() =>
      this.ws(run).commitToMain(
        [
          { path: '.team/team.md', content: roster },
          ...agents.map((a) => ({ path: `.team/agents/${a.id}.md`, content: a.status === 'removed' ? null : toCardFile(a) })),
        ],
        message,
      ),
    );
  }

  // ---------------------------------------------------------------------------
  // Editing the team (before or during a run)

  /**
   * Edit an agent. With `expectRev`, the edit is refused if the card changed since the
   * caller read it (another window or the CLI saved in between), instead of overwriting.
   */
  async updateAgent(
    runId: string,
    agentId: string,
    patch: Partial<Pick<Agent, 'name' | 'role' | 'prompt' | 'providerId' | 'model'>>,
    opts: { expectRev?: number } = {},
  ) {
    const before = this.mustAgent(runId, agentId);
    if (opts.expectRev !== undefined && opts.expectRev !== before.rev) {
      throw new Error(`${before.name}'s job card was changed elsewhere since you opened it (now rev ${before.rev}). Reopen it to see the latest, then edit again.`);
    }
    if (patch.providerId) this.providers.get(patch.providerId);
    patch = { ...patch };
    if (patch.name !== undefined) {
      patch.name = patch.name.trim();
      if (!patch.name) throw new Error('Give the agent a name.');
    }
    if (patch.model !== undefined) patch.model = checkModel(patch.model);
    const renamed = patch.name !== undefined && patch.name !== before.name;
    const roleChanged = patch.role !== undefined && patch.role !== before.role;
    if (renamed) {
      const basePrompt = patch.prompt ?? before.prompt;
      const nextSelfPrompt = renameSelfInPrompt(basePrompt, agentId, before.name, patch.name!);
      if (nextSelfPrompt !== before.prompt) patch.prompt = nextSelfPrompt;
    }
    const changed = Object.entries(patch).filter(([k, v]) => v !== undefined && (before as unknown as Record<string, unknown>)[k] !== v);
    if (!changed.length) return before;
    const agent = this.store.updateAgent(runId, agentId, { ...patch, rev: before.rev + 1 });
    this.emit(
      runId,
      'agent.updated',
      { fields: changed.map(([k]) => k), rev: agent.rev, appliesAt: agent.status === 'working' ? 'next turn' : 'now' },
      { agentId },
    );
    if (renamed || roleChanged) {
      for (const other of this.store.getAgents(runId)) {
        if (other.id === agentId) continue;
        const nextPrompt = updateTeammateInPrompt(
          other.prompt,
          agentId,
          before.name,
          agent.name,
          roleChanged ? agent.role : undefined,
        );
        if (nextPrompt !== other.prompt) {
          const updated = this.store.updateAgent(runId, other.id, { prompt: nextPrompt, rev: other.rev + 1 });
          this.emit(
            runId,
            'agent.updated',
            { fields: ['prompt'], rev: updated.rev, appliesAt: updated.status === 'working' ? 'next turn' : 'now' },
            { agentId: other.id },
          );
        }
      }
    }
    const commitMsg = renamed ? `Rename ${before.name} to ${agent.name}` : `Edit ${agent.name}'s job card (rev ${agent.rev})`;
    await this.syncTeamFolder(runId, commitMsg);
    this.wake(runId);
    return agent;
  }

  async addAgent(runId: string, input: { name: string; role?: string; prompt?: string; providerId?: string | null }) {
    const run = this.mustRun(runId);
    const existing = this.store.getAgents(runId, { includeRemoved: true });
    let id = slugify(input.name);
    const base = id;
    for (let i = 2; existing.some((a) => a.id === id); i++) id = `${base}-${i}`;
    const role = input.role?.trim() || `Helps with ${input.name.toLowerCase()}.`;
    const team = [...existing.filter((a) => a.status !== 'removed'), { id, name: input.name, role }];
    const prompt =
      input.prompt ??
      renderPrompt(
        {
          id,
          name: input.name,
          role,
          why: 'Added by you.',
          responsibilities: [role],
          rules: ['Stay within your area; ask teammates before changing their files.'],
          handoffs: ['Report to the reviewer when a task is finished.'],
          reviewCriteria: ['The task description is fully covered.'],
        },
        run.task,
        team,
      );
    const agent = this.store.addAgent({ runId, id, name: input.name, role, prompt, providerId: input.providerId ?? null, model: null });
    this.emit(runId, 'agent.added', { name: agent.name, role: agent.role, by: 'user' }, { agentId: id });
    await this.syncTeamFolder(runId, `Add ${agent.name} to the team`);
    this.wake(runId);
    return agent;
  }

  /** Remove an agent. Its open tasks move to the teammate with the least work. */
  async removeAgent(runId: string, agentId: string) {
    const agent = this.mustAgent(runId, agentId);
    const working = agent.status === 'working';
    // If the agent is mid-turn here, stop it. If the run is driven by another process, that
    // process sees the agent marked removed in the database and stops the turn itself.
    this.aborts.get(runId)?.get(agentId)?.abort();
    this.store.updateAgent(runId, agentId, { status: 'removed', currentTaskId: null });
    const remaining = this.store.getAgents(runId);
    const load = (id: string) => this.store.getTasks(runId).filter((t) => t.assignee === id && t.status !== 'done').length;
    const moved: string[] = [];
    for (const t of this.store.getTasks(runId)) {
      if (t.status === 'done') continue;
      const patch: Partial<Task> = {};
      if (t.assignee === agentId) {
        const heir = remaining.filter((a) => a.id !== t.reviewer).sort((a, b) => load(a.id) - load(b.id))[0] ?? remaining[0];
        patch.assignee = heir?.id ?? null;
        if (t.status === 'doing') patch.status = 'todo';
        moved.push(`${t.id} → ${heir?.name ?? 'nobody'}`);
      }
      if (t.reviewer === agentId) {
        // Never approve by removal: hand the review to a teammate who didn't do the work,
        // or, if there is nobody, to the user.
        const author = patch.assignee ?? t.assignee;
        const reviews = (id: string) => this.store.getTasks(runId).filter((x) => x.reviewer === id && x.status !== 'done').length;
        const sub = remaining.filter((a) => a.id !== author).sort((a, b) => reviews(a.id) - reviews(b.id))[0];
        patch.reviewer = sub?.id ?? null;
        if (!sub && t.status === 'review') {
          patch.status = 'blocked';
          patch.note = `Needs a reviewer: ${agent.name} was removed and nobody else on the team can review it. Add a teammate, or check it yourself and mark it done.`;
        }
        moved.push(`review of ${t.id} → ${sub?.name ?? 'you'}`);
      }
      if (Object.keys(patch).length) {
        const nt = this.store.updateTask(runId, t.id, patch);
        this.emit(runId, 'task.updated', { status: nt.status, assignee: nt.assignee, reason: `${agent.name} was removed` }, { taskId: t.id });
      }
    }
    this.emit(runId, 'agent.removed', { name: agent.name, moved }, { agentId });
    this.refreshDraftNote(runId);
    // A running turn removes the folder itself once it has ended; never pull it out from under one.
    if (!working) await this.lock(runId).run(() => this.ws(this.mustRun(runId)).removeWorktree(agentId)).catch(() => undefined);
    await this.syncTeamFolder(runId, `Remove ${agent.name} from the team`);
    this.wake(runId);
  }

  /** Owners and reviewers must be on the team, and nobody reviews their own work. */
  private checkPeople(runId: string, assignee: string | null | undefined, reviewer: string | null | undefined) {
    for (const id of [assignee, reviewer]) {
      if (id && !this.store.getAgent(runId, id)) throw new Error(`There is no agent "${id}" in this run.`);
    }
    if (assignee && reviewer && assignee === reviewer) throw new Error("An agent can't review its own work. Pick another reviewer.");
  }

  addTask(runId: string, input: { title: string; description?: string; kind?: Task['kind']; assignee?: string | null; reviewer?: string | null; dependsOn?: string[] }) {
    this.mustRun(runId);
    this.checkPeople(runId, input.assignee, input.reviewer);
    const task = this.store.addTask({
      runId,
      title: input.title,
      description: input.description ?? '',
      kind: input.kind,
      assignee: input.assignee ?? null,
      reviewer: input.reviewer ?? null,
      dependsOn: input.dependsOn ?? [],
      createdBy: 'user',
    });
    this.emit(runId, 'task.created', { title: task.title, assignee: task.assignee, by: 'user' }, { taskId: task.id });
    this.refreshDraftNote(runId);
    this.wake(runId);
    return task;
  }

  updateTask(runId: string, taskId: string, patch: Partial<Pick<Task, 'title' | 'description' | 'assignee' | 'reviewer' | 'status' | 'note'>>) {
    const t = this.store.getTask(runId, taskId);
    if (!t) throw new Error(`No task ${taskId}`);
    // "Working" means an agent's turn is running; nothing would ever run it if set by hand.
    if (patch.status === 'doing' && t.status !== 'doing') {
      throw new Error(`${taskId} moves to Working when its owner picks it up. Set it to To do instead.`);
    }
    const reviewer = patch.reviewer !== undefined ? patch.reviewer : t.reviewer;
    if (patch.assignee !== undefined || patch.reviewer !== undefined) {
      this.checkPeople(runId, patch.assignee !== undefined ? patch.assignee : t.assignee, reviewer);
    }
    if (patch.status === 'review' && (!reviewer || !this.store.getAgent(runId, reviewer))) {
      throw new Error(`${taskId} has no reviewer. Pick a reviewer first, or mark it done.`);
    }
    // Retrying a blocked task resets its review counter. Retrying without an answer, or marking
    // the task done yourself, closes its question: you chose to go on without answering. The
    // agent asks again if it still can't go on.
    const extra: Partial<Task> = {
      ...(patch.status === 'todo' && t.status === 'blocked' ? { attempts: 0 } : {}),
      ...((patch.status === 'done' || (patch.status === 'todo' && t.status === 'blocked')) && t.question ? { question: null } : {}),
    };
    const nt = this.store.updateTask(runId, taskId, { ...patch, ...extra });
    this.emit(runId, 'task.updated', { status: nt.status, assignee: nt.assignee, by: 'user' }, { taskId });
    this.refreshDraftNote(runId);
    this.wake(runId);
    return nt;
  }

  /**
   * The person answers the question on a task. The answer is recorded on the task, where every
   * later briefing in the run shows it (the owner's, the reviewer's and the final check's), and
   * it goes to the owner as a message. A blocked task goes back to its owner's queue.
   */
  answerTask(runId: string, taskId: string, answer: string) {
    this.mustRun(runId);
    const t = this.store.getTask(runId, taskId);
    if (!t) throw new Error(`No task ${taskId}`);
    const text = answer.trim();
    if (!text) throw new Error('The answer is empty.');
    // Only an open question or a blocked task takes an answer: a second click, or a window that
    // hadn't caught up, must not record the same answer twice.
    if (!t.question && t.status !== 'blocked') throw new Error(`${taskId} has no open question to answer.`);
    // A task blocked for another reason (no reviewer, too many review rounds) has no recorded
    // question: a short label stands in for it in later briefings.
    const question = t.question ?? `${taskId} was blocked: ${cutAtWord((t.note ?? '').replace(/\s+/g, ' '), 200)}`;
    // Back where it was: a fix round goes on as a fix round with the reviewer's notes and its
    // round count; a block from hitting the review limit starts the count again, question or not
    // (otherwise the next "changes" review would block it again straight away).
    const back: Task['status'] | null = t.status === 'blocked' ? (t.question && t.attempts > 0 ? 'changes' : 'todo') : null;
    const atLimit = t.attempts > (this.store.getRun(runId)?.settings.maxFixCycles ?? Infinity);
    const owner = t.assignee && this.store.getAgent(runId, t.assignee)?.status !== 'removed' ? t.assignee : 'all';
    const msg = this.store.addMessage({ runId, from: 'user', to: owner, body: `About ${taskId}: ${text}`, taskId });
    const nt = this.store.updateTask(runId, taskId, {
      question: null,
      answers: [...t.answers, { question, answer: text, at: Date.now() }],
      ...(back ? { status: back, ...(t.question && !atLimit ? {} : { attempts: 0 }) } : {}),
      ...(t.note?.startsWith('Waiting for your answer') ? { note: `The person answered: ${text}` } : {}),
    });
    // A paused run said it was waiting for this answer: say what it waits for now. Before the
    // events, so a window that reloads on them sees the new note.
    const run = this.store.getRun(runId);
    if (run?.status === 'paused' && run.statusNote?.startsWith('Waiting for you')) {
      const still = stallReason(this.store.getTasks(runId), this.store.getAgents(runId));
      this.store.updateRun(runId, { statusNote: still.startsWith('Waiting for you') ? still : 'You answered. Resume the run to continue.' });
    }
    this.emit(runId, 'message', { id: msg.id, from: msg.from, to: msg.to, body: msg.body }, { taskId });
    this.emit(runId, 'task.updated', { status: nt.status, assignee: nt.assignee, by: 'user', answered: true }, { taskId });
    this.refreshDraftNote(runId);
    this.wake(runId);
    return nt;
  }

  postMessage(runId: string, input: { to: string; body: string; from?: string }) {
    this.mustRun(runId);
    // A message to someone who isn't on the team would be stored and never read.
    const to = input.to || 'all';
    if (to !== 'all') {
      const agent = this.store.getAgent(runId, to);
      if (!agent || agent.status === 'removed') throw new Error(`There is no agent "${to}" on this team. Send it to everyone, or to one of the team.`);
    }
    const msg = this.store.addMessage({ runId, from: input.from ?? 'user', to, body: input.body });
    this.emit(runId, 'message', { id: msg.id, from: msg.from, to: msg.to, body: msg.body });
    this.wake(runId);
    return msg;
  }

  /** Change a run's settings (validated); open windows hear about it through a run.updated event. */
  updateSettings(runId: string, patch: unknown, opts: { allowShell: boolean }): Run {
    const run = this.mustRun(runId);
    const next = { ...run.settings, ...validateSettings(patch, opts) };
    this.store.updateRun(runId, { settings: next });
    const r = this.refreshDraftNote(runId) ?? this.store.getRun(runId)!;
    this.emit(runId, 'run.updated', { settings: next });
    this.wake(runId);
    return r;
  }

  /**
   * A draft's note says whether the plan fits the budget. Keep it true when the budget, the
   * tasks or the team change. Returns the updated run, or null when it isn't a draft.
   */
  private refreshDraftNote(runId: string): Run | null {
    const run = this.store.getRun(runId);
    if (run?.status !== 'draft') return null;
    const fit = budgetNote(estimateTurns(this.store.getTasks(runId)), run.settings.maxTurns);
    return this.store.updateRun(runId, { statusNote: fit ?? 'Review the team, then start the run.' });
  }

  // ---------------------------------------------------------------------------
  // Run control

  /**
   * Start or continue a run. `addTurns` adds that many turns to the budget first. A run that
   * used up its budget and gets no number gets as many as its open tasks are likely to need
   * (at least 4), never a silent second budget. The budget never goes above 1000 turns.
   */
  start(runId: string, opts: { addTurns?: number } = {}): Promise<void> {
    const run = this.mustRun(runId);
    if (opts.addTurns !== undefined && (!Number.isInteger(opts.addTurns) || opts.addTurns < 1 || opts.addTurns > MAX_BUDGET)) {
      throw new Error(`More turns must be a whole number from 1 to ${MAX_BUDGET}.`);
    }
    if (opts.addTurns !== undefined && run.status === 'running') {
      throw new Error('The run is already running. Stop it first, then add turns.');
    }
    if (canReplan(run, this.store.getAgents(runId, { includeRemoved: true }).length)) {
      throw new Error('Planning failed for this run, so there is no team to start yet. Plan it again first.');
    }
    if (!['draft', 'paused', 'stopped', 'running', 'done'].includes(run.status)) {
      throw new Error(`Cannot start a run that is ${run.status}.`);
    }
    if (run.status === 'done' && this.store.getTasks(runId).every((t) => t.status === 'done')) {
      throw new Error('Every task is already done. Add a task to keep going.');
    }
    if (run.status !== 'running') {
      const spent = run.turnsUsed >= run.settings.maxTurns;
      const base = Math.max(run.turnsUsed, run.settings.maxTurns);
      const add = Math.min(opts.addTurns ?? (spent ? moreTurns(this.store.getTasks(runId)) : 0), MAX_BUDGET - base);
      if (add <= 0 && (spent || opts.addTurns !== undefined)) throw new Error(`This run has the largest budget there is (${MAX_BUDGET} turns).`);
      const settings = add > 0 ? { ...run.settings, maxTurns: base + add } : undefined;
      const verb = run.status === 'draft' ? 'Starting' : 'Continuing';
      const capped = opts.addTurns !== undefined && add < opts.addTurns ? `, all that fit under ${MAX_BUDGET}` : '';
      const note = add > 0 ? `${verb} with ${add} more turn${add === 1 ? '' : 's'}${capped} (budget ${settings!.maxTurns}).` : null;
      this.store.updateRun(runId, { status: 'running', statusNote: null, tested: null, notes: null, ...(settings ? { settings } : {}) });
      this.emit(runId, 'run.status', { status: 'running', ...(note ? { note, addedTurns: add } : {}) });
    }
    return this.ensureLoop(runId);
  }

  pause(runId: string) {
    const run = this.mustRun(runId);
    if (run.status !== 'running') return run;
    const r = this.store.updateRun(runId, { status: 'paused', statusNote: PAUSING_NOTE });
    this.emit(runId, 'run.status', { status: 'paused', by: 'user' });
    this.wake(runId);
    return r;
  }

  resume(runId: string) {
    return this.start(runId);
  }

  /** Stop now: running turns are interrupted; their partial work stays in their worktrees. */
  stop(runId: string) {
    this.mustRun(runId);
    const r = this.store.updateRun(runId, { status: 'stopped', statusNote: 'Stopped by you.' });
    for (const ac of this.aborts.get(runId)?.values() ?? []) ac.abort();
    this.stopBaseline(runId, 'the run was stopped before it finished');
    this.emit(runId, 'run.status', { status: 'stopped', by: 'user' });
    this.wake(runId);
    return r;
  }

  /**
   * Delete a run: its rows and its folder. A run that is running or being planned, or
   * whose loop is still finishing its last turns, must be stopped first.
   */
  deleteRun(runId: string): { folderRemoved: boolean } {
    const run = this.mustRun(runId);
    if (run.status === 'running' || run.status === 'planning') throw new Error('Stop the run before deleting it.');
    const held = run.owner && run.heartbeatAt && Date.now() - run.heartbeatAt < LEASE_STALE_MS && !leaseOwnerIsDead(run.owner);
    if (this.loops.has(runId) || held) throw new Error('Stop the run before deleting it: agents are still finishing their last step.');
    this.stopBaseline(runId);
    for (const p of this.store.processes(runId)) if (isRecordedProcess(p)) killGroupSync(p);
    // Only ever delete the folder Orchez made for this run.
    const expected = resolve(this.home, 'runs', runId);
    const folderRemoved = resolve(run.workspace) === expected && existsSync(expected);
    if (folderRemoved) rmSync(expected, { recursive: true, force: true });
    // A baseline still stopping can write for a moment longer: remove what it left once it has.
    const baseline = this.baselines.get(runId);
    if (folderRemoved && baseline) void baseline.done.finally(() => rmSync(expected, { recursive: true, force: true }));
    this.store.deleteRun(runId);
    this.locks.delete(runId);
    return { folderRemoved };
  }

  /** Resolves when the run's loop (if any) in this process has exited. */
  async waitForLoop(runId: string) {
    await this.loops.get(runId);
  }

  /**
   * After a crash or restart: take over every run that was running and whose previous
   * owner has stopped sending heartbeats. A run still being planned is left alone unless
   * its planner's lease has gone stale.
   */
  recover(): string[] {
    const resumed: string[] = [];
    for (const run of this.store.listRuns()) {
      // A run nobody drives now (a draft, or planning that crashed): processes an Orchez that died
      // left for it (its baseline test run) have nobody to stop them. A running run's are stopped
      // when it is picked up again.
      if (run.status !== 'running' && !this.loops.has(run.id) && !this.planning.has(run.id)) {
        this.stopOrphans(run.id);
        if (existsSync(run.workspace)) void this.lock(run.id).run(() => this.removeDeadBaselines(run)).catch(() => undefined);
      }
      if (run.status === 'planning') {
        if (this.planning.has(run.id)) continue;
        const stale = !run.owner || !run.heartbeatAt || Date.now() - run.heartbeatAt > LEASE_STALE_MS || leaseOwnerIsDead(run.owner);
        if (stale) {
          const note = 'Planning was interrupted. Plan it again, or start a new run.';
          this.store.updateRun(run.id, { status: 'failed', statusNote: note });
          this.emit(run.id, 'run.status', { status: 'failed', note });
        }
        continue;
      }
      if (run.status !== 'running' || this.loops.has(run.id)) continue;
      if (!this.takeLease(run.id)) continue;
      this.ensureLoop(run.id, { recovered: true }).catch(() => undefined);
      resumed.push(run.id);
    }
    return resumed;
  }

  /** Stop the recorded processes of a run whose owner (an Orchez on this computer) has died. */
  private stopOrphans(runId: string) {
    for (const p of this.store.processes(runId)) {
      if (p.agentId === BASELINE_PROCESS && this.baselines.has(runId)) continue;
      if (p.owner === this.ownerId || !leaseOwnerIsDead(p.owner)) continue;
      const state = recordedProcess(p);
      if (state === 'ours' && !killGroupSync(p)) continue; // try again at the next sweep
      if (state === 'unknown') this.warnUnknownProcess(runId, p, this.processName(runId, p));
      this.store.clearProcess(runId, p.agentId, p.pid);
    }
  }

  private processName(runId: string, p: { agentId: string }): string {
    return p.agentId.startsWith('orchez:') ? 'Orchez’s test run' : `${this.store.getAgent(runId, p.agentId)?.name ?? p.agentId}'s agent process`;
  }

  /** Something runs under a recorded pid, but Orchez can't tell whether it is that process: left alone, and said so. */
  private warnUnknownProcess(runId: string, p: { pid: number; agentId: string }, what: string) {
    const message = `Couldn’t tell whether ${what} from before (pid ${p.pid}) is still running, so it was left alone. If it is, stop it yourself.`;
    this.emit(runId, 'run.warning', { message }, p.agentId.startsWith('orchez:') ? {} : { agentId: p.agentId });
  }

  /**
   * We hold the lease and no loop of ours drives the run, so anything still marked as in
   * flight was left by a process that died or lost the run: stop its agent processes, put
   * interrupted tasks back and mark its agents idle. Returns the interrupted task ids.
   */
  private adopt(runId: string): string[] {
    for (const p of this.store.processes(runId)) {
      // Our own baseline, still running from before the run started: not a leftover.
      if (p.agentId === BASELINE_PROCESS && this.baselines.has(runId)) continue;
      const state = recordedProcess(p);
      if (state === 'unknown') this.warnUnknownProcess(runId, p, this.processName(runId, p));
      if (state === 'ours') {
        const ours = p.agentId.startsWith('orchez:');
        const what = this.processName(runId, p);
        if (!killGroupSync(p)) {
          throw new Error(`${what} from before (pid ${p.pid}) could not be stopped. Stop it, then resume.`);
        }
        this.emit(runId, 'run.warning', { message: `Stopped ${what} left over from before (pid ${p.pid}).` }, ours ? {} : { agentId: p.agentId });
      }
      this.store.clearProcess(runId, p.agentId, p.pid);
    }
    const interrupted: string[] = [];
    for (const t of this.store.getTasks(runId)) {
      if (t.status === 'doing') {
        // A fix that was cut off goes back to "changes" with the reviewer's notes intact;
        // first-time work goes back to the board.
        const wasFix = this.store.lastTaskEvent(runId, t.id, 'turn.start')?.data.kind === 'fix';
        this.store.updateTask(runId, t.id, wasFix ? { status: 'changes' } : { status: 'todo', note: 'Interrupted by a restart; starting this step again.' });
        interrupted.push(t.id);
      }
    }
    for (const a of this.store.getAgents(runId)) {
      if (a.status === 'working') this.store.updateAgent(runId, a.id, { status: 'idle', currentTaskId: null });
    }
    return interrupted;
  }

  /** Stop every loop in this process (used on shutdown). Runs stay "running" so they resume next start. */
  async shutdown(opts: { timeoutMs?: number } = {}) {
    this.shuttingDown = true;
    for (const ac of this.planning.values()) ac.abort();
    for (const b of this.baselines.values()) b.ac.abort('Orchez was shut down before it finished');
    for (const t of this.toolchains.values()) t.ac.abort();
    for (const [runId, m] of this.aborts) {
      for (const ac of m.values()) ac.abort();
      this.wake(runId);
    }
    // Planning started in the background (the daemon's createRun and replan) must have
    // stopped too, or it could still be writing to git and the database after we return.
    // A planner CLI gets its stop signal above; the wait is capped in case one ignores it.
    let timer: NodeJS.Timeout | undefined;
    const cap = new Promise<void>((res) => (timer = setTimeout(res, opts.timeoutMs ?? 15_000)));
    await Promise.all([Promise.allSettled([...this.loops.values()]), Promise.race([Promise.allSettled([...this.planners, ...[...this.baselines.values(), ...this.toolchains.values()].map((b) => b.done)]), cap])]);
    clearTimeout(timer);
  }

  private wake(runId: string) {
    this.wakers.get(runId)?.();
  }

  private takeLease(runId: string): boolean {
    const owner = this.store.getRun(runId)?.owner;
    if (owner && owner !== this.ownerId && leaseOwnerIsDead(owner)) this.store.releaseLease(runId, owner);
    return this.store.acquireLease(runId, this.ownerId);
  }

  private ensureLoop(runId: string, opts: { recovered?: boolean } = {}): Promise<void> {
    const existing = this.loops.get(runId);
    if (existing) return existing;
    if (!this.takeLease(runId)) {
      return Promise.reject(new Error('Another process is running this team. Stop it there, or wait a few seconds if it crashed.'));
    }
    let interrupted: string[];
    try {
      interrupted = this.adopt(runId);
    } catch (err) {
      this.store.releaseLease(runId, this.ownerId);
      const note = scrubSecrets((err as Error).message);
      this.store.updateRun(runId, { status: 'paused', statusNote: note });
      this.emit(runId, 'run.status', { status: 'paused', reason: 'error', note });
      return Promise.reject(err);
    }
    if (opts.recovered || interrupted.length) this.emit(runId, 'run.recovered', { interrupted });
    const p = this.loop(runId).finally(() => {
      this.loops.delete(runId);
      this.store.releaseLease(runId, this.ownerId);
    });
    this.loops.set(runId, p);
    return p;
  }

  private async loop(runId: string) {
    const inflight = new Map<string, Promise<void>>();
    const controllers = new Map<string, AbortController>();
    this.aborts.set(runId, controllers);
    // Losing the lease (another process took the run after our heartbeat went stale, e.g.
    // after a laptop sleep) stops every turn here at once; the new owner redoes them.
    let lost = false;
    const loseRun = () => {
      lost = true;
      for (const ac of controllers.values()) ac.abort();
      // The new owner runs its own baseline; this one would only add a late record after it.
      this.stopBaseline(runId);
      this.wake(runId);
    };
    const hb = setInterval(() => {
      if (!this.store.heartbeat(runId, this.ownerId)) loseRun();
    }, 3000);
    const ctx = { store: this.store, providers: this.providers, gitLock: this.lock(runId), owner: this.ownerId, home: this.home, renderer: this.renderer, baselinePending: (id: string) => this.baselines.has(id), suiteRunner: this.suiteRunner, closedPorts: () => this.closedPorts(), toolchainPending: (id: string) => this.toolchains.get(id)?.done, toolchainWaitMs: this.toolchainWaitMs };
    // A baseline cut short by a stop or a shutdown runs again now, and so does preparing the toolchains.
    this.startBaseline(runId);
    this.startToolchain(runId);
    try {
      await this.removeLeftoverWorktrees(runId);
      while (!this.shuttingDown && !lost) {
        if (!this.store.ownsRun(runId, this.ownerId)) {
          loseRun();
          break;
        }
        const run = this.store.getRun(runId);
        if (!run || run.status !== 'running') break;
        if (!inflight.size) await this.coverFinalCheck(runId);
        const tasks = this.store.getTasks(runId);
        const agents = this.store.getAgents(runId);

        if (tasks.length && tasks.every((t) => t.status === 'done')) {
          if (!inflight.size) {
            // Done says what was really checked: a run where nothing was run or opened is "not tested",
            // and one whose checks left reservations, or whose tests are flaky or newly failing, has notes.
            // Still testing the starting commit: the run doesn't wait for it, and says so.
            // (Again until none is left: one stopped by a Stop just before may restart as it ends.)
            while (this.baselines.has(runId)) {
              this.stopBaseline(runId, 'the run finished before it did');
              await this.waitForBaseline(runId);
            }
            const tree = await this.lock(runId).run(() => this.ws(run).head('main^{tree}'));
            // What a maintainability look still finds in the final code is a note.
            if (run.project) {
              // What was looked at goes with it, so the report never implies more was; a look that
              // failed part way counts for nothing (runSecondLook).
              const look = await runSecondLook(this.ws(run).repo, run.project.base, 'main');
              this.emit(runId, 'hygiene.checked', { tree, ...look });
            }
            const report = runReport(this.store, runId, { finalTree: tree });
            const handedBack = run.project ? await this.handBackAtEnd(runId) : null;
            this.store.updateRun(runId, { status: 'done', statusNote: [doneNote(report), handedBack].filter(Boolean).join(' '), tested: report.tested, notes: amberNotes(report.notes).length });
            this.emit(runId, 'run.status', { status: 'done', tested: report.tested, notes: amberNotes(report.notes).length, tree });
            break;
          }
        } else {
          const budgetLeft = run.settings.maxTurns - run.turnsUsed - inflight.size;
          const capacity = Math.min(run.settings.parallel - inflight.size, budgetLeft);
          let picks = capacity > 0 ? pickWork(tasks, agents, new Set(inflight.keys())).slice(0, capacity) : [];
          if (picks.length) {
            // Don't spend a turn while the user has unsaved edits in main/: the merge would fail.
            const dirty = await this.lock(runId).run(() => this.ws(run).mainChanges());
            if (dirty.length) {
              const note = dirtyMainNote(dirty);
              this.store.updateRun(runId, { status: 'paused', statusNote: note });
              this.emit(runId, 'run.status', { status: 'paused', reason: 'dirty', note });
              break;
            }
            // The board may have changed while we waited for git: pick again from fresh state,
            // with no await between picking and starting the turns.
            const fresh = this.store.getRun(runId);
            if (!fresh || fresh.status !== 'running' || !this.store.ownsRun(runId, this.ownerId)) continue;
            const room = Math.min(fresh.settings.parallel - inflight.size, fresh.settings.maxTurns - fresh.turnsUsed - inflight.size);
            picks = room > 0 ? pickWork(this.store.getTasks(runId), this.store.getAgents(runId), new Set(inflight.keys())).slice(0, room) : [];
            if (!picks.length && !inflight.size) continue; // look again from the top with fresh state
          }
          if (picks.length) {
            for (const pick of picks) {
              const ac = new AbortController();
              controllers.set(pick.agent.id, ac);
              const p = runTurn(ctx, runId, pick, ac.signal).finally(() => {
                inflight.delete(pick.agent.id);
                controllers.delete(pick.agent.id);
                this.wake(runId);
              });
              inflight.set(pick.agent.id, p);
            }
          }
          if (!inflight.size) {
            if (run.turnsUsed >= run.settings.maxTurns) {
              this.store.updateRun(runId, {
                status: 'stopped',
                statusNote: `Used the whole budget of ${run.settings.maxTurns} turn${run.settings.maxTurns === 1 ? '' : 's'}. Continue to give it more.`,
              });
              this.emit(runId, 'run.status', { status: 'stopped', reason: 'budget' });
            } else {
              const note = stallReason(tasks, agents);
              this.store.updateRun(runId, { status: 'paused', statusNote: note });
              this.emit(runId, 'run.status', { status: 'paused', reason: 'stalled', note });
            }
            break;
          }
        }
        // Sleep until a turn finishes, the user changes something, or the poll interval passes
        // (the poll catches changes made by another process, e.g. `pause` from the CLI).
        await new Promise<void>((res) => {
          const t = setTimeout(res, this.pollMs);
          this.wakers.set(runId, () => {
            clearTimeout(t);
            res();
          });
        });
        this.wakers.delete(runId);
        const now = this.store.getRun(runId);
        if (now?.status === 'stopped') for (const ac of controllers.values()) ac.abort();
        // An agent removed by another process (the CLI, say): stop its turn here.
        for (const [agentId, ac] of controllers) {
          if (this.store.getAgent(runId, agentId)?.status === 'removed') ac.abort();
        }
      }
    } finally {
      await Promise.allSettled([...inflight.values()]);
      const end = this.store.getRun(runId);
      if (!lost && end?.owner === this.ownerId && end.status === 'paused' && end.statusNote === PAUSING_NOTE) {
        this.store.updateRun(runId, { statusNote: 'Paused by you. Nobody is working; resume when ready.' });
      }
      clearInterval(hb);
      this.aborts.delete(runId);
    }
  }

  /**
   * A one-task job doesn't need a separate final check when the task's review approved exactly the
   * code the run ends with and the whole test suite passed on that code, run by Orchez or by the
   * reviewer itself: the check would run the same again. Old failures keep the check.
   * Orchez marks it done without a turn and says why. Anything else (more tasks, no test command,
   * a review that only relied on the maker's own run or ran some other command, a change since the
   * review, a check the person added, an acceptance criterion the review didn't see met) keeps the check.
   */
  private async coverFinalCheck(runId: string) {
    const tasks = this.store.getTasks(runId);
    const work = tasks.filter((t) => t.kind === 'work');
    if (work.length !== 1) return;
    const w = work[0];
    if (w.status !== 'done' || !w.reviewer) return;
    const checks = tasks.filter((t) => t.kind === 'check' && t.status === 'todo' && t.createdBy === 'planner' && !t.question && t.dependsOn.every((d) => tasks.find((x) => x.id === d)?.status === 'done'));
    if (!checks.length) return;
    // The approval must be the last turn on the task, and must have run the work without changing it.
    const last = this.store.lastTaskEvent(runId, w.id, 'turn.end');
    const v = last?.data.verified as { method?: string } | undefined;
    if (!last || last.data.kind !== 'review' || last.data.verdict !== 'approve' || last.data.merged || typeof last.data.reviewedTree !== 'string') return;
    if (v?.method !== 'executed') return;
    const run = this.mustRun(runId);
    // The final check is where every acceptance criterion gets tried: it is skipped only when the
    // approving review already saw each one met.
    const ticked = new Set((Array.isArray(last.data.acceptance) ? (last.data.acceptance as { id?: string; met?: boolean }[]) : []).filter((t) => t.met === true).map((t) => t.id));
    if (run.acceptance.some((c) => !ticked.has(c.id))) return;
    const command = run.project?.testCommand;
    if (!command) return;
    const tree = last.data.reviewedTree;
    // "Executed" alone can mean any command at all. What counts is a recorded run of the whole
    // suite on exactly the reviewed code, not the maker's own, that every run there agrees with.
    const records = suiteRecords(this.store, runId);
    const baseline = suiteBaseline(this.store, runId);
    if (!reusableEvidence(records, tree, command, baseline)) return;
    const ran = records.filter((r) => r.tree === tree && r.command === command && r.counts && (r.by === 'orchez' || r.by === last.agentId)).at(-1);
    // Only a fully passing run (with old failures in it, a runner that stops at the first failure
    // never ran the tests after them), by a runner Orchez reads in full, at least as big as a fully
    // known run on the starting commit.
    if (!ran || !provesWholeSuite(ran, baseline)) return;
    const now = await this.lock(runId).run(() => this.ws(run).head('main^{tree}'));
    if (now !== tree) return;
    const reviewer = this.store.getAgent(runId, w.reviewer)?.name ?? w.reviewer;
    for (const c of checks) {
      const fresh = this.store.getTask(runId, c.id);
      if (fresh?.status !== 'todo') continue;
      const note =
        ran.by === 'orchez'
          ? `Skipped: Orchez ran the tests on this exact code and ${reviewer} reviewed ${w.id} with them, so a separate final check would repeat it.`
          : `Skipped: ${reviewer}'s review of ${w.id} already ran the work on this exact code, so a separate final check would repeat it.`;
      const nt = this.store.updateTask(runId, c.id, { status: 'done', note });
      this.emit(runId, 'task.updated', { status: 'done', assignee: nt.assignee, note, coveredBy: w.id, by: 'orchez' }, { taskId: c.id });
    }
  }

  // ---------------------------------------------------------------------------
  // Runs in the person's project

  /**
   * Give the work back as a branch in the person's repository (see `handBackProject`). Any run
   * in a project can do it, finished or not; the run itself goes on as it was.
   */
  async handBack(runId: string): Promise<HandBackResult> {
    const run = this.mustRun(runId);
    if (!run.project) throw new ProjectError('This run doesn’t work in a project of yours, so there is no branch to make. Its result is in its folder.');
    const res = await this.lock(runId).run(() => handBackProject(this.mustRun(runId), { tasks: this.store.getTasks(runId), roots: this.projectRoots, forbidden: [this.home] }));
    if (res.handback) {
      const latest = this.mustRun(runId).project!;
      this.store.updateRun(runId, { project: { ...latest, handback: res.handback } });
      this.emit(runId, 'run.handback', { branch: res.handback.branch, sha: res.handback.sha, files: res.handback.files, repo: latest.root });
    }
    return res;
  }

  /** At the end of a run: hand the work back and say where it went, or why it couldn't go. Never throws. */
  private async handBackAtEnd(runId: string): Promise<string> {
    try {
      const { handback } = await this.handBack(runId);
      return handback
        ? `Your project has a new branch, ${handback.branch}, with the changes (${handback.files} file${handback.files === 1 ? '' : 's'}). Review it and merge it yourself.`
        : 'The team changed nothing in your project, so there is no branch.';
    } catch (err) {
      const message = scrubSecrets((err as Error).message);
      this.emit(runId, 'run.warning', { message });
      return message;
    }
  }

  /** The files the team changed in the project so far. */
  async projectChanges(runId: string): Promise<{ base: string; files: ChangedFile[] }> {
    const run = this.mustRun(runId);
    if (!run.project) throw new ProjectError('This run doesn’t work in a project of yours.');
    const ws = this.ws(run);
    if (!existsSync(join(ws.repo, '.git'))) return { base: run.project.base, files: [] };
    return { base: run.project.base, files: await projectChanges(ws.repo, run.project.base) };
  }

  /** The diff of one changed file. */
  projectFileDiff(runId: string, path: string) {
    const run = this.mustRun(runId);
    if (!run.project) throw new ProjectError('This run doesn’t work in a project of yours.');
    return projectFileDiff(this.ws(run).repo, run.project.base, path);
  }

  /** Worktrees of removed agents whose turn was cut off by a crash. */
  private async removeLeftoverWorktrees(runId: string) {
    const run = this.mustRun(runId);
    for (const a of this.store.getAgents(runId, { includeRemoved: true })) {
      if (a.status !== 'removed') continue;
      await this.lock(runId)
        .run(() => this.ws(run).removeWorktree(a.id))
        .catch(() => undefined);
    }
    // Copies a try made of a fixed commit (tries/<agent>) are made and taken away within one
    // turn; one still here was left by a crash. Nothing runs in them at the start of the loop.
    await this.lock(run.id)
      .run(() => this.ws(run).removeCopies())
      .catch(() => undefined);
  }

  private mustRun(runId: string): Run {
    const r = this.store.getRun(runId);
    if (!r) throw new Error(`No run ${runId}`);
    return r;
  }

  private mustAgent(runId: string, agentId: string): Agent {
    const a = this.store.getAgent(runId, agentId);
    if (!a || a.status === 'removed') throw new Error(`No agent ${agentId} in run ${runId}`);
    return a;
  }
}

/** A run can be planned again when planning failed before any team was written. */
export function canReplan(run: Pick<Run, 'status'>, agentCount: number): boolean {
  return run.status === 'failed' && agentCount === 0;
}

/**
 * A model name goes on a CLI's command line (`--model <name>`), so it may not look like an
 * option, and it is kept to a sane length. Empty means "the provider's default".
 */
export function checkModel(model: string | null | undefined): string | null {
  const m = model?.trim();
  if (!m) return null;
  if (m.length > 200) throw new Error('That model name is too long.');
  if (m.startsWith('-') || /[\s\u0000-\u001f]/.test(m)) throw new Error(`"${m.slice(0, 60)}" is not a model name.`);
  return m;
}
