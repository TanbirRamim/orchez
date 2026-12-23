import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { join } from 'node:path';
import { Engine, MockProvider, PLANNER_MARKER, writeServedPorts, clearServedPorts, ProviderRegistry, Store, git, processStartedAt, runReport, describeEvent, type CodeAccess, type Provider, type ProviderRequest, type ProviderResult } from '../src/index.ts';
import type { SuiteRunRequest, SuiteRunResult, SuiteRunner, ToolStep } from '../src/suite.ts';

/**
 * Lean runs: a review reuses the maker's run of the test suite when it is for exactly the code
 * under review, a one-task job's final check is skipped when its review already ran the work, and
 * the suite runs once on the starting commit so old failures are never blamed on the run.
 */

const TMP = realpathSync(tmpdir());
const CMD = 'python3 -m pytest';
const OLD_FAIL = 'FAILED tests/test_app.py::test_old - AssertionError\n1 failed, 9 passed in 0.5s';
const PASS_WITH_OLD = 'FAILED tests/test_app.py::test_old - AssertionError\n1 failed, 10 passed in 0.5s';

type Turn = (req: ProviderRequest) => ProviderResult | Promise<ProviderResult>;

/** An agentic provider with a sandbox, scripted turn by turn. */
class Scripted implements Provider {
  id = 'scripted';
  label = 'Scripted';
  kind = 'agentic' as const;
  billing = 'subscription-cli' as const;
  defaultModel = null;
  readonly requests: ProviderRequest[] = [];
  constructor(
    private turns: { fix: Turn[]; review: Turn[]; check?: Turn[] },
    private tasks = 1,
  ) {}
  async available() {
    return { ok: true, detail: '' };
  }
  codeAccess({ allowShell, sandbox }: { allowShell: boolean; sandbox: boolean }): CodeAccess {
    return allowShell ? 'unconfined' : sandbox ? 'sandbox' : 'none';
  }
  async run(req: ProviderRequest): Promise<ProviderResult> {
    this.requests.push(req);
    if (req.system.includes(PLANNER_MARKER)) {
      const work = Array.from({ length: this.tasks }, (_, i) => ({ title: `Fix part ${i + 1} and add a test`, description: 'src/app.py', assignee: 'fixer', reviewer: 'checker' }));
      const plan = {
        title: 'Fix the greeting',
        agents: [
          { id: 'fixer', name: 'Fixer', role: 'Fixes it.' },
          { id: 'checker', name: 'Checker', role: 'Checks it.' },
        ],
        tasks: [...work, { title: 'Final check', description: 'Check it all.', assignee: 'checker', reviewer: null, dependsOn: work.map((_, i) => i + 1), check: true }],
      };
      return { text: JSON.stringify(plan), usage: { costUsd: 0.01 } };
    }
    const queue = /## Your turn: REVIEW/.test(req.prompt) ? this.turns.review : /## Your turn: T\d+\n[\s\S]*This is a check task/.test(req.prompt) ? (this.turns.check ?? []) : this.turns.fix;
    const next = queue.shift();
    if (!next) throw new Error(`no scripted turn left for: ${req.prompt.split('\n')[0]}`);
    return next(req);
  }
}

const pytest = (output: string, failed: boolean): ToolStep => ({ tool: 'Bash', command: CMD, failed, output });
let edits = 0;
/** A maker turn: change the code, then (maybe) run the suite, then (maybe) change more. */
const fixTurn =
  (opts: { before?: ToolStep[]; after?: ToolStep[]; editAfter?: boolean } = {}): Turn =>
  (req) => {
    writeFileSync(join(req.cwd!, 'src', 'app.py'), `print("hello ${++edits}")\n`);
    if (opts.editAfter) writeFileSync(join(req.cwd!, 'src', 'app.py'), `print("hello again ${++edits}")\n`);
    const steps = [{ tool: 'Edit' }, ...(opts.before ?? []), ...(opts.editAfter ? [{ tool: 'Edit' }] : []), ...(opts.after ?? [])];
    return { text: '<report>{"status":"done","summary":"Fixed it."}</report>', steps, commandsRun: steps.filter((s) => s.tool === 'Bash').length };
  };
const review =
  (verdict: 'approve' | 'changes', opts: { steps?: ToolStep[]; method?: string; concerns?: string[] } = {}): Turn =>
  () => ({
    text: `<report>${JSON.stringify({ status: 'done', summary: 'Reviewed.', review: { verdict, notes: verdict === 'changes' ? 'Handle the empty name.' : '' }, verified: { method: opts.method ?? 'executed', how: 'the suite' }, ...(opts.concerns ? { concerns: opts.concerns } : {}) })}</report>`,
    steps: opts.steps ?? [],
    commandsRun: (opts.steps ?? []).filter((s) => s.tool === 'Bash').length,
  });

/** A final check that only reads the code. */
const readCheck: Turn = () => ({ text: '<report>{"status":"done","summary":"Read it.","review":{"verdict":"approve"},"verified":{"method":"read","how":"read the diff"}}</report>', steps: [], commandsRun: 0 });

/**
 * Orchez's own test runs: the first call is the starting commit, later ones a maker's handed-over
 * code. By default those later runs fail to start, so a test sees only what the agents ran.
 */
class FakeRunner implements SuiteRunner {
  readonly calls: SuiteRunRequest[] = [];
  /** Leave what test runs leave behind (a cache folder, a changed snapshot) in the folder. */
  litter = false;
  constructor(
    private result: Partial<SuiteRunResult> = {},
    private after: Partial<SuiteRunResult> = { ok: false, output: 'sandbox-exec: cannot start' },
  ) {}
  async run(req: SuiteRunRequest): Promise<SuiteRunResult> {
    this.calls.push(req);
    assert.ok(existsSync(join(req.cwd, 'src', 'app.py')), 'the folder has the code');
    if (this.litter) {
      mkdirSync(join(req.cwd, '.suite-cache'), { recursive: true });
      writeFileSync(join(req.cwd, '.suite-cache', 'v'), 'x');
      writeFileSync(join(req.cwd, 'src', 'app.py'), 'changed by the test run\n');
    }
    return { ok: false, output: OLD_FAIL, timedOut: false, ms: 5, ...(this.calls.length === 1 ? this.result : this.after) };
  }
}

