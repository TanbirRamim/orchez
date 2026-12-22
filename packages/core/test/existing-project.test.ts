import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PLANNER_MARKER, ProjectError, Workspace, claudeSandboxSettings, describeEvent, git, runUsage, sandboxPolicy, type CodeAccess, type Provider, type ProviderRequest } from '../src/index.ts';
import { setup } from './helpers.ts';

const TMP = realpathSync.native(tmpdir());

/**
 * An agentic provider with a sandbox, like Claude Code: it edits files in its folder and says
 * what it used. It records every request, so tests can see what each turn was given.
 */
class Agentic implements Provider {
  id = 'agentic';
  label = 'Agentic';
  kind = 'agentic' as const;
  billing = 'subscription-cli' as const;
  defaultModel = null;
  readonly requests: ProviderRequest[] = [];
  async available() {
    return { ok: true, detail: '' };
  }
  codeAccess({ allowShell, sandbox }: { allowShell: boolean; sandbox: boolean }): CodeAccess {
    return allowShell ? 'unconfined' : sandbox ? 'sandbox' : 'none';
  }
  async run(req: ProviderRequest) {
    this.requests.push(req);
    if (req.system.includes(PLANNER_MARKER)) {
      const plan = {
        title: 'Fix the greeting',
        agents: [
          { id: 'fixer', name: 'Fixer', role: 'Fixes it.' },
          { id: 'checker', name: 'Checker', role: 'Checks it.' },
        ],
        tasks: [
          { title: 'Fix the greeting and add a test', description: 'src/app.py', assignee: 'fixer', reviewer: 'checker' },
          { title: 'Final check', description: 'Run the tests.', assignee: 'checker', reviewer: null, dependsOn: [1], check: true },
        ],
      };
      return { text: JSON.stringify(plan), usage: { inputTokens: 1000, outputTokens: 200, costUsd: 0.05 } };
    }
    if (/## Your turn: REVIEW/.test(req.prompt)) {
      return {
        text: '<report>{"status":"done","summary":"Ran the tests.","review":{"verdict":"approve","notes":""},"verified":{"method":"executed","how":"pytest passed"}}</report>',
        usage: { costUsd: 0.1 },
        // The whole suite, on exactly the code under review: that is what makes the final check redundant.
        steps: [{ tool: 'Bash', command: 'python3 -m pytest', failed: false, output: '2 passed in 0.01s' }],
        commandsRun: 1,
      };
    }
    if (/## Your turn: T2/.test(req.prompt)) {
      return { text: '<report>{"status":"done","summary":"All good.","verified":{"method":"executed","how":"pytest passed"}}</report>', usage: { costUsd: 0.1 }, commandsRun: 1 };
    }
    writeFileSync(join(req.cwd!, 'src', 'app.py'), 'print("hello")\n');
    writeFileSync(join(req.cwd!, 'tests', 'test_greeting.py'), 'def test_greeting():\n    assert True\n');
    return { text: '<report>{"status":"done","summary":"Fixed it and added a test; the tests pass."}</report>', usage: { costUsd: 0.2 }, commandsRun: 2 };
  }
}

