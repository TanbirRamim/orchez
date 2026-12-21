import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ClaudeCliProvider, MAX_CRITERIA, PLANNER_MARKER, git, normalizePlan, parseAcceptance, parseReport, runReport, type CodeAccess, type Provider, type ProviderRequest } from '../src/index.ts';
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
  // A turn limit far longer than the test: the turn has to end because the agent answered.
  const t = setup({ extra: [new ClaudeCliProvider(FAKE, 120_000, () => false, 200)] });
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
  assert.deepEqual(plan.acceptance!.slice(0, 2), ['Arguments show their help text', 'A deprecated argument without help still shows (DEPRECATED)']);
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
  readonly requests: ProviderRequest[] = [];
  constructor(private ticks: { review: unknown; check: unknown }) {}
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
        acceptance: ['Arguments show their help text', 'A deprecated argument without help still shows (DEPRECATED)'],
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
      return { text: `<report>${JSON.stringify({ status: 'done', summary: 'Checked.', verified: { method: 'executed', how: 'ran the cli' }, acceptance: this.ticks.check })}</report>`, commandsRun: 1 };
    }
    writeFileSync(join(req.cwd!, 'src', 'app.py'), 'print("hello")\n');
    writeFileSync(join(req.cwd!, 'tests', 'test_greeting.py'), 'def test_greeting():\n    assert True\n');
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
      { id: 'A1', text: 'Arguments show their help text' },
      { id: 'A2', text: 'A deprecated argument without help still shows (DEPRECATED)' },
    ]);
    assert.match(agent.requests[0].prompt, /"the same way as"/);
    assert.match(agent.requests[0].prompt, /"acceptance": \[/);
    await t.engine.start(run.id);
    await t.engine.waitForLoop(run.id);
    const done = t.store.getRun(run.id)!;
    assert.equal(done.status, 'done', done.statusNote ?? '');

    const make = agent.requests.find((r) => /## Your turn: T1/.test(r.prompt))!;
    assert.match(make.prompt, /## Acceptance criteria for the whole job\n- A1: Arguments show their help text\n- A2: A deprecated/);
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
    assert.equal(done.notes, report.notes.length);
    assert.ok(done.notes! >= 1, 'Done, with notes');
  } finally {
    await t.cleanup();
    p.done();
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
    const t = setup({ extra: [agent] });
    const p = await project();
    try {
      const run = await t.engine.createRun({ task: 'Add help to arguments', providerId: 'scripted', project: p.dir });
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