async function setupLean(provider: Scripted, runner: SuiteRunner | null = new FakeRunner(), opts: { protectedPorts?: () => number[] } = {}) {
  const home = mkdtempSync(join(TMP, 'oz-lean-'));
  const store = new Store(join(home, 'state.db'));
  const engine = new Engine({ store, providers: new ProviderRegistry([new MockProvider({ latencyMs: 0 }), provider]), home, pollMs: 20, renderer: null, projectRoots: [TMP], suiteRunner: runner, ...opts });
  const dir = realpathSync(mkdtempSync(join(TMP, 'oz-lproj-')));
  mkdirSync(join(dir, 'src'));
  mkdirSync(join(dir, 'tests'));
  writeFileSync(join(dir, 'src', 'app.py'), 'print("hi")\n');
  writeFileSync(join(dir, 'tests', 'test_app.py'), 'def test_ok():\n    assert True\n');
  await git(dir, ['init', '-q', '-b', 'main']);
  await git(dir, ['config', 'user.name', 'Pat']);
  await git(dir, ['config', 'user.email', 'pat@example.com']);
  await git(dir, ['add', '-A']);
  await git(dir, ['commit', '-q', '-m', 'first']);
  return {
    store,
    engine,
    dir,
    async go() {
      const run = await engine.createRun({ task: 'The greeting should say hello', providerId: 'scripted', project: dir });
      assert.equal(run.status, 'draft', run.statusNote ?? '');
      await engine.waitForBaseline(run.id);
      await engine.start(run.id);
      await engine.waitForLoop(run.id);
      return store.getRun(run.id)!;
    },
    async cleanup() {
      await engine.shutdown();
      store.close();
      rmSync(home, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const prompts = (p: Scripted, re: RegExp) => p.requests.filter((r) => re.test(r.prompt));

test('a one-task job: the review reuses the maker’s run of the suite, and since nobody else ran the work, the final check still runs', async () => {
  const p = new Scripted({
    fix: [fixTurn({ before: [pytest(PASS_WITH_OLD, true)], after: [{ tool: 'Bash', command: 'git diff', failed: false, output: '' }] })],
    review: [review('approve', { steps: [] })],
    check: [() => ({ text: '<report>{"status":"done","summary":"Ran it.","review":{"verdict":"approve"},"verified":{"method":"executed","how":"pytest"}}</report>', steps: [pytest(PASS_WITH_OLD, true)], commandsRun: 1 })],
  });
  const runner = new FakeRunner();
  const t = await setupLean(p, runner);
  try {
    const run = await t.go();
    assert.equal(run.status, 'done', run.statusNote ?? '');
    // The baseline ran once, in a copy of the starting commit, in the sandbox's rules; the maker's
    // own run covered its code, so Orchez didn't run it again.
    assert.equal(runner.calls.length, 1);
    assert.equal(runner.calls[0].command, CMD);
    assert.ok(runner.calls[0].denyRead.length > 0);
    assert.equal(existsSync(runner.calls[0].cwd), false, 'the baseline folder is gone afterwards');
    // The maker knew which tests already failed.
    const fix = prompts(p, /## Your turn: T1/)[0];
    assert.match(fix.prompt, /Already failing before this run[\s\S]*tests\/test_app\.py::test_old/);
    assert.match(fix.system, /Orchez runs the whole suite \(`python3 -m pytest`\) on the code you hand over/);
    // The reviewer was told the run is on exactly the code it reviews, and not to run it all again.
    const rev = prompts(p, /## Your turn: REVIEW T1/)[0];
    assert.match(rev.prompt, /## Test results Orchez recorded[\s\S]*Fixer ran `python3 -m pytest` on commit [0-9a-f]{7}, the exact code you are reviewing/);
    assert.match(rev.prompt, /the 1 failure already failed before this run/);
    assert.match(rev.prompt, /don’t need to run the whole suite again/);
    // Only the maker ran the work, so the final check isn't skipped.
    assert.equal(prompts(p, /## Your turn: T2/).length, 1);
    assert.equal(run.turnsUsed, 3);
    const report = runReport(t.store, run.id);
    const t1 = report.verified.find((v) => v.taskId === 'T1')!;
    assert.equal(t1.method, 'executed');
    assert.equal(t1.reused?.by, 'fixer');
    const t2 = report.verified.find((v) => v.taskId === 'T2')!;
    assert.equal(t2.coveredBy, undefined);
    assert.equal(report.suite?.baseline?.outcome, 'failed');
    assert.deepEqual(report.suite?.alreadyFailing, ['tests/test_app.py::test_old']);
    assert.deepEqual(report.notes, []);
    assert.equal(run.notes, 0);
    assert.equal(run.tested, true);
  } finally {
    await t.cleanup();
  }
});

test('stale evidence: a run from before the last change is never reused, and the check runs', async () => {
  // Round 1: the maker runs the suite; the review asks for changes. Round 2: the maker changes the
  // code without running it again. The round-1 run is for other code now.
  const p = new Scripted({
    fix: [fixTurn({ before: [pytest('10 passed in 0.5s', false)] }), fixTurn()],
    review: [review('changes', { steps: [] }), review('approve', { steps: [], method: 'executed' })],
    check: [() => ({ text: '<report>{"status":"done","summary":"Ran it.","review":{"verdict":"approve"},"verified":{"method":"executed","how":"pytest"}}</report>', steps: [pytest('11 passed in 0.5s', false)], commandsRun: 1 })],
  });
  const t = await setupLean(p);
  try {
    const run = await t.go();
    assert.equal(run.status, 'done', run.statusNote ?? '');
    const reviews = prompts(p, /## Your turn: REVIEW T1/);
    assert.match(reviews[0].prompt, /Fixer ran `python3 -m pytest` on commit/);
    assert.doesNotMatch(reviews[1].prompt, /the exact code you are reviewing/);
    assert.match(reviews[1].prompt, /No run of the whole suite is recorded for exactly this code/);
    // Its claim to have run something, with no command, counts as reading only…
    const report = runReport(t.store, run.id);
    assert.equal((t.store.lastTaskEvent(run.id, 'T1', 'turn.end')?.data.verified as { method?: string } | undefined)?.method, 'read');
    // …so the final check isn't skipped; it ran, and it is what covers T1 now.
    assert.equal(prompts(p, /## Your turn: T2/).length, 1);
    assert.equal(report.verified.find((v) => v.taskId === 'T2')?.method, 'executed');
    assert.equal(report.verified.find((v) => v.taskId === 'T1')?.inFinalCheck, 'T2');
  } finally {
    await t.cleanup();
  }
});

test('a run followed by an edit in the same turn is not evidence for the handed-over code', async () => {
  const p = new Scripted({ fix: [fixTurn({ before: [pytest('10 passed in 0.5s', false)], editAfter: true })], review: [review('approve', { steps: [pytest('10 passed in 0.5s', false)] })] });
  const t = await setupLean(p);
  try {
    const run = await t.go();
    const rev = prompts(p, /## Your turn: REVIEW T1/)[0];
    assert.match(rev.prompt, /No run of the whole suite is recorded for exactly this code/);
    // The review ran it itself, so it counts, and the final check is skipped.
    assert.equal(run.turnsUsed, 2);
    assert.equal(runReport(t.store, run.id).verified.find((v) => v.taskId === 'T1')?.reused, undefined);
  } finally {
    await t.cleanup();
  }
});

test('a flaky suite: the same code passes for the maker and fails for the review, so the run ends with a note', async () => {
  const p = new Scripted({
    fix: [fixTurn({ before: [pytest('10 passed in 0.5s', false)] })],
    // The reviewer runs it anyway, on the same code, and a test fails that passed for the maker.
    review: [review('approve', { steps: [pytest('FAILED tests/test_app.py::test_timing - TimeoutError\n1 failed, 9 passed in 0.5s', true)] })],
    // Runs that disagree aren't evidence, so the final check isn't skipped.
    check: [readCheck],
  });
  const t = await setupLean(p, new FakeRunner({ ok: true, output: '9 passed in 0.5s' }));
  try {
    const run = await t.go();
    const report = runReport(t.store, run.id);
    assert.deepEqual(report.suite?.flaky, ['tests/test_app.py::test_timing']);
    assert.ok(report.notes.some((n) => n.kind === 'flaky' && /test_timing/.test(n.text)));
    assert.equal(run.notes, report.notes.length);
    assert.ok(run.notes! > 0);
    assert.match(run.statusNote!, /note/);
  } finally {
    await t.cleanup();
  }
});

test('a starting commit whose suite fails to run: said plainly, failures can’t be called old, and the run goes on', async () => {
  // With nothing to compare the failure with, the review's run doesn't cover the final check either.
  const p = new Scripted({ fix: [fixTurn({ before: [pytest(PASS_WITH_OLD, true)] })], review: [review('approve', { steps: [pytest(PASS_WITH_OLD, true)] })], check: [readCheck] });
  const t = await setupLean(p, new FakeRunner({ ok: false, output: "/bin/sh: python3: command not found" }));
  try {
    const run = await t.go();
    assert.equal(run.status, 'done', run.statusNote ?? '');
    const report = runReport(t.store, run.id);
    assert.equal(report.suite?.baseline?.outcome, 'error');
    assert.match(report.suite!.baseline!.why!, /command not found/);
    assert.deepEqual(report.suite?.alreadyFailing, []);
    const fix = prompts(p, /## Your turn: T1/)[0];
    assert.match(fix.prompt, /Orchez could not run `python3 -m pytest` on the starting commit/);
    // The maker's failing run can't be reused: nobody can tell whether that failure is old.
    const rev = prompts(p, /## Your turn: REVIEW T1/)[0];
    assert.doesNotMatch(rev.prompt, /the exact code you are reviewing/);
  } finally {
    await t.cleanup();
  }
});

test('no sandbox of Orchez’s own: no baseline, and the reason is recorded', async () => {
  const p = new Scripted({ fix: [fixTurn({ before: [pytest('10 passed in 0.5s', false)] })], review: [review('approve')] });
  const t = await setupLean(p, null);
  try {
    const run = await t.go();
    const report = runReport(t.store, run.id);
    assert.equal(report.suite?.baseline?.outcome, 'error');
    assert.match(report.suite!.baseline!.why!, /macOS/);
    // A clean pass needs no baseline: it is still reused.
    assert.equal(report.verified.find((v) => v.taskId === 'T1')?.reused?.by, 'fixer');
  } finally {
    await t.cleanup();
  }
});

test('a check that approves with a concern ends the run amber, "with notes", and says what', async () => {
  const p = new Scripted({ fix: [fixTurn({ before: [pytest(PASS_WITH_OLD, true)] })], review: [review('approve', { concerns: ['At width 1 a wide character becomes a space.'], steps: [pytest(PASS_WITH_OLD, true)] })], check: [readCheck] });
  const t = await setupLean(p);
  try {
    const run = await t.go();
    assert.equal(run.status, 'done');
    assert.equal(run.notes, 1);
    const report = runReport(t.store, run.id);
    assert.deepEqual(report.notes, [{ kind: 'concern', level: 'worth-a-look', taskId: 'T1', by: 'checker', text: 'At width 1 a wide character becomes a space.' }]);
    assert.match(run.statusNote!, /1 note to read/);
  } finally {
    await t.cleanup();
  }
});

test('new failures on the final code are a note too, while old ones are only counted', async () => {
  const p = new Scripted({
    fix: [fixTurn({ before: [pytest('FAILED tests/test_app.py::test_old - x\nFAILED tests/test_app.py::test_new - y\n2 failed, 9 passed in 0.5s', true)] })],
    review: [review('approve', { steps: [pytest('FAILED tests/test_app.py::test_old - x\nFAILED tests/test_app.py::test_new - y\n2 failed, 9 passed in 0.5s', true)] })],
  });
  const t = await setupLean(p);
  try {
    const run = await t.go();
    const report = runReport(t.store, run.id);
    assert.deepEqual(report.notes.map((n) => n.kind), ['new-failures']);
    assert.match(report.notes[0].text, /test_new/);
    assert.doesNotMatch(report.notes[0].text, /test_old/);
    assert.equal(report.suite?.final?.verdict.state, 'new-failures');
  } finally {
    await t.cleanup();
  }
});

test('a job with more than one task keeps its final check', async () => {
  const p = new Scripted(
    {
      fix: [fixTurn({ before: [pytest('10 passed in 0.5s', false)] }), fixTurn({ before: [pytest('10 passed in 0.5s', false)] })],
      review: [review('approve'), review('approve')],
      check: [() => ({ text: '<report>{"status":"done","summary":"ok","review":{"verdict":"approve"},"verified":{"method":"executed","how":"pytest"}}</report>', steps: [pytest('10 passed in 0.5s', false)], commandsRun: 1 })],
    },
    2,
  );
  const t = await setupLean(p);
  try {
    const run = await t.go();
    assert.equal(run.status, 'done', run.statusNote ?? '');
    assert.equal(prompts(p, /## Your turn: T3/).length, 1);
  } finally {
    await t.cleanup();
  }
});

test('the feed says what the suite showed, which check was skipped and why, and when a run ends with notes', async () => {
  const ev = (type: string, data: Record<string, unknown>, extra: Partial<{ agentId: string; taskId: string }> = {}) => describeEvent({ seq: 1, runId: 'r', type: type as never, agentId: extra.agentId ?? null, taskId: extra.taskId ?? null, data, createdAt: 0 }, [{ id: 'fixer', name: 'Fixer' }]);
  const counts = { passed: 9, failed: 1, errors: 0, skipped: 0 };
  assert.equal(ev('suite.baseline', { command: CMD, outcome: 'failed', counts, failing: ['t::old'] })?.text, 'Ran `python3 -m pytest` on the starting commit: 9 passed, 1 failed (already failing before this run)');
  assert.equal(ev('suite.baseline', { command: CMD, outcome: 'error', why: 'python3: command not found' })?.text, 'Could not run `python3 -m pytest` on the starting commit: python3: command not found');
  assert.equal(ev('suite.run', { command: CMD, outcome: 'passed', counts: { ...counts, failed: 0 }, commit: 'abcdef1234' }, { agentId: 'fixer', taskId: 'T1' })?.text, 'Ran `python3 -m pytest` on commit abcdef1: 9 passed');
  assert.equal(ev('task.updated', { status: 'done', coveredBy: 'T1', note: 'Skipped: x' }, { taskId: 'T2' })?.text, 'T2 skipped: T1’s review already ran the work on this exact code');
  const done = ev('run.status', { status: 'done', tested: true, notes: 2 });
  assert.deepEqual([done?.text, done?.tone], ['Every task is done, with 2 notes to read', 'warning']);
});

test('Orchez runs the suite on the handed-over code when the maker didn’t, once per change, and the review relies on it', async () => {
  const p = new Scripted({ fix: [fixTurn({ before: [{ tool: 'Bash', command: 'python3 -m pytest tests/test_app.py | tail -1', failed: false, output: '1 passed' }] })], review: [review('approve', { steps: [] })] });
  const runner = new FakeRunner({}, { ok: true, output: '11 passed in 0.5s' });
  const t = await setupLean(p, runner, { protectedPorts: () => [4317, 52011] });
  try {
    const run = await t.go();
    assert.equal(run.status, 'done', run.statusNote ?? '');
    assert.equal(runner.calls.length, 2);
    // Neither run may reach Orchez's own server or its page servers.
    assert.deepEqual(runner.calls.map((c) => c.denyPorts), [[4317, 52011], [4317, 52011]]);
    // In a fresh copy of the maker's commit (not its folder), in the sandbox's rules: never the
    // copy's .git pointer or the run's repository.
    const copy = join(run.workspace, 'suite', 'fixer');
    assert.equal(runner.calls[1].cwd, copy);
    assert.ok(runner.calls[1].denyWrite.includes(join(copy, '.git')));
    assert.ok(runner.calls[1].denyWrite.includes(join(run.workspace, 'main')));
    assert.equal(existsSync(copy), false, 'the copy is gone afterwards');
    const rec = t.store.eventsOfType(run.id, 'suite.run').map((e) => e.data);
    assert.deepEqual(rec.map((r) => [r.by, r.outcome, r.taskId]), [['orchez', 'passed', 'T1']]);
    const line = t.store.eventsOfType(run.id, 'suite.run').map((e) => describeEvent(e))[0];
    assert.match(line?.text ?? '', /^Orchez ran `python3 -m pytest` on the handed-over commit [0-9a-f]{7}: 11 passed/);
    const rev = prompts(p, /## Your turn: REVIEW T1/)[0];
    assert.match(rev.prompt, /Orchez ran `python3 -m pytest` on commit [0-9a-f]{7}, the exact code you are reviewing/);
    const report = runReport(t.store, run.id);
    assert.equal(report.verified.find((v) => v.taskId === 'T1')?.reused?.by, 'orchez');
    assert.equal(report.verified.find((v) => v.taskId === 'T2')?.coveredBy, 'T1');
    assert.equal(report.suite?.final?.verdict.state, 'passed');
  } finally {
    await t.cleanup();
  }
});

test('only old failures on the reviewed code never skip the final check: a runner that stops at the first failure would hide a new one', async () => {
  // Orchez's run on the handed-over code shows only the starting commit's failure. The review can
  // lean on it, but the final check still runs: tests after that failure may never have run.
  const check: Turn = () => ({ text: '<report>{"status":"done","summary":"Ran it.","review":{"verdict":"approve"},"verified":{"method":"executed","how":"pytest"}}</report>', steps: [pytest(PASS_WITH_OLD, true)], commandsRun: 1 });
  const p = new Scripted({ fix: [fixTurn()], review: [review('approve', { steps: [] })], check: [check] });
  const t = await setupLean(p, new FakeRunner({}, { ok: false, output: PASS_WITH_OLD }));
  try {
    const run = await t.go();
    assert.equal(run.status, 'done', run.statusNote ?? '');
    const report = runReport(t.store, run.id);
    assert.equal(report.verified.find((v) => v.taskId === 'T1')?.reused?.by, 'orchez');
    assert.equal(report.verified.find((v) => v.taskId === 'T2')?.coveredBy, undefined);
    assert.equal(prompts(p, /## Your turn: T2/).length, 1, 'the final check ran');
    // And the review was told the old failure may have stopped the run early.
    assert.match(prompts(p, /## Your turn: REVIEW T1/)[0].prompt, /stop at the first failure/);
  } finally {
    await t.cleanup();
  }
});

const goOutput = (name: string) => readFileSync(join(import.meta.dirname, 'fixtures', 'runners', `${name}.txt`), 'utf8');

test('a green run with fewer tests than the starting commit, a starting commit whose failures weren’t named, or a runner Orchez doesn’t read in full, never skips the final check', async () => {
  const check: Turn = () => ({ text: '<report>{"status":"done","summary":"Ran it.","review":{"verdict":"approve"},"verified":{"method":"executed","how":"pytest"}}</report>', steps: [pytest('11 passed in 0.5s', false)], commandsRun: 1 });
  for (const [first, after] of [
    // A test module now skipped: green, but only 2 of the 10 tests ran.
    [{}, { ok: true, output: '1 passed, 1 skipped in 0.1s' }],
    // The starting commit's failures weren't named (counts only), so nothing is known about them.
    [{ output: '1 failed, 9 passed in 0.5s' }, { ok: true, output: '11 passed in 0.5s' }],
    // go prints no pass count: a test now skipped (real go output) looks as green as before. Only
    // pytest, jest and vitest results ever stand for the whole suite.
    [{ ok: true, output: goOutput('go-green') }, { ok: true, output: goOutput('go-skipped') }],
    [{ ok: true, output: goOutput('go-green') }, { ok: true, output: goOutput('go-green') }],
  ] as const) {
    const p = new Scripted({ fix: [fixTurn()], review: [review('approve', { steps: [] })], check: [check] });
    const t = await setupLean(p, new FakeRunner(first, after));
    try {
      const run = await t.go();
      assert.equal(run.status, 'done', run.statusNote ?? '');
      assert.equal(prompts(p, /## Your turn: T2/).length, 1, `the final check ran (${after.output})`);
      assert.equal(runReport(t.store, run.id).verified.find((v) => v.taskId === 'T2')?.coveredBy, undefined);
    } finally {
      await t.cleanup();
    }
  }
});

test('Orchez’s run shows a new failure: the review is told which test, and nothing is reused', async () => {
  const p = new Scripted({ fix: [fixTurn()], review: [review('approve', { steps: [pytest('FAILED tests/test_app.py::test_old - x\nFAILED tests/test_app.py::test_new - y\n2 failed, 9 passed in 0.5s', true)] })] });
  const t = await setupLean(p, new FakeRunner({}, { ok: false, output: 'FAILED tests/test_app.py::test_old - x\nFAILED tests/test_app.py::test_new - y\n2 failed, 9 passed in 0.5s' }));
  try {
    const run = await t.go();
    const rev = prompts(p, /## Your turn: REVIEW T1/)[0];
    assert.match(rev.prompt, /Orchez ran `python3 -m pytest` on this exact code: 1 test failed that passed before this run: tests\/test_app\.py::test_new/);
    assert.equal(runReport(t.store, run.id).verified.find((v) => v.taskId === 'T1')?.reused, undefined);
  } finally {
    await t.cleanup();
  }
});

test('a review that edits the code can’t lean on a run of the code it started from', async () => {
  // Orchez ran the suite on the maker's commit; the reviewer then changes the code with its Edit
  // tool, runs nothing, and says it "executed" the work.
  const editingReview: Turn = (req) => {
    writeFileSync(join(req.cwd!, 'src', 'app.py'), 'print("tweaked by the review")\n');
    return { ...review('approve')(req), steps: [{ tool: 'Edit' }], commandsRun: 0 };
  };
  const check: Turn = () => ({ text: '<report>{"status":"done","summary":"Ran it.","review":{"verdict":"approve"},"verified":{"method":"executed","how":"pytest"}}</report>', steps: [pytest(PASS_WITH_OLD, true)], commandsRun: 1 });
  const p = new Scripted({ fix: [fixTurn()], review: [editingReview], check: [check] });
  const t = await setupLean(p, new FakeRunner({}, { ok: false, output: PASS_WITH_OLD }));
  try {
    const run = await t.go();
    assert.equal(run.status, 'done', run.statusNote ?? '');
    const report = runReport(t.store, run.id);
    // The review counts as reading only…
    const own = t.store.lastTaskEvent(run.id, 'T1', 'turn.end')?.data.verified as { method?: string; reused?: unknown; downgraded?: string } | undefined;
    assert.equal(own?.method, 'read', 'the review counts as reading only');
    assert.equal(own?.reused, undefined);
    assert.match(own?.downgraded ?? '', /ran no command/);
    // And so the final check wasn't skipped; T1 counts by that check, not by its review.
    assert.equal(prompts(p, /## Your turn: T2/).length, 1);
    const t1 = report.verified.find((v) => v.taskId === 'T1')!;
    assert.equal(t1.inFinalCheck, 'T2');
    assert.equal(t1.reused, undefined);
  } finally {
    await t.cleanup();
  }
});

test('a review that ran only `ls` and says it executed the work doesn’t make the final check redundant', async () => {
  // No recorded run of the suite on the reviewed code: the maker ran none, and Orchez's own run
  // couldn't start. The review's one command looked at files.
  const check: Turn = () => ({ text: '<report>{"status":"done","summary":"Ran it.","review":{"verdict":"approve"},"verified":{"method":"executed","how":"pytest"}}</report>', steps: [pytest(PASS_WITH_OLD, true)], commandsRun: 1 });
  const p = new Scripted({ fix: [fixTurn()], review: [review('approve', { steps: [{ tool: 'Bash', command: 'ls', failed: false, output: 'src tests' }] })], check: [check] });
  const t = await setupLean(p);
  try {
    const run = await t.go();
    assert.equal(run.status, 'done', run.statusNote ?? '');
    assert.equal(prompts(p, /## Your turn: T2/).length, 1, 'the final check ran');
    assert.equal(runReport(t.store, run.id).verified.find((v) => v.taskId === 'T2')?.coveredBy, undefined);
  } finally {
    await t.cleanup();
  }
});

test('files git ignores in the maker’s folder: its own run isn’t evidence for the commit, and Orchez’s run never sees them', async () => {
  // The maker builds into an ignored folder and runs the tests, which could be reading that build.
  const building: Turn = (req) => {
    const r = fixTurn({ before: [pytest(PASS_WITH_OLD, true)] })(req);
    writeFileSync(join(req.cwd!, '.gitignore'), 'build/\n');
    mkdirSync(join(req.cwd!, 'build'), { recursive: true });
    writeFileSync(join(req.cwd!, 'build', 'gen.py'), 'stale = True\n');
    // Caches the tests leave are fine: Orchez knows them.
    mkdirSync(join(req.cwd!, 'src', '__pycache__'), { recursive: true });
    writeFileSync(join(req.cwd!, 'src', '__pycache__', 'app.cpython-312.pyc'), 'x');
    return r;
  };
  const seen: boolean[] = [];
  const runner = new FakeRunner({}, { ok: false, output: PASS_WITH_OLD });
  const run0 = runner.run.bind(runner);
  runner.run = async (req) => {
    seen.push(existsSync(join(req.cwd, 'build', 'gen.py')));
    return run0(req);
  };
  const p = new Scripted({ fix: [building], review: [review('approve', { steps: [] })], check: [readCheck] });
  const t = await setupLean(p, runner);
  try {
    const run = await t.go();
    assert.equal(run.status, 'done', run.statusNote ?? '');
    const recs = t.store.eventsOfType(run.id, 'suite.run').map((e) => e.data);
    assert.deepEqual(recs.map((r) => r.by), ['orchez'], 'only Orchez’s run counts');
    assert.deepEqual(seen, [false, false], 'neither of Orchez’s runs had the build folder');
    const said = t.store.eventsOfType(run.id, 'turn.activity').map((e) => String(e.data.summary));
    assert.ok(said.some((x) => /Fixer’s run of `python3 -m pytest` isn’t counted for the commit: its folder has files git ignores \(build\/\)/.test(x)), said.join('\n'));
  } finally {
    await t.cleanup();
  }
});

test('a maker that changes what the test command runs: no run on that code is evidence, and the final check runs', async () => {
  // It narrows the suite in pyproject.toml, then runs it: "the whole suite" isn't what it was.
  const narrowing: Turn = (req) => {
    writeFileSync(join(req.cwd!, 'pyproject.toml'), '[tool.pytest.ini_options]\naddopts = "-k smoke"\n');
    return fixTurn({ before: [pytest('3 passed in 0.1s', false)] })(req);
  };
  const p = new Scripted({ fix: [narrowing], review: [review('approve', { steps: [] })], check: [readCheck] });
  const t = await setupLean(p, new FakeRunner({}, { ok: true, output: '3 passed in 0.1s' }));
  try {
    const run = await t.go();
    assert.equal(run.status, 'done', run.statusNote ?? '');
    const recs = t.store.eventsOfType(run.id, 'suite.run').map((e) => e.data);
    assert.ok(recs.length > 0 && recs.every((r) => JSON.stringify(r.settingsChanged) === '["pyproject.toml"]'), JSON.stringify(recs));
    const rev = prompts(p, /## Your turn: REVIEW T1/)[0];
    assert.doesNotMatch(rev.prompt, /don’t need to run the whole suite again/);
    assert.match(rev.prompt, /changes what `python3 -m pytest` runs \(pyproject\.toml\)/);
    const report = runReport(t.store, run.id);
    assert.equal(report.verified.find((v) => v.taskId === 'T1')?.reused, undefined);
    assert.equal(prompts(p, /## Your turn: T2/).length, 1, 'the final check ran');
  } finally {
    await t.cleanup();
  }
});

test('build output git ignores (.next/) in the maker’s folder: its run isn’t evidence for the commit', async () => {
  const building: Turn = (req) => {
    const r = fixTurn({ before: [pytest('11 passed in 0.5s', false)] })(req);
    mkdirSync(join(req.cwd!, '.next'), { recursive: true });
    writeFileSync(join(req.cwd!, '.next', 'build-manifest.json'), '{}');
    return r;
  };
  const p = new Scripted({ fix: [building], review: [review('approve', { steps: [] })], check: [readCheck] });
  const t = await setupLean(p);
  try {
    const run = await t.go();
    assert.equal(run.status, 'done', run.statusNote ?? '');
    assert.ok(!t.store.eventsOfType(run.id, 'suite.run').some((e) => e.data.by === 'fixer'), 'the maker’s run isn’t counted');
    const said = t.store.eventsOfType(run.id, 'turn.activity').map((e) => String(e.data.summary));
    assert.ok(said.some((x) => /isn’t counted for the commit: its folder has files git ignores \(\.next\/\)/.test(x)), said.join('\n'));
  } finally {
    await t.cleanup();
  }
});

test('Orchez’s test processes are recorded while they run, so a restarted Orchez or a deleted run stops them', async () => {
  const seen: { agentId: string; pid: number }[][] = [];
  let store: Store | null = null;
  const runner = new FakeRunner({}, { ok: false, output: PASS_WITH_OLD });
  const run0 = runner.run.bind(runner);
  runner.run = async (req) => {
    // Node itself rather than sleep(1), so the test process is a real one on Windows too.
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { detached: true, stdio: 'ignore' });
    try {
      req.onSpawn?.(child.pid!);
      const runId = store!.listRuns()[0].id;
      seen.push(store!.processes(runId).map((p) => ({ agentId: p.agentId, pid: p.pid })));
      return await run0(req);
    } finally {
      child.kill('SIGKILL');
    }
  };
  const p = new Scripted({ fix: [fixTurn()], review: [review('approve', { steps: [] })], check: [readCheck] });
  const t = await setupLean(p, runner);
  store = t.store;
  try {
    const run = await t.go();
    assert.equal(run.status, 'done', run.statusNote ?? '');
    assert.equal(seen.length, 2);
    assert.deepEqual(seen.map((s) => s.map((x) => x.agentId)), [['orchez:baseline'], ['orchez:suite:fixer']]);
    assert.deepEqual(t.store.processes(run.id), [], 'and forgotten once they end');

    // One left by an Orchez that died: stopped when the run is picked up again, and the feed says whose it was.
    const orphan = await orphanProcess();
    try {
      t.store.setProcess({ runId: run.id, agentId: 'orchez:baseline', pid: orphan.pid, host: hostname(), owner: 'gone:1', startedAt: processStartedAt(orphan.pid)! });
      t.store.updateRun(run.id, { status: 'running' });
      t.engine.recover();
      await t.engine.waitForLoop(run.id);
      assert.ok(await orphan.ended(), 'the orphan was stopped');
    } finally {
      await orphan.stop();
    }
    const warned = t.store.eventsOfType(run.id, 'run.warning').map((e) => String(e.data.message));
    assert.ok(warned.some((m) => /Stopped Orchez’s test run left over from before/.test(m)), warned.join('\n'));
  } finally {
    await t.cleanup();
  }
});

test('an engine started without a daemon (the CLI) still closes the daemon’s port and the ports a running daemon announced', async () => {
  const home = mkdtempSync(join(TMP, 'oz-ports-'));
  const store = new Store(join(home, 'state.db'));
  const saved = process.env.ORCHEZ_PORT;
  try {
    const engine = () => new Engine({ store, providers: new ProviderRegistry([new MockProvider({ latencyMs: 0 })]), home, renderer: null, suiteRunner: null });
    delete process.env.ORCHEZ_PORT;
    assert.ok(engine().closedPorts().includes(4317));
    process.env.ORCHEZ_PORT = '5123';
    assert.ok(engine().closedPorts().includes(5123));
    // A daemon on this home, alive (this process stands in for it), announced its ports.
    writeServedPorts(home, [6001, 6002]);
    assert.ok([6001, 6002].every((p) => engine().closedPorts().includes(p)));
    // A second daemon on the same home (the desktop app took the next port), alive too: both count,
    // and the first one stopping doesn't take back the second's.
    mkdirSync(join(home, 'ports'), { recursive: true });
    writeFileSync(join(home, 'ports', `${process.ppid}.json`), JSON.stringify({ pid: process.ppid, ports: [6004] }));
    assert.ok([6001, 6002, 6004].every((p) => engine().closedPorts().includes(p)));
    clearServedPorts(home);
    assert.ok(!engine().closedPorts().includes(6001));
    assert.ok(engine().closedPorts().includes(6004));
    // One that has died: its ports are free again for the tests' own servers.
    writeFileSync(join(home, 'ports', '9999999.json'), JSON.stringify({ pid: 999_999_9, ports: [6003] }));
    assert.ok(!engine().closedPorts().includes(6003));
    // A broken file changes nothing.
    writeFileSync(join(home, 'ports', '1.json'), 'nonsense');
    assert.ok(engine().closedPorts().includes(5123));
    assert.ok(engine().closedPorts().includes(6004));
    // The next daemon to announce its ports deletes the dead one's file (its pid may be reused).
    writeServedPorts(home, [6005]);
    assert.ok(!existsSync(join(home, 'ports', '9999999.json')), 'a dead daemon’s file is deleted');
    assert.ok(existsSync(join(home, 'ports', `${process.ppid}.json`)), 'a live one’s stays');
  } finally {
    if (saved === undefined) delete process.env.ORCHEZ_PORT;
    else process.env.ORCHEZ_PORT = saved;
    store.close();
    rmSync(home, { recursive: true, force: true });
  }
});

/**
 * A process standing in for a test run that an Orchez which crashed left behind: not our child
 * (its starter has exited), and started by Node, not sh, so on Windows its pid is a Windows one
 * and not Git Bash's own. It keeps a connection to this test open, and the test tells it has
 * ended by that connection closing, never by its pid: Windows gives a freed pid to a new process
 * within moments (the run's own git calls, say), so "is that pid alive?" can be answered by some
 * other process, and killing by pid could hit it.
 */
async function orphanProcess() {
  const server = createServer();
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', res));
  const connected = new Promise<Socket>((res) => server.once('connection', res));
  const { port } = server.address() as AddressInfo;
  // It exits when asked (any data), when the test's end of the connection goes, or after a minute.
  const code = `const s = require('node:net').connect(${port}, '127.0.0.1'); const bye = () => process.exit(); s.on('data', bye); s.on('error', bye); s.on('close', bye); setTimeout(bye, 60000);`;
  const pid = Number(
    spawnSync(process.execPath, ['-e', `const c = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(code)}], { detached: true, stdio: 'ignore' }); c.unref(); console.log(c.pid);`], { encoding: 'utf8' }).stdout.trim(),
  );
  // A pid of 0 or NaN would make a kill signal this test's own process group.
  assert.ok(Number.isInteger(pid) && pid > 0, `no pid from the orphan's starter: ${pid}`);
  let timer: NodeJS.Timeout | undefined;
  const socket = await Promise.race([connected, new Promise<null>((res) => (timer = setTimeout(res, 20_000, null)))]);
  clearTimeout(timer);
  if (!socket) {
    server.close();
    assert.fail(`the orphan (pid ${pid}) never connected`);
  }
  socket.on('error', () => undefined); // a killed process resets the connection
  const closed = new Promise<true>((res) => socket.once('close', () => res(true)));
  /** Waits up to `ms` for the process to end; true if it did. */
  const ended = async (ms = 10_000) => {
    let t: NodeJS.Timeout | undefined;
    const done = await Promise.race([closed, new Promise<false>((res) => (t = setTimeout(res, ms, false)))]);
    clearTimeout(t);
    return done;
  };
  return {
    pid,
    ended,
    /** Asks it to exit, if it hasn't. */
    stop: async () => {
      if (!socket.destroyed) socket.end('exit');
      await ended(5_000);
      socket.destroy();
      server.close();
    },
  };
}
/** The lease owner of an Orchez on this computer that has exited. */
const DEAD_OWNER = `${hostname()}:9999999:dead`;

test('a baseline left running by an Orchez that crashed while planning is stopped by the next Orchez, even if the run never runs', async () => {
  const p = new Scripted({ fix: [], review: [] });
  const t = await setupLean(p);
  const orphan = await orphanProcess();
  try {
    const run = await t.engine.createRun({ task: 'The greeting should say hello', providerId: 'scripted', project: t.dir });
    await t.engine.waitForBaseline(run.id);
    assert.equal(run.status, 'draft');
    t.store.setProcess({ runId: run.id, agentId: 'orchez:baseline', pid: orphan.pid, host: hostname(), owner: DEAD_OWNER, startedAt: processStartedAt(orphan.pid)! });
    t.engine.recover();
    assert.ok(await orphan.ended(), 'the orphan was stopped');
    assert.deepEqual(t.store.processes(run.id), []);
    assert.equal(t.store.getRun(run.id)?.status, 'draft', 'and the draft is left as it was');
  } finally {
    await orphan.stop();
    await t.cleanup();
  }
});

test('planning again stops a baseline that a crashed Orchez left, instead of losing track of it', async () => {
  // The planner fails the first time; the next plan works.
  class FailsOnce extends Scripted {
    failed = false;
    override async run(req: ProviderRequest): Promise<ProviderResult> {
      if (req.system.includes(PLANNER_MARKER) && !this.failed) {
        this.failed = true;
        throw new Error('the planner is down');
      }
      return super.run(req);
    }
  }
  const t = await setupLean(new FailsOnce({ fix: [], review: [] }));
  const orphan = await orphanProcess();
  try {
    await t.engine.createRun({ task: 'The greeting should say hello', providerId: 'scripted', project: t.dir }).catch(() => undefined);
    const run = t.store.listRuns()[0];
    await t.engine.waitForBaseline(run.id);
    assert.equal(t.store.getRun(run.id)?.status, 'failed');
    // As after a crash during that baseline: nothing recorded, the test process still running.
    t.store.db.prepare("DELETE FROM events WHERE run_id = ? AND type = 'suite.baseline'").run(run.id);
    t.store.setProcess({ runId: run.id, agentId: 'orchez:baseline', pid: orphan.pid, host: hostname(), owner: DEAD_OWNER, startedAt: processStartedAt(orphan.pid)! });
    await t.engine.replan(run.id);
    await t.engine.waitForBaseline(run.id);
    assert.ok(await orphan.ended(), 'the orphan was stopped before a new baseline started');
    assert.deepEqual(t.store.processes(run.id), []);
  } finally {
    await orphan.stop();
    await t.cleanup();
  }
});

test('planning again leaves alone a baseline whose Orchez is still alive, and never shares its folder', async () => {
  class FailsOnce extends Scripted {
    failed = false;
    override async run(req: ProviderRequest): Promise<ProviderResult> {
      if (req.system.includes(PLANNER_MARKER) && !this.failed) {
        this.failed = true;
        throw new Error('the planner is down');
      }
      return super.run(req);
    }
  }
  const runner = new FakeRunner();
  const t = await setupLean(new FailsOnce({ fix: [], review: [] }), runner);
  const other = await orphanProcess();
  try {
    await t.engine.createRun({ task: 'The greeting should say hello', providerId: 'scripted', project: t.dir }).catch(() => undefined);
    const run = t.store.listRuns()[0];
    await t.engine.waitForBaseline(run.id);
    t.store.db.prepare("DELETE FROM events WHERE run_id = ? AND type = 'suite.baseline'").run(run.id);
    // Another Orchez, alive (it lost the lease after a sleep, say), still runs its baseline.
    t.store.setProcess({ runId: run.id, agentId: 'orchez:baseline', pid: other.pid, host: hostname(), owner: `${hostname()}:${process.pid}:another`, startedAt: processStartedAt(other.pid)! });
    await t.engine.replan(run.id);
    await t.engine.waitForBaseline(run.id);
    assert.equal(await other.ended(500), false, 'a live Orchez’s test run is not ours to stop');
    assert.equal(runner.calls.length, 2);
    assert.notEqual(runner.calls[1].cwd, runner.calls[0].cwd, 'each baseline has a folder of its own');
    assert.notEqual(runner.calls[1].tmp, runner.calls[0].tmp);
  } finally {
    await other.stop();
    await t.cleanup();
  }
});

test('the folders of a baseline whose Orchez died are removed by the next sweep, checkout registration and all', async () => {
  const t = await setupLean(new Scripted({ fix: [], review: [] }), new FakeRunner());
  try {
    const run = await t.engine.createRun({ task: 'The greeting should say hello', providerId: 'scripted', project: t.dir });
    await t.engine.waitForBaseline(run.id);
    const exited = spawnSync(process.execPath, ['-e', 'console.log(process.pid)'], { encoding: 'utf8' });
    const dead = Number(exited.stdout.trim());
    const repo = join(run.workspace, 'main');
    const crashed = join(run.workspace, `baseline-${dead}-0badf00d`);
    await git(repo, ['worktree', 'add', '-q', '--detach', crashed, 'HEAD']);
    mkdirSync(join(run.workspace, `baseline-tmp-${dead}-0badf00d`));
    // A live Orchez's (this process stands in for it) is left alone.
    const live = join(run.workspace, `baseline-${process.pid}-1ive1ive`);
    mkdirSync(live);
    t.engine.recover();
    await until(() => !existsSync(crashed));
    await until(() => !existsSync(join(run.workspace, `baseline-tmp-${dead}-0badf00d`)));
    assert.ok(!existsSync(crashed), 'the checkout is gone');
    assert.ok(!existsSync(join(run.workspace, `baseline-tmp-${dead}-0badf00d`)), 'and its temp folder');
    const list = await git(repo, ['worktree', 'list', '--porcelain']);
    assert.doesNotMatch(list.stdout, /0badf00d/, 'and its registration');
    assert.ok(existsSync(live), 'a live Orchez’s baseline folder stays');
  } finally {
    await t.cleanup();
  }
});

test('a slow suite isn’t run after every turn: the starting commit took over two minutes', async () => {
  const p = new Scripted({ fix: [fixTurn()], review: [review('approve', { steps: [pytest(PASS_WITH_OLD, true)] })] });
  const runner = new FakeRunner({ ms: 150_000 }, { ok: false, output: PASS_WITH_OLD });
  const t = await setupLean(p, runner);
  try {
    await t.go();
    assert.equal(runner.calls.length, 1);
    assert.match(prompts(p, /## Your turn: T1/)[0].system, /run the whole suite once with exactly `python3 -m pytest`/);
  } finally {
    await t.cleanup();
  }
});

test('what Orchez’s run of the suite leaves in a maker’s folder is cleaned up, never handed over', async () => {
  const p = new Scripted({ fix: [fixTurn(), fixTurn()], review: [review('changes', { steps: [] }), review('approve', { steps: [] })] });
  const runner = new FakeRunner({}, { ok: false, output: PASS_WITH_OLD });
  runner.litter = true;
  const t = await setupLean(p, runner);
  try {
    const run = await t.go();
    const wt = join(run.workspace, 'worktrees', 'fixer');
    assert.ok(!existsSync(join(wt, '.suite-cache')));
    const status = await git(wt, ['status', '--porcelain']);
    assert.equal(status.stdout.trim(), '');
    const files = await git(join(run.workspace, 'main'), ['log', '--name-only', '--format=', 'HEAD']);
    assert.doesNotMatch(files.stdout, /\.suite-cache/);
    const app = await git(join(run.workspace, 'main'), ['show', 'HEAD:src/app.py']);
    assert.doesNotMatch(app.stdout, /changed by the test run/);
  } finally {
    await t.cleanup();
  }
});

/** A runner whose first run (the baseline) only ends when it is stopped. */
class StuckRunner implements SuiteRunner {
  readonly calls: SuiteRunRequest[] = [];
  async run(req: SuiteRunRequest): Promise<SuiteRunResult> {
    this.calls.push(req);
    if (this.calls.length > 1) return { ok: false, output: OLD_FAIL, timedOut: false, ms: 5 };
    await new Promise<void>((res) => req.signal?.addEventListener('abort', () => res()));
    return { ok: false, output: '', timedOut: false, ms: 5 };
  }
}

test('a baseline cut short by a stop says so, and runs again when the run goes on', async () => {
  const p = new Scripted({ fix: [fixTurn({ before: [pytest(PASS_WITH_OLD, true)] })], review: [review('approve', { steps: [pytest(PASS_WITH_OLD, true)] })] });
  const runner = new StuckRunner();
  const t = await setupLean(p, runner);
  try {
    const run = await t.engine.createRun({ task: 'The greeting should say hello', providerId: 'scripted', project: t.dir });
    t.engine.stop(run.id);
    await t.engine.waitForBaseline(run.id);
    const first = runReport(t.store, run.id).suite?.baseline;
    assert.equal(first?.outcome, 'error');
    assert.equal(first?.why, 'the run was stopped before it finished');
    await t.engine.start(run.id);
    await t.engine.waitForLoop(run.id);
    assert.equal(runner.calls.length, 2);
    assert.deepEqual(runReport(t.store, run.id).suite?.alreadyFailing, ['tests/test_app.py::test_old']);
  } finally {
    await t.cleanup();
  }
});

test('an Orchez that loses the run to another stops its baseline, and doesn’t start it again', async () => {
  const runner = new StuckRunner();
  let taken!: () => void;
  const takenOver = new Promise<void>((r) => (taken = r));
  // The first turn ends once another Orchez has taken the run (after a laptop sleep, say).
  const held: Turn = async (req) => {
    await takenOver;
    return fixTurn()(req);
  };
  const t = await setupLean(new Scripted({ fix: [held], review: [] }), runner);
  try {
    const run = await t.engine.createRun({ task: 'The greeting should say hello', providerId: 'scripted', project: t.dir });
    const loop = t.engine.start(run.id);
    await until(() => runner.calls.length === 1 && t.store.getRun(run.id)?.status === 'running');
    assert.ok(t.store.acquireLease(run.id, 'other-host:1:x', -60_000));
    taken();
    await loop.catch(() => undefined);
    await t.engine.waitForLoop(run.id);
    await until(() => !!runner.calls[0].signal?.aborted, 3000);
    assert.equal(runner.calls[0].signal?.aborted, true, 'the baseline was stopped');
    await t.engine.waitForBaseline(run.id);
    assert.equal(runner.calls.length, 1, 'and not started again');
    // The new owner's record is the one that counts: this Orchez adds none.
    assert.equal(t.store.eventsAfter(run.id, 0, 9999).filter((e) => e.type === 'suite.baseline').length, 0);
  } finally {
    await t.cleanup();
  }
});

/** A baseline that runs until it is stopped, and then takes a while to clean up. Later runs are stuck too. */
class SlowStopRunner implements SuiteRunner {
  readonly calls: SuiteRunRequest[] = [];
  private secondStarted!: () => void;
  /** Resolves when a second baseline starts. */
  readonly second = new Promise<void>((res) => (this.secondStarted = res));
  async run(req: SuiteRunRequest): Promise<SuiteRunResult> {
    this.calls.push(req);
    if (this.calls.length === 2) this.secondStarted();
    await new Promise<void>((res) => (req.signal?.aborted ? res() : req.signal?.addEventListener('abort', () => res())));
    await new Promise((r) => setTimeout(r, 300));
    return { ok: false, output: '', timedOut: false, ms: 5 };
  }
}
const until = async (cond: () => boolean, ms = 5000) => {
  for (const end = Date.now() + ms; !cond() && Date.now() < end; ) await new Promise((r) => setTimeout(r, 20));
};

test('Stop then a quick Resume: the baseline that was still stopping runs again', async () => {
  const runner = new SlowStopRunner();
  // The resumed run stays in its first turn until the baseline has started again (or long enough
  // to say it never did). A run that ends first stops the rerun on purpose: that is another test.
  const held: Turn = async (req) => {
    await Promise.race([runner.second, new Promise((r) => setTimeout(r, 20_000))]);
    return fixTurn({ before: [pytest(PASS_WITH_OLD, true)] })(req);
  };
  const p = new Scripted({ fix: [held], review: [review('approve', { steps: [pytest(PASS_WITH_OLD, true)] })], check: [readCheck] });
  const t = await setupLean(p, runner);
  try {
    const run = await t.engine.createRun({ task: 'The greeting should say hello', providerId: 'scripted', project: t.dir });
    await until(() => runner.calls.length === 1);
    t.engine.stop(run.id);
    // Resumed while the stopped baseline is still cleaning up.
    await t.engine.start(run.id);
    await until(() => runner.calls.length === 2, 25_000);
    assert.equal(runner.calls.length, 2, 'the baseline ran again');
    await t.engine.waitForLoop(run.id);
  } finally {
    await t.cleanup();
  }
});

test('Stop then Resume just as the run ends: no baseline is left running after it is done', async () => {
  const runner = new SlowStopRunner();
  const t = await setupLean(new Scripted({ fix: [], review: [] }), runner);
  try {
    const run = await t.engine.createRun({ task: 'The greeting should say hello', providerId: 'scripted', project: t.dir });
    await until(() => runner.calls.length === 1);
    // Every task is done already: resuming only finishes the run.
    for (const task of t.store.getTasks(run.id)) t.store.updateTask(run.id, task.id, { status: 'done' });
    t.engine.stop(run.id);
    await t.engine.start(run.id);
    await t.engine.waitForLoop(run.id);
    assert.equal(t.store.getRun(run.id)?.status, 'done');
    await until(() => runner.calls.length > 1, 1500);
    assert.ok(runner.calls.every((c) => c.signal?.aborted), 'every baseline was stopped');
  } finally {
    await t.cleanup();
  }
});

test('a run that finishes before its baseline doesn’t wait for it, and says it never finished', async () => {
  // (No starting commit's result to compare with, so the final check runs too.)
  const p = new Scripted({ fix: [fixTurn({ before: [pytest('10 passed in 0.5s', false)] })], review: [review('approve', { steps: [pytest('10 passed in 0.5s', false)] })], check: [readCheck] });
  const t = await setupLean(p, new StuckRunner());
  try {
    const run = await t.engine.createRun({ task: 'The greeting should say hello', providerId: 'scripted', project: t.dir });
    await t.engine.start(run.id);
    await t.engine.waitForLoop(run.id);
    assert.equal(t.store.getRun(run.id)?.status, 'done');
    assert.equal(runReport(t.store, run.id).suite?.baseline?.why, 'the run finished before it did');
  } finally {
    await t.cleanup();
  }
});

test('tests failing on the final code with nothing to compare against are a note, never quietly green', async () => {
  const FAIL = 'FAILED tests/test_app.py::test_x - boom\n1 failed, 10 passed in 0.5s';
  const p = new Scripted({ fix: [fixTurn({ before: [pytest(FAIL, true)] })], review: [review('approve', { steps: [pytest(FAIL, true)] })], check: [readCheck] });
  const t = await setupLean(p, null);
  try {
    const run = await t.go();
    const report = runReport(t.store, run.id);
    assert.ok(report.notes.some((n) => /Tests fail on the final code \(tests\/test_app\.py::test_x\), and Orchez can’t tell whether they failed before this run/.test(n.text)), JSON.stringify(report.notes));
    assert.ok((run.notes ?? 0) > 0);
  } finally {
    await t.cleanup();
  }
});

test('nobody ran the suite on the final code: that is a note too', async () => {
  // A slow suite, so Orchez doesn't run it after the maker; the maker and the review ran other things.
  const p = new Scripted({
    fix: [fixTurn()],
    review: [review('approve', { steps: [{ tool: 'Bash', command: 'python3 src/app.py', failed: false, output: 'hello' }] })],
    check: [readCheck],
  });
  const t = await setupLean(p, new FakeRunner({ ms: 150_000 }));
  try {
    const run = await t.go();
    assert.equal(run.status, 'done', run.statusNote ?? '');
    assert.equal(run.tested, true);
    const report = runReport(t.store, run.id);
    assert.equal(report.suite?.final, null);
    assert.ok(report.notes.some((n) => n.kind === 'untested' && /Nobody ran `python3 -m pytest` on the final code/.test(n.text)), JSON.stringify(report.notes));
    assert.equal(run.notes, report.notes.length);
  } finally {
    await t.cleanup();
  }
});