async function project() {
  const dir = realpathSync.native(mkdtempSync(join(TMP, 'oz-eproj-')));
  mkdirSync(join(dir, 'src'));
  mkdirSync(join(dir, 'tests'));
  writeFileSync(join(dir, 'README.md'), '# Greeter\n\nSays hi. PROJECT-README-MARKER\n');
  writeFileSync(join(dir, 'src', 'app.py'), 'print("hi")\n');
  writeFileSync(join(dir, 'tests', 'test_app.py'), 'def test_ok():\n    assert True\n');
  writeFileSync(join(dir, '.gitignore'), 'node_modules\n');
  await git(dir, ['init', '-q', '-b', 'main']);
  await git(dir, ['config', 'user.name', 'Pat Person']);
  await git(dir, ['config', 'user.email', 'pat@example.com']);
  await git(dir, ['add', '-A']);
  await git(dir, ['commit', '-q', '-m', 'first']);
  mkdirSync(join(dir, 'node_modules', 'dep'), { recursive: true });
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test('a run in an existing project: planned against the code, built in a copy, handed back as a branch', async () => {
  const agentic = new Agentic();
  // The starting commit's tests pass in Orchez's sandbox (a stand-in for it, the same on every machine).
  const t = setup({ extra: [agentic], suiteRunner: { run: async () => ({ ok: true, output: '1 passed in 0.01s', timedOut: false, ms: 5 }) } });
  const p = await project();
  try {
    const head = (await git(p.dir, ['rev-parse', 'HEAD'])).stdout.trim();
    const run = await t.engine.createRun({ task: 'The greeting should say hello', providerId: 'agentic', project: p.dir });
    assert.equal(run.status, 'draft', run.statusNote ?? '');
    assert.equal(run.project!.root, p.dir);
    assert.equal(run.project!.base, head);
    assert.equal(run.project!.testCommand, 'python3 -m pytest');

    // The planner saw the code, and was told it is someone's project.
    const plan = agentic.requests[0];
    assert.match(plan.prompt, /<project>[\s\S]*- src\/app\.py[\s\S]*PROJECT-README-MARKER[\s\S]*<\/project>/);
    assert.match(plan.prompt, /Tests run with `python3 -m pytest`/);
    assert.match(plan.prompt, /its own copy of the person's project/);
    assert.match(plan.prompt, /Makers run their own code and tests before they hand work over/);
    assert.doesNotMatch(plan.prompt, /starts empty except for GOAL\.md/);
    // Its usage is recorded.
    const planned = t.store.eventsAfter(run.id, 0, 999).find((e) => e.type === 'run.planned')!;
    assert.deepEqual(planned.data.usage, { inputTokens: 1000, outputTokens: 200, costUsd: 0.05 });

    const main = join(run.workspace, 'main');
    assert.equal(existsSync(join(main, 'GOAL.md')), false);
    assert.equal((await git(main, ['rev-parse', 'HEAD~1'])).stdout.trim(), head, 'main is the project plus the team folder');

    await t.engine.waitForBaseline(run.id);
    await t.engine.start(run.id);
    await t.engine.waitForLoop(run.id);
    const done = t.store.getRun(run.id)!;
    assert.equal(done.status, 'done', done.statusNote ?? '');
    assert.match(done.statusNote!, /Your project has a new branch, orchez\/fix-the-greeting, with the changes \(2 files\)\. Review it and merge it yourself\./);
    assert.equal(done.project!.handback!.branch, 'orchez/fix-the-greeting');
    const handed = t.store.eventsAfter(run.id, 0, 999).find((e) => e.type === 'run.handback')!;
    assert.equal(describeEvent(handed, t.store.getAgents(run.id))?.text, 'Handed the work back as the branch orchez/fix-the-greeting in your project (2 changed files)');

    // The maker ran in the same sandbox as the checks, with the project's dependencies readable.
    const fix = agentic.requests.find((r) => /## Your turn: T1/.test(r.prompt))!;
    assert.ok(fix.sandbox, 'the maker gets the sandbox');
    assert.equal(fix.sandbox!.root, join(run.workspace, 'worktrees', 'fixer'));
    assert.deepEqual(fix.sandbox!.allowRead, [realpathSync.native(join(p.dir, 'node_modules'))]);
    assert.ok(fix.sandbox!.denyWrite.includes(realpathSync.native(join(p.dir, 'node_modules'))), 'and never writable');
    assert.match(fix.system, /node_modules is the person's installed dependencies, linked in read-only/);
    assert.match(fix.system, /## Working in an existing project/);
    assert.match(fix.system, /Run code: yes, with your Bash tool, inside a sandbox/);
    assert.ok(lstatSync(join(run.workspace, 'worktrees', 'fixer', 'node_modules')).isSymbolicLink());

    // The branch has exactly the team's changes; the person's checkout is as it was.
    assert.equal((await git(p.dir, ['show', 'orchez/fix-the-greeting:src/app.py'])).stdout, 'print("hello")\n');
    const changed = (await git(p.dir, ['diff', '--name-only', head, 'orchez/fix-the-greeting'])).stdout.trim().split('\n');
    assert.deepEqual(changed, ['src/app.py', 'tests/test_greeting.py']);
    assert.equal((await git(p.dir, ['rev-parse', 'HEAD'])).stdout.trim(), head);
    assert.equal((await git(p.dir, ['status', '--porcelain'])).stdout, '');
    assert.equal(readFileSync(join(p.dir, 'src', 'app.py'), 'utf8'), 'print("hi")\n');

    const changes = await t.engine.projectChanges(run.id);
    assert.deepEqual(changes.files.map((f) => f.path), ['src/app.py', 'tests/test_greeting.py']);

    // Every cost, planning included, adds up.
    const u = runUsage(t.store, run.id);
    assert.equal(u.planning.costUsd, 0.05);
    // The review ran the tests on exactly this code, so the one-task job's final check was skipped.
    assert.equal(Number(u.costUsd!.toFixed(2)), 0.35);
    assert.equal(u.turns, 2);
    assert.deepEqual(u.agents.map((a) => `${a.agentId}:${a.turns}`), ['fixer:1', 'checker:1']);
    assert.match(t.store.getTask(run.id, 'T2')!.note!, /Skipped: Checker's review of T1 already ran the work on this exact code/);
  } finally {
    await t.cleanup();
    p.done();
  }
});

test('a project Orchez can’t use is refused before a run exists', async () => {
  const t = setup();
  const p = await project();
  try {
    writeFileSync(join(p.dir, 'src', 'app.py'), 'print("edited")\n');
    await assert.rejects(t.engine.createRun({ task: 'job', providerId: 'mock', project: p.dir }), (e: Error) => e instanceof ProjectError && /uncommitted changes/.test(e.message));
    await assert.rejects(t.engine.createRun({ task: 'job', providerId: 'mock', project: t.home }), (e: Error) => e instanceof ProjectError && /Orchez's own data/.test(e.message));
    assert.equal(t.store.listRuns().length, 0);
  } finally {
    await t.cleanup();
    p.done();
  }
});

test('makers run code in the sandbox in every run, and nobody does with checks turned off', async () => {
  for (const verify of [true, false]) {
    const agentic = new Agentic();
    const t = setup({ extra: [agentic] });
    try {
      const run = await t.engine.createRun({ task: 'job', providerId: 'agentic', settings: { verify } });
      // An empty-folder run: give the maker the folders it writes to.
      const ws = join(run.workspace, 'main');
      mkdirSync(join(ws, 'src'), { recursive: true });
      mkdirSync(join(ws, 'tests'), { recursive: true });
      writeFileSync(join(ws, 'src', '.keep'), '');
      writeFileSync(join(ws, 'tests', '.keep'), '');
      await git(ws, ['add', '-A']);
      await git(ws, ['commit', '-qm', 'folders']);
      await t.engine.start(run.id);
      await t.engine.waitForLoop(run.id);
      const fix = agentic.requests.find((r) => /## Your turn: T1/.test(r.prompt))!;
      assert.equal(!!fix.sandbox, verify, `verify ${verify}`);
      assert.equal(fix.sandbox?.allowRead, undefined);
      assert.match(fix.system, verify ? /Run code: yes/ : /Run code: no/);
      // The handback is for project runs only.
      await assert.rejects(t.engine.handBack(run.id), /doesn’t work in a project of yours/);
    } finally {
      await t.cleanup();
    }
  }
});

test('without the sandbox, the project’s dependencies aren’t linked, so nothing can install into them', async () => {
  for (const settings of [{ verify: false }, { allowShell: true }]) {
    const agentic = new Agentic();
    const t = setup({ extra: [agentic] });
    const p = await project();
    try {
      const run = await t.engine.createRun({ task: 'The greeting should say hello', providerId: 'agentic', project: p.dir, settings });
      await t.engine.start(run.id);
      await t.engine.waitForLoop(run.id);
      const fix = agentic.requests.find((r) => /## Your turn: T1/.test(r.prompt))!;
      assert.equal(fix.sandbox, undefined, JSON.stringify(settings));
      assert.equal(existsSync(join(run.workspace, 'worktrees', 'fixer', 'node_modules')), false, JSON.stringify(settings));
      assert.doesNotMatch(fix.system, /linked in read-only/);
    } finally {
      await t.cleanup();
      p.done();
    }
  }
});

test('the work can be handed back before the run ends, and again later', async () => {
  const agentic = new Agentic();
  const t = setup({ extra: [agentic] });
  const p = await project();
  try {
    const run = await t.engine.createRun({ task: 'The greeting should say hello', providerId: 'agentic', project: p.dir });
    // Nothing done yet: nothing to hand back.
    assert.equal((await t.engine.handBack(run.id)).handback, null);
    await t.engine.start(run.id);
    await t.engine.waitForLoop(run.id);
    const first = t.store.getRun(run.id)!.project!.handback!;
    // Asking again moves the same branch, which the person left alone.
    const again = (await t.engine.handBack(run.id)).handback!;
    assert.equal(again.branch, first.branch);
    assert.equal((await git(p.dir, ['rev-parse', first.branch])).stdout.trim(), again.sha);
  } finally {
    await t.cleanup();
    p.done();
  }
});

test('sandbox settings: a project’s linked dependencies are readable, never writable, by Bash or by Write and Edit', () => {
  const deps = realpathSync.native(mkdtempSync(join(TMP, 'oz-deps-')));
  try {
    const ws = new Workspace('/runs/r1');
    const s = claudeSandboxSettings(sandboxPolicy('/o', ws, 'maker', [deps]), { env: {}, home: '/home/u' });
    assert.ok(s.sandbox.filesystem.allowRead.includes(deps));
    // Bash: the OS sandbox refuses writes there.
    assert.ok(s.sandbox.filesystem.denyWrite.includes(deps));
    // Claude's own tools: an Edit rule (which covers Write too) on the folder and all in it.
    assert.ok(s.permissions.deny.includes(`Edit(/${deps})`), s.permissions.deny.join('\n'));
    assert.ok(s.permissions.deny.includes(`Edit(/${deps}/**)`));
    // No rule covers the worktree itself.
    assert.ok(!s.permissions.deny.some((r) => r.includes('/runs/r1')), s.permissions.deny.join('\n'));
    assert.equal(s.permissions.blockWritesOutsideWorkingDirectories, true);
    const plain = claudeSandboxSettings(sandboxPolicy('/o', ws, 'maker'), { env: {}, home: '/home/u' });
    assert.ok(!plain.sandbox.filesystem.allowRead.includes(deps));
    assert.ok(!plain.permissions.deny.some((r) => r.includes(deps)));
  } finally {
    rmSync(deps, { recursive: true, force: true });
  }
});

test('what the planner used is counted even when planning fails', async () => {
  class Flaky extends Agentic {
    id = 'flaky';
    calls = 0;
    async run(req: ProviderRequest) {
      this.calls++;
      // An answer that isn't a plan, then a failure on the second try.
      if (this.calls === 1) return { text: 'not a plan', usage: { inputTokens: 500, outputTokens: 40, costUsd: 0.03 } };
      throw new Error(`limit reached (${req.prompt.length})`);
    }
  }
  const flaky = new Flaky();
  const t = setup({ extra: [flaky] });
  try {
    await assert.rejects(t.engine.createRun({ task: 'Write a haiku', providerId: 'flaky' }), /limit reached/);
    const run = t.store.listRuns()[0];
    assert.equal(run.status, 'failed');
    const u = runUsage(t.store, run.id);
    assert.equal(u.planning.costUsd, 0.03);
    assert.equal(u.planning.inputTokens, 500);
    assert.equal(u.costUsd, 0.03);
  } finally {
    await t.cleanup();
  }
});
