import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ClaudeCliProvider, Engine, Workspace, envExcludes, passiveLeftovers, type ProjectRef, amberNotes, ProviderRegistry, Store, MAX_CRITERIA, PLANNER_MARKER, git, normalizePlan, parseAcceptance, parseReport, runReport, type CodeAccess, type Provider, type ProviderRequest } from '../src/index.ts';
import { allowsPython, poetryConstraint, provisionToolchain, safeRequirement, toolchainRules, toolchainSpec, toolchainSummary, type ToolchainSpec } from '../src/toolchains.ts';
import { diffHygiene, findPython, hygienePython, importedNames, pythonEnv, pythonLookup, runSecondLook, secondLookBriefing } from '../src/hygiene.ts';
import { runProcess } from '../src/providers/util.ts';
import { proofState, type TestProof } from '../src/proof.ts';
import { installedVersions, lockDir, pathVenv } from '../src/toolchains.ts';
import type { SuiteRunner } from '../src/suite.ts';
import type { PageCheck, PageRenderer } from '../src/render.ts';
import { setup } from './helpers.ts';

// The fixes that came out of the quality benchmark (benchmark/quality/RESULTS.md).

const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test('no lost work: a maker that leaves `sleep 9999` running still hands its work over', async () => {
  const pidDir = mkdtempSync(join(tmpdir(), 'oz-linger-'));
  process.env.FAKE_CLAUDE_MODE = 'linger';
  process.env.FAKE_CLAUDE_PIDS = join(pidDir, 'pids.json');
  // The fake writes hello.txt where it runs; planning runs it without a folder of its own.
  const cwd = process.cwd();
  process.chdir(pidDir);
  // A turn limit far longer than the test: the turn has to end because the agent answered.
  const t = setup({ extra: [new ClaudeCliProvider(FAKE, 120_000, () => false, 1000)] });
  try {
    const run = await t.engine.createRun({ task: 'write hello.txt', providerId: 'claude-cli', teamSize: 2, settings: { maxTurns: 3 } });
    const started = Date.now();
    await t.engine.start(run.id);
    await t.engine.waitForLoop(run.id);
    assert.ok(Date.now() - started < 30_000, `took ${Date.now() - started} ms`);
    const events = t.store.eventsAfter(run.id, 0, 9999);
    assert.equal(events.filter((e) => e.type === 'turn.error').length, 0, 'no turn was lost');
    const first = events.find((e) => e.type === 'turn.end')!;
    assert.equal(first.data.status, 'done');
    assert.ok(events.some((e) => e.type === 'git.merged'), 'the work was merged');
    assert.ok(existsSync(join(t.store.getRun(run.id)!.workspace, 'main', 'hello.txt')));
    const pids = JSON.parse(readFileSync(join(pidDir, 'pids.json'), 'utf8')) as number[];
    const t0 = Date.now();
    while (pids.some(alive) && Date.now() - t0 < 5000) await new Promise((r) => setTimeout(r, 50));
    for (const pid of pids) assert.ok(!alive(pid), `the leftover sleep ${pid} still runs`);
  } finally {
    process.chdir(cwd);
    delete process.env.FAKE_CLAUDE_MODE;
    delete process.env.FAKE_CLAUDE_PIDS;
    await t.cleanup();
    rmSync(pidDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Acceptance criteria: made by the planner, ticked by the checks

test('the planner is asked for acceptance criteria from the job’s wording, and they are cleaned up', () => {
  const raw = {
    title: 't',
    agents: [{ id: 'maker', name: 'Maker' }, { id: 'checker', name: 'Checker' }],
    tasks: [{ title: 'Do it', assignee: 'maker', reviewer: 'checker' }],
    acceptance: ['Arguments show their help text', { text: '  A deprecated argument without help still shows (DEPRECATED)  ' }, 'Arguments show their help text', '', ...Array.from({ length: 12 }, (_, i) => `extra ${i}`)],
  };
  const { plan } = normalizePlan(raw, 'goal');
  assert.equal(plan.acceptance!.length, MAX_CRITERIA);
  assert.deepEqual(plan.acceptance!.slice(0, 2), [{ text: 'Arguments show their help text' }, { text: 'A deprecated argument without help still shows (DEPRECATED)' }]);
  assert.equal(normalizePlan({ ...raw, acceptance: undefined }, 'goal').plan.acceptance, undefined);
});

test('parseAcceptance: a list or an object by id; met needs evidence; unknown ids are dropped', () => {
  assert.deepEqual(
    parseAcceptance([
      { id: 'a1', met: true, evidence: 'ran cli --help, saw the row' },
      { id: 'A2', met: true },
      { id: 'A3', met: 'no', evidence: 'the label is missing' },
      { id: 'X9', met: true, evidence: 'x' },
    ]),
    [
      { id: 'A1', met: true, evidence: 'ran cli --help, saw the row' },
      { id: 'A2', met: false, evidence: '' },
      { id: 'A3', met: false, evidence: 'the label is missing' },
    ],
  );
  assert.deepEqual(parseAcceptance({ A1: { met: 'yes', evidence: 'pytest -k a1 passed' }, A2: false }), [
    { id: 'A1', met: true, evidence: 'pytest -k a1 passed' },
    { id: 'A2', met: false, evidence: '' },
  ]);
  assert.deepEqual(parseReport('<report>{"status":"done","summary":"s"}</report>').acceptance, []);
});

/** A team like the one in the benchmark: a maker, a reviewer, and a final check. Ticks are scripted. */
class Scripted implements Provider {
  id = 'scripted';
  label = 'Scripted';
  kind = 'agentic' as const;
  billing = 'subscription-cli' as const;
  defaultModel = null;
  takesPath = true;
  readonly requests: ProviderRequest[] = [];
  constructor(
    private ticks: { review: unknown; check: unknown },
    private testBody = 'def test_greeting():\n    assert True\n',
  ) {}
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
        title: 'Help for arguments',
        agents: [
          { id: 'maker', name: 'Maker', role: 'Builds it.' },
          { id: 'checker', name: 'Checker', role: 'Checks it.' },
        ],
        tasks: [
          { title: 'Add help to arguments', description: 'src/app.py', assignee: 'maker', reviewer: 'checker' },
          { title: 'Final check', description: 'Check the job.', assignee: 'checker', reviewer: null, dependsOn: [1], check: true },
        ],
        acceptance: [
          { text: 'Arguments show their help text', check: 'run cli --help' },
          { text: 'A deprecated argument without help still shows (DEPRECATED)', reference: 'Options show (DEPRECATED) even without help', check: 'compare a deprecated option and argument without help side by side' },
        ],
      };
      return { text: JSON.stringify(plan) };
    }
    if (/## Your turn: REVIEW/.test(req.prompt)) {
      return {
        text: `<report>${JSON.stringify({ status: 'done', summary: 'Ran it.', review: { verdict: 'approve', notes: '' }, verified: { method: 'executed', how: 'pytest passed' }, acceptance: this.ticks.review })}</report>`,
        steps: [{ tool: 'Bash', command: 'python3 -m pytest', failed: false, output: '2 passed in 0.01s' }],
        commandsRun: 1,
      };
    }
    if (/## Your turn: T2/.test(req.prompt)) {
      return { text: `<report>${JSON.stringify({ status: 'done', summary: 'Checked.', review: { verdict: 'approve' }, verified: { method: 'executed', how: 'ran the cli' }, acceptance: this.ticks.check })}</report>`, commandsRun: 1 };
    }
    writeFileSync(join(req.cwd!, 'src', 'app.py'), 'print("hello")\n');
    writeFileSync(join(req.cwd!, 'tests', 'test_greeting.py'), this.testBody);
    return { text: '<report>{"status":"done","summary":"Done, with a test."}</report>', commandsRun: 2 };
  }
}

async function project() {
  const dir = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'oz-qproj-')));
  mkdirSync(join(dir, 'src'));
  mkdirSync(join(dir, 'tests'));
  writeFileSync(join(dir, 'src', 'app.py'), 'print("hi")\n');
  writeFileSync(join(dir, 'tests', 'test_app.py'), 'def test_ok():\n    assert True\n');
  await git(dir, ['init', '-q', '-b', 'main']);
  await git(dir, ['config', 'user.name', 'Pat Person']);
  await git(dir, ['config', 'user.email', 'pat@example.com']);
  await git(dir, ['add', '-A']);
  await git(dir, ['commit', '-q', '-m', 'first']);
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test('acceptance: every turn sees the criteria; the final check is not skipped while one is unticked, and an unmet one is a note', async () => {
  const agent = new Scripted({
    // The review saw only A1: the final check has to run, even though it ran the tests.
    review: [{ id: 'A1', met: true, evidence: 'cli --help lists the argument with its help' }],
    check: [
      { id: 'A1', met: true, evidence: 'cli --help lists it' },
      { id: 'A2', met: false, evidence: 'a deprecated argument without help shows no row' },
    ],
  });
  const t = setup({ extra: [agent] });
  const p = await project();
  try {
    const run = await t.engine.createRun({ task: 'Add help to arguments, the same way as for options', providerId: 'scripted', project: p.dir });
    assert.deepEqual(run.acceptance, [
      { id: 'A1', text: 'Arguments show their help text', check: 'run cli --help' },
      { id: 'A2', text: 'A deprecated argument without help still shows (DEPRECATED)', reference: 'Options show (DEPRECATED) even without help', check: 'compare a deprecated option and argument without help side by side' },
    ]);
    assert.match(agent.requests[0].prompt, /"the same way as"/);
    assert.match(agent.requests[0].prompt, /"acceptance": \[/);
    await t.engine.start(run.id);
    await t.engine.waitForLoop(run.id);
    const done = t.store.getRun(run.id)!;
    assert.equal(done.status, 'done', done.statusNote ?? '');

    const make = agent.requests.find((r) => /## Your turn: T1/.test(r.prompt))!;
    assert.match(make.prompt, /## Acceptance criteria for the whole job\n- A1: Arguments show their help text\n {2}Check: run cli --help\n- A2: A deprecated/);
    assert.match(make.prompt, /add a test for each one your change makes true/);
    assert.doesNotMatch(make.system, /"acceptance": \[\{"id"/, 'makers are not asked to tick');
    const review = agent.requests.find((r) => /## Your turn: REVIEW/.test(r.prompt))!;
    assert.match(review.prompt, /Approve only when every criterion this task covers is met/);
    assert.match(review.system, /"acceptance": \[\{"id": "A1", "met": true/);
    const check = agent.requests.find((r) => /## Your turn: T2/.test(r.prompt));
    assert.ok(check, 'the final check ran: the review did not see A2 met');
    assert.match(check!.prompt, /This is the final check: try every criterion/);

    const report = runReport(t.store, run.id);
    assert.deepEqual(
      report.acceptance.map((a) => [a.id, a.state, a.by]),
      [
        ['A1', 'met', 'checker'],
        ['A2', 'not-met', 'checker'],
      ],
    );
    assert.deepEqual(
      report.notes.filter((n) => n.kind === 'acceptance').map((n) => n.text),
      ['A2 is not met: A deprecated argument without help still shows (DEPRECATED) (a deprecated argument without help shows no row)'],
    );
    assert.equal(done.notes, amberNotes(report.notes).length);
    assert.ok(done.notes! >= 1, 'Done, with notes');
  } finally {
    await t.cleanup();
    p.done();
  }
});

test('acceptance on turns that can’t run code: the system prompt and the briefing both leave what only running could confirm open, and count what the page Orchez opened shows', async () => {
  class Blind extends Scripted {
    override codeAccess(): CodeAccess {
      return 'none';
    }
  }
  const renderer: PageRenderer = {
    async check(_dir, entry): Promise<PageCheck> {
      return { entry, title: 'Bar', text: 'Progress 50%', headings: [], controls: [], imageProblems: [], errors: [], blocked: [], views: [] };
    },
  };
  // A page Orchez couldn't open shows nothing: no criterion is ticked from it.
  const broken: PageRenderer = {
    async check(): Promise<PageCheck> {
      throw new Error('Chrome did not start');
    },
  };
  for (const state of ['none', 'given', 'failed'] as const) {
    const agent = new Blind({ review: [], check: [] });
    const t = setup({ extra: [agent], ...(state === 'given' ? { renderer } : state === 'failed' ? { renderer: broken } : {}) });
    const p = await project();
    if (state !== 'none') {
      writeFileSync(join(p.dir, 'index.html'), '<!doctype html><title>Bar</title><p>Progress 50%</p>\n');
      await git(p.dir, ['add', '-A']);
      await git(p.dir, ['commit', '-q', '-m', 'page']);
    }
    try {
      const run = await t.engine.createRun({ task: 'Add help to arguments', providerId: 'scripted', project: p.dir });
      await t.engine.start(run.id);
      await t.engine.waitForLoop(run.id);
      const review = agent.requests.find((r) => /## Your turn: REVIEW/.test(r.prompt))!;
      assert.match(review.system, /reading alone never makes a criterion met/);
      assert.match(review.prompt, /Leave out of "acceptance" each one only running could confirm/);
      assert.doesNotMatch(`${review.system}\n${review.prompt}`, /otherwise false|Approve only when every criterion this task covers is met/);
      if (state === 'given') {
        assert.match(review.prompt, /## Orchez opened index\.html for you/);
        assert.match(review.system, /or the page Orchez opened for you at the start of this turn, shows it work/);
        assert.match(review.prompt, /Tick met a criterion that page shows working/);
      } else {
        if (state === 'failed') assert.match(review.prompt, /## Orchez could not open index\.html/);
        assert.doesNotMatch(`${review.system}\n${review.prompt}`, /page Orchez opened for you at the start of this turn|page shows working/);
      }
    } finally {
      await t.cleanup();
      p.done();
    }
  }
});

test('acceptance: a criterion no check ticked is a note; one the review saw met lets the final check be skipped', async () => {
  const both = [
    { id: 'A1', met: true, evidence: 'saw it' },
    { id: 'A2', met: true, evidence: 'saw it too' },
  ];
  for (const [ticks, skipped] of [
    [{ review: both, check: [] }, true],
    [{ review: [], check: [{ id: 'A1', met: true, evidence: 'saw it' }] }, false],
  ] as const) {
    const agent = new Scripted(ticks);
    // A final check is skipped only against a fully known, passing starting commit (lean runs): a
    // stand-in for Orchez's sandbox gives one, the same on every machine.
    const t = setup({ extra: [agent], suiteRunner: { run: async () => ({ ok: true, output: '1 passed in 0.01s', timedOut: false, ms: 5 }) } });
    const p = await project();
    try {
      const run = await t.engine.createRun({ task: 'Add help to arguments', providerId: 'scripted', project: p.dir });
      await t.engine.waitForBaseline(run.id);
      await t.engine.start(run.id);
      await t.engine.waitForLoop(run.id);
      const report = runReport(t.store, run.id);
      assert.equal(!agent.requests.some((r) => /## Your turn: T2/.test(r.prompt)), skipped);
      if (skipped) assert.deepEqual(report.acceptance.map((a) => a.state), ['met', 'met']);
      else assert.deepEqual(report.notes.filter((n) => n.kind === 'acceptance').map((n) => n.text), ['No check confirmed A2: A deprecated argument without help still shows (DEPRECATED)']);
    } finally {
      await t.cleanup();
      p.done();
    }
  }
});

// ---------------------------------------------------------------------------
// Toolchains: the Python versions and checkers the project declares

const fixture = (name: string) => readFileSync(fileURLToPath(new URL(`./fixtures/pyproject/${name}.toml`, import.meta.url)), 'utf8');

function pyProject(toml: string, extra: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'oz-pyproj-'));
  writeFileSync(join(dir, 'pyproject.toml'), toml);
  for (const [f, text] of Object.entries(extra)) {
    mkdirSync(join(dir, f, '..'), { recursive: true });
    writeFileSync(join(dir, f), text);
  }
  return dir;
}

test('toolchainSpec: rich (Poetry) declares Python 3.8–3.13, its dependencies, test packages and mypy', () => {
  const dir = pyProject(fixture('rich'), { 'rich/__init__.py': '' });
  try {
    const spec = toolchainSpec(dir)!;
    assert.deepEqual(spec.pythons, ['3.8', '3.9', '3.10', '3.11', '3.12', '3.13']);
    assert.ok(spec.packages.includes('typing-extensions>=4.0.0,<5.0 ; python_version < "3.11"'), spec.packages.join('\n'));
    assert.ok(spec.packages.includes('pygments>=2.13.0,<3'));
    assert.ok(spec.packages.includes('markdown-it-py>=2.2.0'));
    assert.ok(spec.packages.includes('attrs>=21.4.0,<22'), 'test dependencies');
    assert.ok(spec.packages.some((r) => r.startsWith('pytest>=7.0.0')));
    assert.ok(!spec.packages.some((r) => /ipywidgets|pre-commit|asv|black|mypy/.test(r)), 'optional, release and checker packages stay out');
    assert.deepEqual(spec.tools, ['mypy>=1.11.0,<2', 'black>=22.6.0,<23', 'isort']);
    assert.equal(spec.srcLayout, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('toolchainSpec: click (PEP 621, dependency groups) declares 3.10 and up, ruff and mypy, and a src layout', () => {
  const dir = pyProject(fixture('click'), { 'src/click/__init__.py': '' });
  try {
    const spec = toolchainSpec(dir)!;
    assert.deepEqual(spec.pythons, ['3.10', '3.11', '3.12', '3.13', '3.14']);
    assert.ok(spec.packages.includes('pytest'));
    assert.ok(!spec.packages.some((r) => /sphinx|tox|pre-commit|gha-update/.test(r)), spec.packages.join(', '));
    assert.deepEqual(spec.tools, ['mypy', 'ruff']);
    assert.equal(spec.srcLayout, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('toolchainSpec: specifiers, Poetry constraints, and requirements that could reach elsewhere are dropped', () => {
  assert.equal(allowsPython('>=3.8.0', '3.8'), true);
  assert.equal(allowsPython('>=3.9,<3.12', '3.12'), false);
  assert.equal(allowsPython('^3.10', '3.13'), true);
  assert.equal(allowsPython('~=3.11', '3.10'), false);
  assert.equal(allowsPython('!=3.9.*', '3.9'), false);
  assert.equal(poetryConstraint('^0.5.1'), '>=0.5.1,<0.6');
  assert.equal(poetryConstraint('~1.2'), '>=1.2,<1.3');
  assert.equal(poetryConstraint('2.0'), '==2.0');
  for (const bad of ['evil @ https://x.example/evil.whl', '--index-url=https://x.example', '../local', 'pkg @ file:///tmp/x']) assert.equal(safeRequirement(bad), false, bad);
  for (const ok of ['pytest', 'markdown-it-py[linkify]>=2', 'typing-extensions>=4 ; python_version < "3.11"']) assert.equal(safeRequirement(ok), true, ok);
  const dir = pyProject('[project]\nname = "x"\nrequires-python = ">=3.12"\ndependencies = ["evil @ https://x.example/e.whl", "--extra-index-url=https://x", "requests>=2"]\n');
  try {
    assert.deepEqual(toolchainSpec(dir)!.packages, ['requests>=2', 'pytest']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const none = pyProject('[tool.black]\nline-length = 100\n');
  try {
    assert.equal(toolchainSpec(none), null, 'a project that says nothing about its versions');
  } finally {
    rmSync(none, { recursive: true, force: true });
  }
});

/** A stand-in for uv: logs every call, makes the folders the real one would, fails where told to. */
function fakeUv(dir: string, opts: { failPip?: string } = {}) {
  const bin = join(dir, 'uv');
  const log = join(dir, 'uv.log');
  writeFileSync(
    bin,
    `#!/bin/sh
echo "$*" >> '${log}'
case "$1" in
  python)
    if [ "$2" = find ]; then mkdir -p "$UV_PYTHON_INSTALL_DIR/cpython-$3/bin"; echo "$UV_PYTHON_INSTALL_DIR/cpython-$3/bin/python$3"; fi
    exit 0;;
  venv)
    for a in "$@"; do last="$a"; done
    mkdir -p "$last/bin"; printf '#!/bin/sh\\necho venv-python "$@"\\n' > "$last/bin/python"; chmod +x "$last/bin/python"
    exit 0;;
  pip)
    py=""; prev=""; for a in "$@"; do [ "$prev" = --python ] && py="$a"; prev="$a"; done
    ${opts.failPip ? `case "$*" in *${opts.failPip}*) echo "error: no wheel for ${opts.failPip}" >&2; exit 1;; esac` : ''}
    case "$*" in *mypy*) printf '#!/bin/sh\\necho mypy\\n' > "$(dirname "$py")/mypy"; chmod +x "$(dirname "$py")/mypy";; esac
    exit 0;;
esac
`,
    { mode: 0o755 },
  );
  return { bin, calls: () => readFileSync(log, 'utf8').trim().split('\n') };
}

test('provisionToolchain: each version gets an environment with wheels only, launchers on one PATH folder, and a second run reuses them', { skip: process.platform === 'win32' && 'toolchains are off on Windows, and the fake uv is a shell script' }, async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'oz-tc-')));
  try {
    const uv = fakeUv(dir);
    const spec = { pythons: ['3.8', '3.13'], packages: ['pygments>=2', 'pytest'], minimal: ['pygments>=2', 'pytest'], tools: ['mypy'], srcLayout: false };
    const tc = await provisionToolchain(spec, { uv: uv.bin, cacheDir: join(dir, 'cache') });
    assert.deepEqual(tc.notes, []);
    assert.deepEqual(tc.pythons, [
      { version: '3.8', packages: true },
      { version: '3.13', packages: true },
    ]);
    assert.deepEqual(tc.tools, ['mypy']);
    assert.deepEqual(tc.readPaths, [join(dir, 'cache')]);
    for (const f of ['python3.8', 'python3.8-bare', 'python3.13', 'python3.13-bare', 'mypy']) assert.ok(existsSync(join(tc.bin!, f)), f);
    const calls = uv.calls();
    const pips = calls.filter((c) => c.startsWith('pip install'));
    assert.equal(pips.length, 2);
    assert.ok(pips.every((c) => c.includes('--only-binary :all:')), 'never builds anything');
    assert.ok(pips[0].endsWith('pygments>=2 pytest mypy'), 'the checkers go with the oldest version');
    assert.ok(!pips[1].includes('mypy'));
    // The launcher starts the environment's own python.
    assert.match(readFileSync(join(tc.bin!, 'python3.8'), 'utf8'), /exec '.*py3\.8-[0-9a-f]{12}\/bin\/python' "\$@"/);

    const again = await provisionToolchain(spec, { uv: uv.bin, cacheDir: join(dir, 'cache') });
    assert.deepEqual(again.pythons, tc.pythons);
    assert.equal(uv.calls().filter((c) => c.startsWith('pip install')).length, 2, 'nothing installed again');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('provisionToolchain: no wheel for the test packages falls back to the minimum; without uv it says so', { skip: process.platform === 'win32' && 'toolchains are off on Windows, and the fake uv is a shell script' }, async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'oz-tc-')));
  try {
    const uv = fakeUv(dir, { failPip: 'asv' });
    const spec = { pythons: ['3.8'], packages: ['pygments>=2', 'asv', 'pytest'], minimal: ['pygments>=2', 'pytest'], tools: [], srcLayout: true };
    const tc = await provisionToolchain(spec, { uv: uv.bin, cacheDir: join(dir, 'cache') });
    assert.deepEqual(tc.pythons, [{ version: '3.8', packages: true }]);
    assert.match(tc.notes.join('\n'), /Python 3\.8 has the project's dependencies and pytest, but not all of its test dependencies: error: no wheel for asv/);
    const rules = toolchainRules(tc)!;
    assert.match(rules, /`python3\.8`: with pytest and the project's dependencies/);
    assert.match(rules, /`python3\.8-bare`/);
    assert.match(rules, /with `PYTHONPATH=src`/);
    assert.equal(toolchainSummary(tc), "Python 3.8 with the project's dependencies and pytest");

    const none = await provisionToolchain(spec, { uv: null, cacheDir: join(dir, 'cache2') });
    assert.equal(none.bin, null);
    assert.match(none.notes[0], /uv isn't installed/);
    assert.equal(toolchainRules(none), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('toolchains in a run: the planner is told, makers wait for them, get them on PATH and readable in the sandbox, and the result lists them', async () => {
  const agent = new Scripted({ review: [], check: [] });
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const specs: ToolchainSpec[] = [];
  const provision = async (spec: ToolchainSpec) => {
    specs.push(spec);
    await gate;
    return { bin: '/cache/tc/bin-1', readPaths: ['/cache/tc'], pythons: spec.pythons.map((version) => ({ version, packages: version !== '3.14' })), tools: ['mypy'], srcLayout: false, notes: ['Python 3.14 is there bare only: its packages have no ready-made build for it (x).'], ms: 5 };
  };
  const home = mkdtempSync(join(tmpdir(), 'pg-test-'));
  const store = new Store(join(home, 'state.db'));
  const engine = new Engine({ store, providers: new ProviderRegistry([agent]), home, pollMs: 20, renderer: null, projectRoots: [tmpdir()], provisionToolchain: provision });
  const p = await project();
  writeFileSync(join(p.dir, 'pyproject.toml'), '[project]\nname = "app"\nrequires-python = ">=3.11"\n[tool.mypy]\nstrict = true\n');
  await git(p.dir, ['add', '-A']);
  await git(p.dir, ['commit', '-q', '-m', 'pyproject']);
  try {
    const run = await engine.createRun({ task: 'Add help to arguments', providerId: 'scripted', project: p.dir });
    assert.deepEqual(specs[0].pythons, ['3.11', '3.12', '3.13', '3.14']);
    assert.match(agent.requests[0].prompt, /Orchez is preparing Python 3\.11–3\.14 for the team, each with the project's dependencies and pytest, and the project's checkers \(mypy\)/);
    const loop = engine.start(run.id);
    // The maker can run code, so it waits for the toolchains.
    const waiting = () => store.eventsAfter(run.id, 0, 999).some((e) => e.type === 'turn.activity' && /Waiting for Orchez to finish preparing/.test(String(e.data.summary)));
    for (let i = 0; i < 200 && !waiting(); i++) await new Promise((r) => setTimeout(r, 25));
    assert.ok(waiting(), 'the maker says it is waiting');
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(agent.requests.length, 1, 'no turn ran before the toolchains were ready');
    release();
    await loop;
    const make = agent.requests.find((r) => /## Your turn: T1/.test(r.prompt))!;
    assert.deepEqual(make.path, ['/cache/tc/bin-1']);
    assert.ok(make.sandbox!.allowRead!.includes('/cache/tc'), 'readable');
    assert.ok(make.sandbox!.denyWrite.includes('/cache/tc'), 'never writable');
    assert.match(make.system, /## Python versions and checkers Orchez prepared[\s\S]*`python3\.11`, `python3\.12`, `python3\.13`: with pytest[\s\S]*`python3\.14-bare`[\s\S]*`mypy`: the project's own checkers, running on Python 3\.11/);
    const report = runReport(store, run.id);
    assert.equal(toolchainSummary(report.toolchain!), "Python 3.11–3.13 with the project's dependencies and pytest; Python 3.14 bare; mypy");
    assert.equal(report.toolchain!.notes.length, 1);
    assert.ok(!report.notes.some((n) => /3\.14/.test(n.text)), 'a missing toolchain is about this computer, not the work: no amber note');
  } finally {
    release();
    await engine.shutdown();
    store.close();
    rmSync(home, { recursive: true, force: true });
    p.done();
  }
});

// ---------------------------------------------------------------------------
// The maintainability second look

async function repoWith(files: Record<string, string>) {
  const dir = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'oz-hy-')));
  const write = (fs: Record<string, string | null>) => {
    for (const [f, text] of Object.entries(fs)) {
      if (text === null) rmSync(join(dir, f));
      else {
        mkdirSync(join(dir, f, '..'), { recursive: true });
        writeFileSync(join(dir, f), text);
      }
    }
  };
  write(files);
  await git(dir, ['init', '-q', '-b', 'main']);
  await git(dir, ['add', '-A']);
  await git(dir, ['-c', 'user.name=a', '-c', 'user.email=a@a', 'commit', '-q', '-m', 'base']);
  const base = (await git(dir, ['rev-parse', 'HEAD'])).stdout.trim();
  return {
    dir,
    base,
    change: async (fs: Record<string, string | null>) => {
      write(fs);
      await git(dir, ['add', '-A']);
      await git(dir, ['-c', 'user.name=a', '-c', 'user.email=a@a', 'commit', '-q', '-m', 'change']);
    },
  };
}

test('diffHygiene: imports the change left unused or split, and files still on the pattern it removed; nothing that was there before', async (t) => {
  if (!(await hygienePython())) return t.skip('no working Python 3 on this machine');
  const old = 'import sys\nfrom typing import Optional\nif sys.version_info >= (3, 8):\n    from typing import Literal\nelse:\n    from typing_extensions import Literal\n\nx: Optional[Literal["a"]] = None\n';
  const r = await repoWith({
    'pkg/a.py': old,
    'pkg/b.py': old,
    'pkg/c.py': 'import os\n\nprint(1)\n', // already unused: not the change's doing
    'examples/demo.py': 'try:\n    from typing import Literal\nexcept ImportError:\n    from typing_extensions import Literal\n',
    'README.md': '```python\nfrom typing_extensions import Literal\n```\n',
  });
  try {
    const fresh = 'import sys\nfrom typing import Optional\nfrom typing import Literal\n\nx: Optional[Literal["a"]] = None\n';
    await r.change({ 'pkg/a.py': fresh, 'pkg/b.py': 'from typing import Literal, Optional\n\nx: Optional[Literal["a"]] = None\n', 'pkg/c.py': 'import os\n\nprint(2)\n' });
    const found = await diffHygiene(r.dir, r.base, 'HEAD');
    assert.deepEqual(
      found.map((f) => f.text),
      [
        'pkg/a.py:1 imports `sys` but never uses it.',
        'pkg/a.py:3 imports `from typing` again; line 2 already does, so they can be one import.',
        'examples/demo.py:4 still has `from typing_extensions import Literal`, which this change removed from pkg/a.py, pkg/b.py.',
      ],
    );
    const brief = secondLookBriefing(found, 'review');
    assert.match(brief, /Ask for each of these to be fixed, unless changing it would break something or the job rules it out/);
    assert.match(brief, /A file being an example, a test or outside the main package is not a reason to leave it on a pattern the change removes\./);
    assert.match(brief, /a sentence in the docs, README, docstrings or comments that the change makes false/);
    assert.match(secondLookBriefing([], 'check', { importsChecked: true }), /found no unused or doubled imports/);
    // An import a later one replaces before any use is dead too (the change removed its only use).
    const m = await repoWith({ 'm.py': 'import sys\n\nif sys.version_info >= (3, 8):\n    X = 1\n\nif __name__ == "__main__":\n    import sys\n\n    print(sys.argv)\n', 'f.py': 'import os\n\ndef f():\n    return os.sep\n\nif __name__ == "__main__":\n    import os\n' });
    try {
      await m.change({ 'm.py': 'import sys\n\nX = 1\n\nif __name__ == "__main__":\n    import sys\n\n    print(sys.argv)\n', 'f.py': 'import os\n\ndef f():\n    return os.sep\n\nif __name__ == "__main__":\n    import os\n    print(1)\n' });
      assert.deepEqual(
        (await diffHygiene(m.dir, m.base, 'HEAD')).map((f) => f.text),
        ['m.py:1 imports `sys`, but line 6 imports it again before it is used, so the first import is dead.'],
        'a use inside a function keeps the first import alive',
      );
    } finally {
      rmSync(m.dir, { recursive: true, force: true });
    }
    const ran: boolean[] = [];
    await diffHygiene(r.dir, r.base, 'HEAD', { onImports: (ok) => ran.push(ok) });
    assert.deepEqual(ran, [true]);
  } finally {
    rmSync(r.dir, { recursive: true, force: true });
  }
});

test('diffHygiene without Python: the import checks are skipped and said to be; the pattern check still runs', async () => {
  const old = 'import sys\nif sys.version_info >= (3, 8):\n    from typing import Literal\nelse:\n    from typing_extensions import Literal\n';
  const r = await repoWith({ 'pkg/a.py': old, 'examples/demo.py': 'try:\n    from typing import Literal\nexcept ImportError:\n    from typing_extensions import Literal\n' });
  try {
    await r.change({ 'pkg/a.py': 'import os\nfrom typing import Literal\n' });
    const said: boolean[] = [];
    assert.deepEqual((await diffHygiene(r.dir, r.base, 'HEAD', { python: null, onImports: (ok) => said.push(ok) })).map((f) => f.text), ['examples/demo.py:4 still has `from typing_extensions import Literal`, which this change removed from pkg/a.py.']);
    assert.deepEqual(said, [false]);
  } finally {
    rmSync(r.dir, { recursive: true, force: true });
  }
});

test('diffHygiene: the pattern check sees every changed file, however many, and never Orchez’s own .team/ files', async () => {
  const many: Record<string, string> = {};
  for (let i = 0; i < 520; i++) many[`aa/f${String(i).padStart(3, '0')}.txt`] = 'one\n';
  const r = await repoWith({
    ...many,
    '.team/notes.py': 'from six import moves\n',
    'pkg/z.py': 'from typing_extensions import Self\n',
    'pkg/y.py': 'from typing_extensions import Self\n',
    'other/x.py': 'from six import moves\n',
  });
  try {
    const edited: Record<string, string> = {};
    for (const f of Object.keys(many)) edited[f] = 'two\n';
    // z.py sorts after 520 changed files: past the old cap of 500 paths.
    await r.change({ ...edited, 'pkg/z.py': 'from typing import Self\n', '.team/notes.py': 'x = 1\n' });
    assert.deepEqual(
      (await diffHygiene(r.dir, r.base, 'HEAD', { python: null })).map((f) => f.text),
      ['pkg/y.py:1 still has `from typing_extensions import Self`, which this change removed from pkg/z.py.'],
    );
  } finally {
    rmSync(r.dir, { recursive: true, force: true });
  }
});

test('diffHygiene: the pattern check reads a plain diff whatever the person’s git config says', async () => {
  const r = await repoWith({ 'pkg/z.py': 'from typing_extensions import Self\n', 'pkg/y.py': 'from typing_extensions import Self\n', '.team/notes.py': 'from six import moves\n', 'other/x.py': 'from six import moves\n' });
  try {
    // Repository config stands in for ~/.gitconfig: an external diff tool, colour, other prefixes.
    for (const [k, v] of [['diff.external', 'sh -c "echo not a diff"'], ['color.ui', 'always'], ['color.diff', 'always'], ['color.grep', 'always'], ['diff.srcPrefix', 'old/'], ['diff.dstPrefix', 'new/'], ['diff.noprefix', 'false'], ['grep.column', 'true'], ['grep.fullName', 'false'], ['diff.renames', 'false']]) await git(r.dir, ['config', k, v]);
    await r.change({ 'pkg/z.py': 'from typing import Self\n', '.team/notes.py': 'x = 1\n' });
    const said: boolean[] = [];
    assert.deepEqual(
      (await diffHygiene(r.dir, r.base, 'HEAD', { python: null, onPatterns: (ok) => said.push(ok) })).map((f) => f.text),
      ['pkg/y.py:1 still has `from typing_extensions import Self`, which this change removed from pkg/z.py.'],
    );
    assert.deepEqual(said, [true]);
  } finally {
    rmSync(r.dir, { recursive: true, force: true });
  }
});

test('diffHygiene: an import moved into a new file is not a leftover; a new file on the old pattern is one', async () => {
  const r = await repoWith({
    'pkg/old.py': 'from helpers import thing\n\ndef f():\n    return thing()\n',
    'pkg/a.py': 'from typing_extensions import Self\n\nclass A:\n    def me(self) -> Self:\n        return self\n',
    'pkg/y.py': 'from typing_extensions import Self\n',
  });
  try {
    await r.change({
      // A refactor: f and its import move to a new file; old.py no longer uses `thing`.
      'pkg/old.py': 'x = 1\n',
      'pkg/new.py': 'from helpers import thing\n\ndef f():\n    return thing()\n',
      // A migration: a.py still uses Self, from typing now; a new file is written on the old import.
      'pkg/a.py': 'from typing import Self\n\nclass A:\n    def me(self) -> Self:\n        return self\n',
      'pkg/b.py': 'from typing_extensions import Self\n',
    });
    assert.deepEqual((await diffHygiene(r.dir, r.base, 'HEAD', { python: null })).map((f) => f.text), [
      'pkg/b.py:1 still has `from typing_extensions import Self`, which this change removed from pkg/a.py.',
      'pkg/y.py:1 still has `from typing_extensions import Self`, which this change removed from pkg/a.py.',
    ]);
  } finally {
    rmSync(r.dir, { recursive: true, force: true });
  }
});

test('diffHygiene: deleted files and type changes remove no pattern; a renamed and edited file does', async () => {
  const body = Array.from({ length: 30 }, (_, i) => `def f${i}():\n    return ${i}\n`).join('');
  const r = await repoWith({
    'bin/tool': 'from six import moves\n',
    'bin/other': 'from six import moves\n',
    '.team/notes': 'from six import moves\n',
    'bin/link': 'from six import moves\n',
    'pkg/a.py': `from typing_extensions import Self\n${body}`,
    'pkg/y.py': 'from typing_extensions import Self\n',
  });
  try {
    await r.change({ 'bin/tool': null, '.team/notes': null });
    if (process.platform !== 'win32') {
      rmSync(join(r.dir, 'bin/link'));
      symlinkSync('other', join(r.dir, 'bin/link'));
    }
    await git(r.dir, ['mv', 'pkg/a.py', 'pkg/b.py']);
    await r.change({ 'pkg/b.py': `from typing import Self\n${body}` });
    assert.deepEqual((await diffHygiene(r.dir, r.base, 'HEAD', { python: null })).map((f) => f.text), ['pkg/y.py:1 still has `from typing_extensions import Self`, which this change removed from pkg/b.py.']);
  } finally {
    rmSync(r.dir, { recursive: true, force: true });
  }
});

test('diffHygiene: file names with spaces, accents, quotes or tabs, and an added line that looks like a header, are read right', async () => {
  const body = 'x = 1\n'.repeat(5);
  const odd = process.platform === 'win32' ? null : 'pkg/q"t\tx.py';
  const r = await repoWith({
    'pkg/my mod.py': 'from typing_extensions import Self\n',
    'pkg/café.py': 'from mock import patch\n',
    'pkg/a.py': `${body}from pipes import quote\n`,
    ...(odd ? { [odd]: 'from six import moves\n' } : {}),
    'other/y.py': 'from typing_extensions import Self\nfrom mock import patch\nfrom pipes import quote\nfrom six import moves\n',
  });
  try {
    // In a.py, a new first line "++ x" shows in the diff as "+++ x"; the removal comes in a later hunk.
    await r.change({ 'pkg/my mod.py': 'x = 1\n', 'pkg/café.py': 'x = 1\n', 'pkg/a.py': `++ x\n${body}x = 2\n`, ...(odd ? { [odd]: 'x = 1\n' } : {}) });
    const found = (await diffHygiene(r.dir, r.base, 'HEAD', { python: null })).map((f) => f.text).sort();
    assert.deepEqual(
      found,
      [
        'other/y.py:1 still has `from typing_extensions import Self`, which this change removed from pkg/my mod.py.',
        'other/y.py:2 still has `from mock import patch`, which this change removed from pkg/café.py.',
        'other/y.py:3 still has `from pipes import quote`, which this change removed from pkg/a.py.',
        ...(odd ? ['other/y.py:4 still has `from six import moves`, which this change removed from pkg/q"t\tx.py.'] : []),
      ].sort(),
    );
  } finally {
    rmSync(r.dir, { recursive: true, force: true });
  }
});

test('diffHygiene: a file moved with git mv is not one the change adds, so it hides no leftover; renames are found however many there are', async () => {
  const old = 'from distutils.version import LooseVersion\n\nV = LooseVersion("1")\n';
  const r = await repoWith({ 'pkg/a.py': old, 'pkg/c.py': `${old}# c\n`, 'pkg/y.py': `${old}# y\n` });
  try {
    // a.py moves off the old import (LooseVersion goes with it); c.py is only moved.
    await git(r.dir, ['mv', 'pkg/c.py', 'pkg/d.py']);
    await r.change({ 'pkg/a.py': 'from packaging.version import Version\n\nV = Version("1")\n' });
    assert.deepEqual((await diffHygiene(r.dir, r.base, 'HEAD', { python: null })).map((f) => f.text), [
      'pkg/d.py:1 still has `from distutils.version import LooseVersion`, which this change removed from pkg/a.py.',
      'pkg/y.py:1 still has `from distutils.version import LooseVersion`, which this change removed from pkg/a.py.',
    ]);
  } finally {
    rmSync(r.dir, { recursive: true, force: true });
  }
  // diff.renameLimit set low: git would give up on renames and show them as deleted and added.
  const body = Array.from({ length: 30 }, (_, i) => `def f${i}():\n    return ${i}\n`).join('');
  const m = await repoWith({ 'pkg/a.py': `from typing_extensions import Self\n${body}`, 'pkg/e.py': `from six import moves\n${body}x = 1\n`, 'pkg/y.py': 'from typing_extensions import Self\nfrom six import moves\n' });
  try {
    await git(m.dir, ['config', 'diff.renameLimit', '1']);
    await git(m.dir, ['mv', 'pkg/a.py', 'pkg/b.py']);
    await git(m.dir, ['mv', 'pkg/e.py', 'pkg/f.py']);
    await m.change({ 'pkg/b.py': `from typing import Self\n${body}`, 'pkg/f.py': `import os\n${body}x = 1\n` });
    assert.deepEqual((await diffHygiene(m.dir, m.base, 'HEAD', { python: null })).map((f) => f.text).sort(), [
      'pkg/y.py:1 still has `from typing_extensions import Self`, which this change removed from pkg/b.py.',
      'pkg/y.py:2 still has `from six import moves`, which this change removed from pkg/f.py.',
    ]);
  } finally {
    rmSync(m.dir, { recursive: true, force: true });
  }
});

test('diffHygiene: a moved file is neither a new binary file nor new code; a moved and edited file is compared with where it came from', async (t) => {
  if (!(await hygienePython())) return t.skip('no working Python 3 on this machine');
  const r = await repoWith({ 'logo.png': 'PNG\0\0binary', 'old.py': 'import os\n\nprint(1)\n', 'm.py': 'import os\n\nprint(os.sep)\n' });
  try {
    mkdirSync(join(r.dir, 'assets'), { recursive: true });
    await git(r.dir, ['mv', 'logo.png', 'assets/logo.png']);
    await git(r.dir, ['mv', 'old.py', 'new.py']);
    await git(r.dir, ['mv', 'm.py', 'n.py']);
    await r.change({ 'n.py': 'import os\nimport sys\n\nprint(os.sep)\n' });
    assert.deepEqual((await diffHygiene(r.dir, r.base, 'HEAD')).map((f) => f.text), ['n.py:2 imports `sys` but never uses it.']);
  } finally {
    rmSync(r.dir, { recursive: true, force: true });
  }
});

test('diffHygiene: a git grep that fails is a check that didn’t run; a path with a line break is read right', async () => {
  const r = await repoWith({ 'pkg/z.py': 'from typing_extensions import Self\n', 'pkg/y.py': 'from typing_extensions import Self\n# only in y\n' });
  try {
    await r.change({ 'pkg/z.py': 'from typing import Self\n' });
    // y.py's contents are gone from the repository: the diff doesn't need them, git grep does.
    const blob = (await git(r.dir, ['rev-parse', 'HEAD:pkg/y.py'])).stdout.trim();
    rmSync(join(r.dir, '.git', 'objects', blob.slice(0, 2), blob.slice(2)));
    const said: boolean[] = [];
    assert.deepEqual(await diffHygiene(r.dir, r.base, 'HEAD', { python: null, onPatterns: (ok) => said.push(ok) }), []);
    assert.deepEqual(said, [false]);
  } finally {
    rmSync(r.dir, { recursive: true, force: true });
  }
  if (process.platform === 'win32') return; // no line breaks in Windows file names
  const n = await repoWith({ 'pkg/z.py': 'from typing_extensions import Self\n', 'pkg/n\nl.py': 'from typing_extensions import Self\n' });
  try {
    await n.change({ 'pkg/z.py': 'from typing import Self\n' });
    assert.deepEqual((await diffHygiene(n.dir, n.base, 'HEAD', { python: null })).map((f) => f.text), ['pkg/n\nl.py:1 still has `from typing_extensions import Self`, which this change removed from pkg/z.py.']);
  } finally {
    rmSync(n.dir, { recursive: true, force: true });
  }
});

test('importedNames: TypeScript type imports give the names, not "type"', () => {
  assert.deepEqual(importedNames("import type T from 'x';"), ['T']);
  assert.deepEqual(importedNames("import type { T, U as V } from 'x';"), ['T', 'V']);
  assert.deepEqual(importedNames("import { type T, U } from 'x';"), ['T', 'U']);
  // A default import or a name that is itself called type.
  assert.deepEqual(importedNames("import type from 'x';"), ['type']);
  assert.deepEqual(importedNames("import { type, U } from 'x';"), ['type', 'U']);
});

test('diffHygiene: names from a Python import over several lines, a type import and a comment decide whether an import moved', async () => {
  const r = await repoWith({
    'pkg/old.py': 'from helpers import (\n    thing,\n    other,\n)\n\nthing()\nother()\n',
    'pkg/y.py': 'from helpers import (\n    thing,\n)\n\nthing()\n',
    'src/old.ts': "import type { Opts } from './types';\nimport { helper } from './util';\nexport const f = (o: Opts) => helper(o);\n",
    'src/w.ts': "import type { Opts } from './types';\nimport { helper } from './util';\nexport const g = (o: Opts) => helper(o);\n",
  });
  try {
    await r.change({
      // A migration: old.py still uses thing and other, from somewhere else; a new file is on the old import.
      'pkg/old.py': 'from newhelpers import thing, other\n\nthing()\nother()\n',
      'pkg/new.py': 'from helpers import (\n    thing,\n)\n\nthing()\n',
      // A move: f goes to z.ts with its imports. old.ts says "type" and names helper only in a comment.
      'src/old.ts': '// helper moved to z.ts\nexport type X = number;\n',
      'src/z.ts': "import type { Opts } from './types';\nimport { helper } from './util';\nexport const f = (o: Opts) => helper(o);\n",
    });
    assert.deepEqual((await diffHygiene(r.dir, r.base, 'HEAD', { python: null })).map((f) => f.text), [
      'pkg/new.py:1 still has `from helpers import (`, which this change removed from pkg/old.py.',
      'pkg/y.py:1 still has `from helpers import (`, which this change removed from pkg/old.py.',
    ]);
  } finally {
    rmSync(r.dir, { recursive: true, force: true });
  }
});

test('secondLookBriefing: the leftover check finding nothing is never "none found"; it can miss cases', () => {
  for (const opts of [{}, { importsChecked: true }, { importsChecked: true, patternsChecked: true, strayChecked: true }]) {
    const brief = secondLookBriefing([], 'review', opts);
    assert.doesNotMatch(brief, /no file still on a pattern/);
    assert.match(brief, /Orchez’s leftover check flagged nothing; it can miss cases, so look for code still on the old pattern yourself\./);
  }
  // When it couldn't run, it says that instead.
  assert.doesNotMatch(secondLookBriefing([], 'review', { patternsChecked: false }), /flagged nothing/);
  assert.match(secondLookBriefing([], 'review', { importsChecked: true }), /Orchez found no unused or doubled imports and no stray cache or binary file\./);
});

test('runSecondLook: a look that fails part way counts for nothing', async () => {
  const r = await repoWith({ 'pkg/a.py': 'import os\n' });
  try {
    await r.change({ 'pkg/a.py': 'import os\nprint(os.sep)\n' });
    // The Python lookup throws after the binary-file list ran.
    const look = await runSecondLook(r.dir, r.base, 'HEAD', { pythons: { get: async () => { throw new Error('boom'); }, forget: () => {} } });
    assert.deepEqual(look, { findings: [], importsUnread: [], patternsChecked: false, strayChecked: false });
    assert.match(secondLookBriefing(look.findings, 'review', look), /Orchez couldn’t run its second look here/);
    const ok = await runSecondLook(r.dir, r.base, 'HEAD', { python: null });
    assert.deepEqual(ok, { findings: [], importsChecked: false, importsUnread: [], patternsChecked: true, strayChecked: true });
  } finally {
    rmSync(r.dir, { recursive: true, force: true });
  }
});

test('diffHygiene: a pattern check that couldn’t run is said to be, not "none found"', async () => {
  // A modified file whose -U0 diff is bigger than what git() reads (32 MB): the diff is cut short.
  const line = (p: string) => Array.from({ length: 300_000 }, (_, i) => `${p} ${String(i).padStart(100, '0')}`).join('\n');
  const r = await repoWith({ 'big.txt': line('a'), 'pkg/z.py': 'from typing_extensions import Self\n', 'pkg/y.py': 'from typing_extensions import Self\n' });
  try {
    await r.change({ 'big.txt': line('b'), 'pkg/z.py': 'from typing import Self\n' });
    const said: boolean[] = [];
    await diffHygiene(r.dir, r.base, 'HEAD', { python: null, onPatterns: (ok) => said.push(ok) });
    assert.deepEqual(said, [false]);
    const brief = secondLookBriefing([], 'review', { importsChecked: true, patternsChecked: false });
    assert.match(brief, /couldn’t look for files still on a pattern the change removed/);
    assert.doesNotMatch(brief, /no file still on a pattern/);
    // When git can't even list the change, nothing was looked at, and nothing is "none found".
    const look: string[] = [];
    await diffHygiene(r.dir, 'no-such-commit', 'HEAD', { python: null, onStray: (ok) => look.push(`stray ${ok}`), onPatterns: (ok) => look.push(`patterns ${ok}`), onImports: () => look.push('imports') });
    assert.deepEqual(look, ['stray false', 'patterns false']);
    const blind = secondLookBriefing([], 'review', { strayChecked: false, patternsChecked: false });
    assert.match(blind, /Orchez couldn’t run its second look here/);
    assert.doesNotMatch(blind, /found no|reads imports in Python files only/);
    // A change with no Python files: imports weren't looked at, so nothing is claimed about them.
    const noPy = secondLookBriefing([], 'check');
    assert.doesNotMatch(noPy, /no unused or doubled imports/);
    assert.match(noPy, /reads imports in Python files only/);
  } finally {
    rmSync(r.dir, { recursive: true, force: true });
  }
});

test('diffHygiene: a found Python that starts but fails is looked for again next time', { skip: process.platform === 'win32' && 'the stand-in Python is a shell script' }, async () => {
  const r = await repoWith({ 'a.py': 'x = 1\n' });
  const bin = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'oz-py-')));
  try {
    await r.change({ 'a.py': 'x = 2\n' });
    let probes = 0;
    const gone = fakePython(bin, 'gone', 'echo "pyenv: version 3.12 is not installed" >&2; exit 127');
    const pythons = pythonLookup(async () => {
      probes++;
      return { cmd: gone, args: [] };
    });
    const said: boolean[] = [];
    await diffHygiene(r.dir, r.base, 'HEAD', { pythons, onImports: (ok) => said.push(ok) });
    await pythons.get();
    assert.deepEqual(said, [false]);
    assert.equal(probes, 2, 'forgotten: the next look probes again');
  } finally {
    rmSync(r.dir, { recursive: true, force: true });
    rmSync(bin, { recursive: true, force: true });
  }
});

/** A stand-in Python (a POSIX shell script): records its arguments, reads stdin, then runs `body`. */
function fakePython(dir: string, name: string, body: string): string {
  const bin = join(dir, name);
  writeFileSync(bin, `#!/bin/sh\nprintf '%s\\0' "$@" > "${bin}.args"\ncat > "${bin}.stdin.$$"\n${body}\n`, { mode: 0o755 });
  return bin;
}

test('diffHygiene: Python imports count as checked only when Python really read them', { skip: process.platform === 'win32' && 'the stand-in Pythons are shell scripts' }, async () => {
  const r = await repoWith({ 'a.py': 'import os\nprint(os.sep)\n', 'b.py': 'x = 1\n' });
  const bin = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'oz-py-')));
  try {
    await r.change({ 'a.py': 'import os\nprint(1)\n', 'b.py': 'x = 2\n' });
    const run = async (python: string) => {
      const said: [boolean, string[]][] = [];
      const found = await diffHygiene(r.dir, r.base, 'HEAD', { python, onImports: (ok, unread) => said.push([ok, unread]) });
      return { said, found };
    };
    // A Python that fails, answers with something else, or can't be started checked nothing.
    for (const python of [fakePython(bin, 'fails', 'exit 1'), fakePython(bin, 'garbage', 'echo oops'), join(bin, 'missing')]) {
      const { said, found } = await run(python);
      assert.deepEqual(said, [[false, []]], python);
      assert.deepEqual(found, [], python);
    }
    // A file it couldn't parse (syntax newer than that Python) is unread, not clean.
    assert.deepEqual((await run(fakePython(bin, 'old', `echo '{"a.py": null, "b.py": []}'`))).said, [[true, ['a.py']]]);
    // Python gets only ASCII on stdin: Windows decodes a pipe with its ANSI code page, not UTF-8.
    await r.change({ 'b.py': 'x = "café あ 😀"\n' });
    await run(fakePython(bin, 'ascii', `echo '{}'`));
    // The new and the starting code go to two Pythons at once, each with its own stdin.
    const stdins = readdirSync(bin).filter((f) => f.startsWith('ascii.stdin.')).map((f) => readFileSync(join(bin, f)));
    assert.equal(stdins.length, 2);
    assert.ok(stdins.every((b) => b.length > 0 && b.every((x) => x < 0x80)), 'stdin is ASCII');
    assert.ok(stdins.some((b) => /caf\\u00e9 \\u3042 \\ud83d\\ude00/.test(b.toString())));
    // The script comes on stdin, so no argument has a line break (a .bat or .cmd launcher, such
    // as pyenv-win's, can't be given one).
    const args = readFileSync(join(bin, 'old.args'), 'utf8').split('\0').filter(Boolean);
    assert.ok(args.length > 0 && args.every((a) => !/[\r\n]/.test(a)), JSON.stringify(args));
    // -B, not PYTHONDONTWRITEBYTECODE: -I makes Python ignore PYTHON* variables.
    assert.ok(args.includes('-B') && args.includes('-I'), JSON.stringify(args));
    assert.match(secondLookBriefing([], 'review', { importsChecked: false }), /Python 3\.8 or newer is missing here, or it failed/);
    const brief = secondLookBriefing([], 'review', { importsChecked: true, importsUnread: ['a.py'] });
    assert.match(brief, /couldn’t read the imports in 1 changed Python file \(a\.py\)/);
    assert.doesNotMatch(brief, /found no unused or doubled imports,/);
    assert.match(secondLookBriefing([{ kind: 'leftover', file: 'x.py', line: 1, text: 'x' }], 'check', { importsChecked: true, importsUnread: ['a.py', 'b.py'] }), /- x[\s\S]*couldn’t read the imports in 2 changed Python files \(a\.py, b\.py\)/);
  } finally {
    rmSync(r.dir, { recursive: true, force: true });
    rmSync(bin, { recursive: true, force: true });
  }
});

test('diffHygiene: with a real Python, one file the script can’t handle is unread and the rest are still checked; a starting file it can’t parse hides no old findings', async (t) => {
  if (!(await hygienePython())) return t.skip('no working Python 3.8 or newer on this machine');
  const deep = `x = ${Array.from({ length: 3000 }, (_, i) => `a${i}`).join(' + ')}\n`;
  const r = await repoWith({ 'deep.py': 'x = 1\n', 'ok.py': 'x = 1\n', 'm.py': 'import os\nimport sys\ndef (:\n' });
  try {
    await r.change({ 'deep.py': deep, 'ok.py': 'import json\nx = 2\n', 'm.py': 'import os\nimport sys\n' });
    const said: [boolean, string[]][] = [];
    const found = await diffHygiene(r.dir, r.base, 'HEAD', { onImports: (ok, unread) => said.push([ok, unread]) });
    // m.py's starting version doesn't parse, so its two unused imports may be old: not the change's.
    assert.deepEqual(said, [[true, ['deep.py', 'm.py']]]);
    assert.deepEqual(found.map((f) => f.text), ['ok.py:1 imports `json` but never uses it.']);
  } finally {
    rmSync(r.dir, { recursive: true, force: true });
  }
});

test('diffHygiene: with a real Python, a changed file it can’t parse is unread, not clean', async (t) => {
  if (!(await hygienePython())) return t.skip('no working Python 3.8 or newer on this machine');
  const r = await repoWith({ 'ok.py': 'x = 1\n', 'bad.py': 'x = 1\n' });
  try {
    await r.change({ 'ok.py': 'x = 2\n', 'bad.py': 'def (:\n' });
    const said: [boolean, string[]][] = [];
    await diffHygiene(r.dir, r.base, 'HEAD', { onImports: (ok, unread) => said.push([ok, unread]) });
    assert.deepEqual(said, [[true, ['bad.py']]]);
  } finally {
    rmSync(r.dir, { recursive: true, force: true });
  }
});

// S0b-Q4-r3: a maker ran Black with BLACK_CACHE_DIR set from an empty variable, Black wrote its
// grammar and file caches into the worktree, and `add -A` put three .pickle files in the result.
// The blind review scored it 4/10 for that alone, and no note said so.
test('stray files: caches tools write are never committed, and a new binary file the change adds is a finding', async () => {
  const root = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'oz-stray-')));
  try {
    const ws = new Workspace(root);
    await ws.init('stray');
    ws.ensureExcludes(envExcludes({ envs: [], testCommand: 'python -m pytest' } as unknown as ProjectRef));
    await ws.syncFromMain('maker');
    const wt = ws.worktree('maker');
    const caches = ['Grammar3.8.20.final.0.pickle', 'PatternGrammar3.8.20.final.0.pickle', 'cache.-.88.1.0.0.0.1.0.0.e3b0c4.pickle', 'pkg/__pycache__/a.cpython-38.pyc', '.mypy_cache/3.8/x.json', '.pytest_cache/v/cache/nodeids', '.ruff_cache/0.1/x', '.hypothesis/examples/x', 'pkg/b.pyc'];
    for (const f of caches) {
      mkdirSync(join(wt, f, '..'), { recursive: true });
      writeFileSync(join(wt, f), 'x');
    }
    writeFileSync(join(wt, 'pkg', 'b.py'), 'B = 1\n');
    // A project's own pickles, even ones named a bit like Black's, are work.
    for (const f of ['data.pickle', 'GrammarX.pickle', 'tests/fixtures/cache.v1.pickle']) {
      mkdirSync(join(wt, f, '..'), { recursive: true });
      writeFileSync(join(wt, f), 'fixture');
    }
    await ws.commitAll('maker', 'work');
    const files = (await git(ws.repo, ['ls-tree', '-r', '--name-only', 'agents/maker'])).stdout.split('\n').filter(Boolean);
    assert.deepEqual(files.filter((f) => f !== 'GOAL.md').sort(), ['GrammarX.pickle', 'data.pickle', 'pkg/b.py', 'tests/fixtures/cache.v1.pickle'], 'only the work; a pickle that is not a tool cache stays');
    // Those caches can't decide what the next test run shows, so a maker's run in that folder still counts (lean runs).
    assert.deepEqual(await ws.ignoredExtras('maker', passiveLeftovers({ envs: [], testCommand: 'python -m pytest' } as unknown as ProjectRef)), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  // What gets in anyway (forced, or a tool Orchez doesn't know) is a finding for the review and a note.
  const r = await repoWith({ 'pkg/a.py': 'A = 1\n', 'logo.png': '\x89PNG\0old' });
  try {
    writeFileSync(join(r.dir, 'Grammar3.8.20.final.0.pickle'), Buffer.from([0x80, 4, 0x95, 0, 0, 0, 0x2e]));
    mkdirSync(join(r.dir, 'out'), { recursive: true });
    writeFileSync(join(r.dir, 'out', 'blob.bin'), Buffer.from([0, 1, 2, 3, 0, 255]));
    writeFileSync(join(r.dir, 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1]));
    await r.change({ 'pkg/a.py': 'A = 2\n', 'notes.txt': 'plain text\n' });
    const found = await diffHygiene(r.dir, r.base, 'HEAD', { python: null });
    assert.deepEqual(
      found.map((f) => [f.kind, f.file, f.text]),
      [
        ['stray-file', 'Grammar3.8.20.final.0.pickle', '`Grammar3.8.20.final.0.pickle` is a cache a tool wrote (Black’s grammar cache), not part of the work: delete it from the change.'],
        ['binary-file', 'out/blob.bin', '`out/blob.bin` is a new binary file in the change. If a command made it (a cache or build output), delete it; if the job needs it, say why in "concerns".'],
      ],
      'a changed binary file that was already there, and new text files, are not findings',
    );
    assert.match(secondLookBriefing(found, 'review'), /Black’s grammar cache/);
    // Caches come first and a long list says how many more there are.
    for (let i = 0; i < 5; i++) writeFileSync(join(r.dir, `a${i}.bin`), Buffer.from([0, i]));
    writeFileSync(join(r.dir, 'b.pyc'), Buffer.from([0, 9]));
    await r.change({});
    const many = await diffHygiene(r.dir, r.base, 'HEAD', { python: null });
    assert.deepEqual(many.map((f) => f.file), ['Grammar3.8.20.final.0.pickle', 'b.pyc', 'a0.bin', 'a1.bin']);
    assert.match(many[3].text, /\(And 4 more new cache or binary files\.\)$/);
  } finally {
    rmSync(r.dir, { recursive: true, force: true });
  }
});

test('the second look: reviews of code in a project get it, and what the final code still has is a note', async () => {
  const agent = new Scripted({ review: [], check: [] });
  const t = setup({ extra: [agent] });
  const p = await project();
  writeFileSync(join(p.dir, 'src', 'app.py'), 'import os\nprint("hi", os.sep)\n');
  await git(p.dir, ['add', '-A']);
  await git(p.dir, ['commit', '-q', '-m', 'uses os']);
  try {
    const run = await t.engine.createRun({ task: 'Add help to arguments', providerId: 'scripted', project: p.dir });
    await t.engine.start(run.id);
    await t.engine.waitForLoop(run.id);
    // The maker rewrote app.py as print("hello"): `import os` went with it. A change that leaves an
    // import unused is caught by the scripted maker writing one, so check the review's briefing instead.
    const review = agent.requests.find((r) => /## Your turn: REVIEW/.test(r.prompt))!;
    assert.match(review.prompt, /## A second look at maintainability/);
    const make = agent.requests.find((r) => /## Your turn: T1/.test(r.prompt))!;
    assert.doesNotMatch(make.prompt, /## A second look/, 'makers are not given it');
    const checked = t.store.eventsAfter(run.id, 0, 999).filter((e) => e.type === 'hygiene.checked').at(-1);
    assert.ok(checked);
    // The change touched app.py, so the end says whether its imports were checked.
    assert.equal(checked.data.importsChecked, (await hygienePython()) !== null);
    assert.deepEqual(checked.data.importsUnread, []);
    assert.equal(checked.data.patternsChecked, true);
  } finally {
    await t.cleanup();
    p.done();
  }
});

// ---------------------------------------------------------------------------
// Proven tests (the essence of S1): do the new tests fail on the unfixed code?

/** Stands in for Orchez's sandboxed pytest: a test asserting "hello" fails where src/app.py says "hi". */
const fakePytest: SuiteRunner = {
  async run(req) {
    const app = readFileSync(join(req.cwd, 'src', 'app.py'), 'utf8');
    const t = existsSync(join(req.cwd, 'tests', 'test_greeting.py')) ? readFileSync(join(req.cwd, 'tests', 'test_greeting.py'), 'utf8') : '';
    const asked = req.command.includes('tests/test_greeting.py');
    if (asked && /hello/.test(t) && !/hello/.test(app)) return { ok: false, output: 'FAILED tests/test_greeting.py::test_greeting - AssertionError\n1 failed in 0.01s\n', timedOut: false, ms: 5 };
    return { ok: true, output: `${asked ? 1 : 2} passed in 0.01s\n`, timedOut: false, ms: 5 };
  },
};

test('proven tests: Orchez runs the maker’s new tests on the starting code; a test that passes there too is a note', async () => {
  for (const [body, proven] of [
    ['import pathlib\n\ndef test_greeting():\n    assert "hello" in pathlib.Path("src/app.py").read_text()\n', true],
    ['def test_greeting():\n    assert True\n', false],
  ] as const) {
    const agent = new Scripted({ review: [], check: [] }, body);
    const home = mkdtempSync(join(tmpdir(), 'pg-test-'));
    const store = new Store(join(home, 'state.db'));
    const engine = new Engine({ store, providers: new ProviderRegistry([agent]), home, pollMs: 20, renderer: null, projectRoots: [tmpdir()], suiteRunner: fakePytest, provisionToolchain: null });
    const p = await project();
    try {
      const run = await engine.createRun({ task: 'Say hello', providerId: 'scripted', project: p.dir });
      assert.equal(run.project!.testCommand, 'python3 -m pytest');
      await engine.start(run.id);
      await engine.waitForLoop(run.id);
      const proof = store.eventsOfType(run.id, 'tests.proof')[0];
      assert.ok(proof, 'Orchez tried the new tests');
      assert.deepEqual(proof.data.files, ['tests/test_greeting.py']);
      assert.equal(proof.taskId, 'T1');
      const review = agent.requests.find((r) => /## Your turn: REVIEW/.test(r.prompt))!;
      assert.match(review.prompt, /## Do the new tests prove the change\?/);
      const notes = runReport(store, run.id).notes.filter((n) => n.kind === 'proof');
      if (proven) {
        assert.equal(proofState(proof.data as unknown as TestProof), 'proven');
        assert.match(review.prompt, /1 test failed there: tests\/test_greeting\.py::test_greeting\. Those catch what the change fixes\./);
        assert.deepEqual(notes, []);
      } else {
        assert.match(review.prompt, /All 1 passed there too, so none of them can tell the change from no change/);
        assert.deepEqual(notes.map((n) => n.text), ['None of the new or changed tests (tests/test_greeting.py) fail on the starting code, so none of them shows the change is needed.']);
      }
    } finally {
      await engine.shutdown();
      store.close();
      rmSync(home, { recursive: true, force: true });
      p.done();
    }
  }
});

// ---------------------------------------------------------------------------
// From the independent review

test('toolchains only for sandboxed turns of a provider that takes the PATH; a turn waits for them only so long', async () => {
  const write = (p: { dir: string }) => writeFileSync(join(p.dir, 'pyproject.toml'), '[project]\nname = "app"\nrequires-python = ">=3.12"\n');
  // A provider that ignores the PATH, and a run with shell access on: nothing is prepared.
  for (const [takesPath, allowShell] of [[false, false], [true, true]] as const) {
    const agent = new Scripted({ review: [], check: [] });
    agent.takesPath = takesPath;
    let asked = 0;
    const home = mkdtempSync(join(tmpdir(), 'pg-test-'));
    const store = new Store(join(home, 'state.db'));
    const engine = new Engine({ store, providers: new ProviderRegistry([agent]), home, pollMs: 20, renderer: null, projectRoots: [tmpdir()], provisionToolchain: async () => (asked++, { bin: null, readPaths: [], pythons: [], tools: [], srcLayout: false, notes: [], ms: 0 }) });
    const p = await project();
    write(p);
    await git(p.dir, ['add', '-A']);
    await git(p.dir, ['commit', '-q', '-m', 'py']);
    try {
      const run = await engine.createRun({ task: 'Say hello', providerId: 'scripted', project: p.dir, settings: { allowShell } });
      assert.equal(asked, 0, `takesPath ${takesPath}, allowShell ${allowShell}`);
      assert.doesNotMatch(agent.requests[0].prompt, /Orchez is preparing Python/);
      void run;
    } finally {
      await engine.shutdown();
      store.close();
      rmSync(home, { recursive: true, force: true });
      p.done();
    }
  }
  // A toolchain that never finishes: the turn goes on after the wait, without it.
  const agent = new Scripted({ review: [], check: [] });
  const home = mkdtempSync(join(tmpdir(), 'pg-test-'));
  const store = new Store(join(home, 'state.db'));
  const engine = new Engine({ store, providers: new ProviderRegistry([agent]), home, pollMs: 20, renderer: null, projectRoots: [tmpdir()], provisionToolchain: (_spec, o) => new Promise((res) => o.signal.addEventListener('abort', () => res({ bin: null, readPaths: [], pythons: [], tools: [], srcLayout: false, notes: [], ms: 0 }))), toolchainWaitMs: 100 });
  const p = await project();
  write(p);
  await git(p.dir, ['add', '-A']);
  await git(p.dir, ['commit', '-q', '-m', 'py']);
  try {
    const run = await engine.createRun({ task: 'Say hello', providerId: 'scripted', project: p.dir });
    await engine.start(run.id);
    await engine.waitForLoop(run.id);
    assert.equal(store.getRun(run.id)!.status, 'done');
    const make = agent.requests.find((r) => /## Your turn: T1/.test(r.prompt))!;
    assert.equal(make.path, undefined);
  } finally {
    await engine.shutdown();
    store.close();
    rmSync(home, { recursive: true, force: true });
    p.done();
  }
});

test('toolchainSpec: dependency-group includes are not packages, Poetry ~3.8 is one minor, and pytest and checkers stay at the project venv’s versions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'oz-tc-'));
  try {
    writeFileSync(join(dir, 'pyproject.toml'), '[project]\nname = "x"\nrequires-python = ">=3.10"\n[dependency-groups]\ntest = ["pytest-timeout"]\ndev = [{include-group = "test"}, "mypy", "docs"]\n[tool.mypy]\nstrict = true\n');
    const spec = toolchainSpec(dir, { ceilings: { pytest: '8.4.2', mypy: '1.11.0' } })!;
    assert.ok(!spec.packages.includes('test'), spec.packages.join(' '));
    assert.ok(spec.packages.includes('pytest<=8.4.2'));
    assert.deepEqual(spec.tools, ['mypy<=1.11.0']);
    // The venv the test command runs with, when it is on PATH and not in the project.
    const venv = join(dir, 'venv');
    mkdirSync(join(venv, 'lib', 'python3.12', 'site-packages', 'pytest-8.4.2.dist-info'), { recursive: true });
    writeFileSync(join(venv, 'pyvenv.cfg'), 'home = /usr/bin\n');
    assert.equal(pathVenv({ VIRTUAL_ENV: venv, PATH: '' }), venv);
    assert.deepEqual(installedVersions(venv), { pytest: '8.4.2' });
    writeFileSync(join(dir, 'pyproject.toml'), '[project]\nname = "x"\nrequires-python = ">=3.10"\n[dependency-groups]\ntyping = ["pyright", "pytest-xdist"]\n');
    assert.deepEqual(toolchainSpec(dir)!.packages, ['pytest-xdist', 'pytest'], 'pyright is no test package');
    writeFileSync(join(dir, 'pyproject.toml'), '[tool.poetry]\nname = "x"\n[tool.poetry.dependencies]\npython = "~3.9"\n');
    assert.deepEqual(toolchainSpec(dir)!.pythons, ['3.9']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a toolchain lock left by a process that is gone is taken over; an abort gives no lock', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oz-lock-'));
  try {
    const at = join(dir, 'env.lock');
    mkdirSync(at);
    writeFileSync(join(at, 'pid'), '999999');
    const unlock = await lockDir(at);
    assert.ok(unlock, 'the dead holder’s lock is stale');
    assert.equal(readFileSync(join(at, 'pid'), 'utf8'), String(process.pid));
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50);
    assert.equal(await lockDir(at, ac.signal), null, 'held by this live process: an abort gives up');
    unlock!();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('proofState: tests that can only error on the starting code prove nothing', () => {
  const base = { files: ['tests/test_a.py'], commit: 'c', failing: [], ms: 1, at: 1 };
  assert.equal(proofState({ ...base, counts: { passed: 0, failed: 0, errors: 1, skipped: 0 }, failing: ['tests/test_a.py'] }), 'unknown');
  assert.equal(proofState({ ...base, counts: { passed: 3, failed: 0, errors: 1, skipped: 0 } }), 'unknown');
  assert.equal(proofState({ ...base, counts: { passed: 3, failed: 1, errors: 0, skipped: 0 } }), 'proven');
  assert.equal(proofState({ ...base, counts: { passed: 3, failed: 0, errors: 0, skipped: 0 } }), 'unproven');
});

test('proven tests: a test that only fails on an older Python is tried on the oldest one Orchez prepared, and a file that can’t be collected doesn’t hide the rest', { skip: process.platform === 'win32' && 'proof runs in the macOS suite sandbox, and toolchains are off on Windows' }, async () => {
  const seen: { command: string; allowRead: string[] }[] = [];
  const runner: SuiteRunner = {
    async run(req) {
      seen.push({ command: req.command, allowRead: req.allowRead });
      const old = req.command.startsWith('/tc/bin/python3.8 ');
      if (req.command.includes('tests/test_greeting.py')) return old ? { ok: false, output: 'FAILED tests/test_greeting.py::test_greeting - ImportError\n1 failed in 0.01s\n', timedOut: false, ms: 5 } : { ok: true, output: '1 passed in 0.01s\n', timedOut: false, ms: 5 };
      return { ok: true, output: '2 passed in 0.01s\n', timedOut: false, ms: 5 };
    },
  };
  const agent = new Scripted({ review: [], check: [] }, 'def test_greeting():\n    assert True\n');
  const home = mkdtempSync(join(tmpdir(), 'pg-test-'));
  const store = new Store(join(home, 'state.db'));
  const engine = new Engine({ store, providers: new ProviderRegistry([agent]), home, pollMs: 20, renderer: null, projectRoots: [tmpdir()], suiteRunner: runner, provisionToolchain: async () => ({ bin: '/tc/bin', readPaths: ['/tc'], pythons: [{ version: '3.8', packages: true }, { version: '3.12', packages: true }], tools: [], srcLayout: false, notes: [], ms: 1 }) });
  const p = await project();
  writeFileSync(join(p.dir, 'pyproject.toml'), '[project]\nname = "app"\nrequires-python = ">=3.8"\n');
  await git(p.dir, ['add', '-A']);
  await git(p.dir, ['commit', '-q', '-m', 'py']);
  try {
    const run = await engine.createRun({ task: 'Say hello', providerId: 'scripted', project: p.dir });
    await engine.start(run.id);
    await engine.waitForLoop(run.id);
    const tries = seen.filter((s) => s.command.includes('tests/test_greeting.py'));
    assert.equal(tries.length, 2);
    assert.match(tries[0].command, /^python3 -m pytest -p no:cacheprovider --continue-on-collection-errors /);
    assert.match(tries[1].command, /^\/tc\/bin\/python3\.8 -m pytest /);
    assert.ok(tries[1].allowRead.includes('/tc'));
    const proof = store.eventsOfType(run.id, 'tests.proof')[0].data as unknown as TestProof;
    assert.equal(proofState(proof), 'proven');
    assert.equal(proof.python, '3.8');
    const review = agent.requests.find((r) => /## Your turn: REVIEW/.test(r.prompt))!;
    assert.match(review.prompt, /1 test failed there on Python 3\.8 \(they pass on the project's own Python/);
    assert.deepEqual(runReport(store, run.id).notes.filter((n) => n.kind === 'proof'), []);
  } finally {
    await engine.shutdown();
    store.close();
    rmSync(home, { recursive: true, force: true });
    p.done();
  }
});

test('secondLookBriefing: when Python imports couldn’t be read, the briefing says so instead of "none found"', () => {
  const none = secondLookBriefing([], 'review', { importsChecked: false });
  assert.match(none, /couldn’t check Python imports here/);
  assert.doesNotMatch(none, /found no unused or doubled imports/);
  assert.match(secondLookBriefing([], 'review', { importsChecked: true }), /found no unused or doubled imports/);
  assert.match(secondLookBriefing([{ kind: 'leftover', file: 'a.py', line: 1, text: 'x' }], 'check', { importsChecked: false }), /- x[\s\S]*couldn’t check Python imports here/);
});

test('hygienePython: a real Python 3.8 or newer that runs, found once', async (t) => {
  const py = await hygienePython();
  if (!py) return t.skip('no working Python 3.8 or newer on this machine');
  assert.equal(await hygienePython(), await hygienePython(), 'cached');
  // What it found really runs (a Store placeholder under WindowsApps prints nothing; a real Python there is fine).
  const r = await runProcess({ cmd: py.cmd, args: [...py.args, '-I', '-S', '-c', 'import sys; print("%d.%d" % sys.version_info[:2])'], timeoutMs: 15_000 });
  const v = /^3\.(\d+)$/.exec(r.stdout.trim());
  assert.ok(r.code === 0 && v && Number(v[1]) >= 8, `${py.cmd}: ${r.stdout}${r.stderr}`);
});

test('findPython: the newest Python 3.8 or newer; Windows tries the py launcher and python before python3', async () => {
  const versions: Record<string, string> = {};
  const ran: string[] = [];
  const deps = {
    which: (cmd: string) => (cmd in versions ? `/bin/${cmd}` : null),
    run: async (o: { cmd: string; args: string[] }) => {
      ran.push([o.cmd, ...o.args.slice(0, o.args.indexOf('-I'))].join(' '));
      const v = versions[o.cmd.slice(5)];
      return { code: v ? 0 : 1, stdout: v ? `${v}\n` : '', stderr: '', aborted: false, ended: false };
    },
  };
  // POSIX: a versioned python3.9 comes before a plain python3 (which may be 3.7).
  Object.assign(versions, { python3: '3.7', 'python3.9': '3.9' });
  assert.deepEqual(await findPython('linux', deps), { cmd: '/bin/python3.9', args: [] });
  for (const k of Object.keys(versions)) delete versions[k];
  ran.length = 0;
  // POSIX: a python3.13 next to an older python3 (macOS's Command Line Tools have 3.9) wins.
  Object.assign(versions, { python3: '3.9', 'python3.13': '3.13' });
  assert.deepEqual(await findPython('darwin', deps), { cmd: '/bin/python3.13', args: [] });
  assert.deepEqual(ran, ['/bin/python3.13']);
  // A Python 3.7 or older can't run the check right (string constants were ast.Str): not used.
  for (const k of Object.keys(versions)) delete versions[k];
  Object.assign(versions, { python3: '3.7' });
  assert.equal(await findPython('linux', deps), null);
  // Windows: the py launcher first, then python; a 3.7 launcher is passed over.
  for (const k of Object.keys(versions)) delete versions[k];
  ran.length = 0;
  Object.assign(versions, { py: '3.7', python: '3.12', python3: '3.13' });
  assert.deepEqual(await findPython('win32', deps), { cmd: '/bin/python', args: [] });
  assert.deepEqual(ran, ['/bin/py -3', '/bin/python']);
});

test('pythonLookup: a hit is kept; a miss for five minutes or until PATH changes; one that stopped working is looked for again', async () => {
  let calls = 0;
  let answer: { cmd: string; args: string[] } | null = null;
  let now = 0;
  let path = 'A';
  const lookup = pythonLookup(
    async () => {
      calls++;
      return answer;
    },
    { now: () => now, key: () => path },
  );
  assert.equal(await lookup.get(), null);
  assert.equal(await lookup.get(), null);
  assert.equal(calls, 1, 'a miss is kept for a while: no probing on every turn');
  now = 5 * 60_000 + 1;
  answer = { cmd: 'python3', args: [] };
  assert.deepEqual(await lookup.get(), answer, 'after five minutes, Python installed since is found');
  assert.equal(calls, 2);
  await Promise.all([lookup.get(), lookup.get()]);
  assert.equal(calls, 2, 'a hit is kept');
  lookup.forget();
  answer = null;
  assert.equal(await lookup.get(), null);
  assert.equal(calls, 3, 'forgotten when it stopped working');
  path = 'B';
  answer = { cmd: 'python3', args: [] };
  assert.deepEqual(await lookup.get(), answer, 'a new PATH is looked at again at once');
  assert.equal(calls, 4);
});

test('pythonEnv: Windows keeps what its launchers and shims need, under the names they have', () => {
  const env = pythonEnv('win32', { Path: 'C:\\py', SystemRoot: 'C:\\Windows', ComSpec: 'C:\\Windows\\cmd.exe', PATHEXT: '.EXE;.BAT', LOCALAPPDATA: 'L', APPDATA: 'A', USERPROFILE: 'U', TEMP: 'T', TMP: 'T', PYENV: 'P', SECRET_TOKEN: 'x' });
  for (const k of ['SystemRoot', 'ComSpec', 'PATHEXT', 'LOCALAPPDATA', 'APPDATA', 'USERPROFILE', 'TEMP', 'TMP', 'PYENV']) assert.ok(env[k], k);
  assert.equal(env.PATH ?? env.Path, 'C:\\py');
  assert.equal(env.SECRET_TOKEN, undefined);
  assert.equal(Object.keys(env).filter((k) => k.toUpperCase() === 'SYSTEMROOT').length, 1, 'one SystemRoot, not two spellings');
  const posix = pythonEnv('linux', { PATH: '/usr/bin', HOME: '/home/a', PYENV_ROOT: '/home/a/.pyenv', SECRET_TOKEN: 'x', LOCALAPPDATA: 'L' });
  assert.deepEqual([posix.PATH, posix.HOME, posix.PYENV_ROOT, posix.SECRET_TOKEN, posix.LOCALAPPDATA], ['/usr/bin', '/home/a', '/home/a/.pyenv', undefined, undefined]);
});
