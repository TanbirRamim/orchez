import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AgyCliProvider,
  CodexCliProvider,
  ProviderError,
  defaultRegistry,
  explainAgyError,
  explainCodexError,
  type ProviderActivity,
  type ProviderRequest,
} from '../src/index.ts';
import { setup } from './helpers.ts';

// The fake `codex` and `agy` live here and are found through PATH, like the real ones.
// Their transcripts (fixtures/cli/*.json) cite the docs each one is copied from.
const BIN = fileURLToPath(new URL('./fixtures/cli-bin', import.meta.url));
process.env.PATH = `${BIN}${delimiter}${process.env.PATH}`;
delete process.env.ORCHEZ_CODEX_BIN;
delete process.env.ORCHEZ_AGY_BIN;

type Call = { cli: string; args: string[]; cwd: string; workdir: string; stdin?: string; prompt?: string; stdinBytes?: number; env: Record<string, string | null> };

/** Run `fn` with env overrides and a fresh call log and worktree; everything is undone afterwards. */
async function withFake<T>(env: Record<string, string>, fn: (ctx: { dir: string; calls: () => Call[]; pidFile: string }) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'orchez-cli-test-'));
  const log = join(dir, '.calls.jsonl');
  const pidFile = join(dir, '.child.pid');
  const all = { FAKE_CLI_LOG: log, FAKE_CLI_PIDFILE: pidFile, ...env };
  const saved = Object.fromEntries(Object.keys(all).map((k) => [k, process.env[k]]));
  Object.assign(process.env, all);
  try {
    return await fn({
      dir,
      pidFile,
      calls: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as Call) : []),
    });
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

const req = (over: Partial<ProviderRequest> = {}): ProviderRequest => ({ system: 'JOB CARD', prompt: 'BRIEFING', ...over });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Stop the run once the fake CLI has started its grandchild, not after a fixed delay:
 * on a busy machine 300 ms can pass before the pid file is written, and the test then
 * checks a grandchild that was never started.
 */
function abortOnceStarted(ac: AbortController, pidFile: string) {
  const started = Date.now();
  const tick = () => (existsSync(pidFile) || Date.now() - started > 5000 ? ac.abort() : setTimeout(tick, 20));
  setTimeout(tick, 20);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Is any process left in the process group led by `pgid`? */
function groupAlive(pgid: number): boolean {
  if (process.platform === 'win32') return false; // no process groups; the tree check is assertChildGone
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** The grandchild must be gone shortly after the CLI was stopped: the whole process group is killed. */
async function assertChildGone(pidFile: string) {
  assert.ok(existsSync(pidFile), 'the fake CLI should have started a grandchild');
  const pid = Number(readFileSync(pidFile, 'utf8'));
  for (let i = 0; i < 40 && alive(pid); i++) await sleep(50);
  const still = alive(pid);
  if (still) process.kill(pid, 'SIGKILL'); // don't leak it from a failing test
  assert.equal(still, false, 'a process the CLI started survived the stop');
}

const isProviderError = (re: RegExp, retryable?: boolean) => (e: unknown) => {
  assert.ok(e instanceof ProviderError, `expected a ProviderError, got ${String(e)}`);
  assert.match(e.message, re);
  if (retryable !== undefined) assert.equal(e.retryable, retryable, `retryable for: ${e.message}`);
  return true;
};

// ---------------------------------------------------------------- Codex

test('codex: a turn runs `codex exec --json` in the worktree with the sandbox on and no API key', async () => {
  await withFake({ CODEX_API_KEY: 'sk-codex-should-not-leak', OPENAI_API_KEY: 'sk-openai-should-not-leak', OPENAI_BASE_URL: 'http://elsewhere' }, async ({ dir, calls }) => {
    const acts: ProviderActivity[] = [];
    const res = await new CodexCliProvider().run(req({ cwd: dir, onActivity: (a) => acts.push(a) }));
    assert.match(res.text, /^Wrote hello.txt.\n<report>/);
    assert.equal(res.usage?.inputTokens, 24763);
    assert.equal(res.usage?.outputTokens, 122);
    assert.equal(res.usage?.steps, 2);
    assert.ok(existsSync(join(dir, 'hello.txt')));

    const [call] = calls();
    assert.equal(call.args[0], 'exec');
    for (const flag of ['--json', '--ephemeral', '--skip-git-repo-check', '--ignore-user-config']) assert.ok(call.args.includes(flag), flag);
    assert.equal(call.args[call.args.indexOf('--sandbox') + 1], 'workspace-write');
    assert.equal(call.args[call.args.indexOf('-C') + 1], dir);
    assert.ok(call.args.includes('approval_policy="never"'));
    assert.ok(call.args.includes('features.shell_tool=false'), 'no shell unless the run allows it');
    assert.equal(call.args.at(-1), '-', 'the prompt goes over stdin');
    for (const bad of ['--yolo', '--dangerously-bypass-approvals-and-sandbox', '--full-auto', 'danger-full-access', '--with-api-key']) assert.ok(!call.args.includes(bad), bad);
    assert.match(call.stdin!, /^JOB CARD\n\n---\n\nBRIEFING\n$/);
    for (const k of ['CODEX_API_KEY', 'OPENAI_API_KEY', 'OPENAI_BASE_URL'] as const) assert.equal(call.env[k], null, k);

    assert.ok(acts.some((a) => a.kind === 'status' && a.summary === 'Codex started'));
    assert.ok(acts.some((a) => a.kind === 'tool' && a.summary === 'Wrote hello.txt'));
    assert.ok(acts.some((a) => a.kind === 'tool' && a.summary === "Ran bash -lc 'cat hello.txt'"));
    assert.ok(acts.some((a) => a.kind === 'tool' && a.summary === 'Updated its checklist'));
    assert.ok(acts.some((a) => a.kind === 'text' && a.summary === 'Wrote hello.txt.'), 'the report itself is not shown as chat');
  });
});

test('codex: shell only when allowed; planner calls are read-only in a throwaway folder', async () => {
  await withFake({}, async ({ dir, calls }) => {
    const p = new CodexCliProvider();
    await p.run(req({ cwd: dir, allowShell: true, model: 'gpt-6.2-codex' }));
    await p.run(req({ textOnly: true }));
    const [agent, planner] = calls();
    assert.ok(!agent.args.includes('features.shell_tool=false'));
    assert.equal(agent.args[agent.args.indexOf('-m') + 1], 'gpt-6.2-codex');
    assert.equal(planner.args[planner.args.indexOf('--sandbox') + 1], 'read-only');
    assert.ok(planner.args.includes('features.shell_tool=false'));
    assert.notEqual(planner.workdir, process.cwd(), 'a planner call never runs where the daemon runs');
    assert.match(planner.workdir, /orchez-codex-/);
    assert.equal(existsSync(planner.workdir), false, 'the throwaway folder is removed');
  });
});

test('codex: a retry notice is shown in the feed and the turn still succeeds', async () => {
  await withFake({ FAKE_CODEX_SCENARIO: 'retry-then-success' }, async ({ dir }) => {
    const acts: ProviderActivity[] = [];
    const res = await new CodexCliProvider().run(req({ cwd: dir, onActivity: (a) => acts.push(a) }));
    assert.match(res.text, /<report>/);
    assert.ok(acts.some((a) => a.kind === 'status' && /^Codex: Reconnecting\.\.\. 1\/5/.test(a.summary)));
  });
});

test('codex: not signed in pauses with the command to run', async () => {
  await withFake({ FAKE_CODEX_SCENARIO: 'not-signed-in' }, async ({ dir }) => {
    await assert.rejects(new CodexCliProvider().run(req({ cwd: dir })), isProviderError(/^Codex is not signed in.*Run `codex login`/, false));
  });
});

test('codex: a used-up plan pauses with Codex\'s own reset time, and is not retried', async () => {
  await withFake({ FAKE_CODEX_SCENARIO: 'usage-limit' }, async ({ dir, calls }) => {
    await assert.rejects(
      new CodexCliProvider().run(req({ cwd: dir })),
      isProviderError(/^Your ChatGPT plan's Codex usage limit is used up.*try again at 4:12 PM/, true),
    );
    assert.equal(calls().length, 1, 'Orchez never retries a usage limit by itself');
  });
});

test('codex: a sandbox denial that leaves the agent without a report becomes a readable pause', async () => {
  await withFake({ FAKE_CODEX_SCENARIO: 'sandbox-denied' }, async ({ dir }) => {
    const acts: ProviderActivity[] = [];
    await assert.rejects(
      new CodexCliProvider().run(req({ cwd: dir, onActivity: (a) => acts.push(a) })),
      isProviderError(/^Codex's sandbox blocked something this task needed.*npm install left-pad/, false),
    );
    assert.ok(acts.some((a) => a.summary.startsWith("Codex's sandbox blocked: bash -lc 'npm install left-pad'")));
  });
});

test('codex: a crash reports the end of stderr', async () => {
  await withFake({ FAKE_CODEX_SCENARIO: 'crash' }, async ({ dir }) => {
    await assert.rejects(new CodexCliProvider().run(req({ cwd: dir })), isProviderError(/^Codex failed: .*panicked/));
  });
});

test('codex: output that is not JSON events is an error, stray lines around good events are not', async () => {
  await withFake({ FAKE_CODEX_SCENARIO: 'malformed' }, async ({ dir }) => {
    await assert.rejects(new CodexCliProvider().run(req({ cwd: dir })), isProviderError(/output could not be read.*Codex v0.1/));
  });
  await withFake({ FAKE_CODEX_SCENARIO: 'noisy-success' }, async ({ dir }) => {
    assert.match((await new CodexCliProvider().run(req({ cwd: dir }))).text, /^Done.\n<report>/);
  });
});

test('codex: a hung turn is stopped at the timeout, with everything it started', async () => {
  await withFake({ FAKE_CODEX_SCENARIO: 'hang' }, async ({ dir, pidFile }) => {
    const started = Date.now();
    await assert.rejects(new CodexCliProvider(undefined, { timeoutMs: 600, killGraceMs: 300 }).run(req({ cwd: dir })), isProviderError(/did not finish within 600 ms/, true));
    assert.ok(Date.now() - started < 5000);
    await assertChildGone(pidFile);
  });
});

test('codex: stop kills the whole process group, even a CLI that ignores SIGTERM', async () => {
  await withFake({ FAKE_CODEX_SCENARIO: 'hang' }, async ({ dir, pidFile }) => {
    const ac = new AbortController();
    abortOnceStarted(ac, pidFile);
    await assert.rejects(new CodexCliProvider().run(req({ cwd: dir, signal: ac.signal })), isProviderError(/^Stopped$/));
    await assertChildGone(pidFile);
  });
  await withFake({ FAKE_CODEX_SCENARIO: 'hang-ignoring-sigterm' }, async ({ dir, pidFile }) => {
    // The CLI and the command it started both ignore SIGTERM: SIGKILL must take both.
    const ac = new AbortController();
    abortOnceStarted(ac, pidFile);
    const started = Date.now();
    let cli = 0;
    await assert.rejects(
      new CodexCliProvider(undefined, { killGraceMs: 200 }).run(req({ cwd: dir, signal: ac.signal, onSpawn: (p) => (cli = p) })),
      isProviderError(/^Stopped$/),
    );
    assert.ok(Date.now() - started < 3000, 'SIGKILL follows after the grace period');
    assert.equal(alive(cli), false, 'the CLI itself is gone');
    await assertChildGone(pidFile);
    assert.equal(groupAlive(cli), false, 'nothing is left in its process group');
  });
});

test('codex: status shows signed in / API key / not signed in / not installed, never the key', async () => {
  await withFake({ FAKE_CODEX_LOGIN: 'chatgpt', CODEX_API_KEY: 'sk-x' }, async ({ calls }) => {
    assert.deepEqual(await new CodexCliProvider().available(), { ok: true, state: 'ready', detail: 'Signed in with ChatGPT' });
    assert.deepEqual(calls()[0].args, ['login', 'status']);
    assert.equal(calls()[0].env.CODEX_API_KEY, null, 'a key in our environment must not change what the status says');
  });
  await withFake({ FAKE_CODEX_LOGIN: 'apikey' }, async () => {
    const av = await new CodexCliProvider().available();
    assert.equal(av.ok, true);
    assert.match(av.detail, /API key: runs bill your OpenAI API account, not your ChatGPT plan/);
    assert.doesNotMatch(av.detail, /sk-|\*\*\*/);
  });
  for (const login of ['none', 'error']) {
    await withFake({ FAKE_CODEX_LOGIN: login }, async () => {
      const av = await new CodexCliProvider().available();
      assert.equal(av.ok, false);
      assert.equal(av.state, 'signed-out');
      assert.ok(av.setup!.steps.some((s) => s.includes('`codex login`')));
      assert.match(av.setup!.docsUrl!, /^https:\/\/learn\.chatgpt\.com\//);
    });
  }
  const missing = await new CodexCliProvider('definitely-not-codex-xyz').available();
  assert.equal(missing.state, 'not-installed');
  assert.ok(missing.setup!.steps[0].includes('install'));
  await assert.rejects(new CodexCliProvider('definitely-not-codex-xyz').run(req()), isProviderError(/not installed/));
});

test('codex: error wording for limits, capacity, context and models', () => {
  assert.match(explainCodexError('rate limit exceeded: try again in 20s').text, /^Codex is being rate limited/);
  assert.match(explainCodexError('Selected model is at capacity. Please try a different model.').text, /busy/);
  assert.match(explainCodexError("Codex ran out of room in the model's context window.").text, /context window/);
  assert.match(explainCodexError('model gpt-9 does not exist').text, /does not accept that model/);
  assert.match(explainCodexError('unexpected status 401 Unauthorized').text, /not signed in/);
  assert.equal(explainCodexError('something odd').text, 'Codex failed: something odd');
});

// ---------------------------------------------------------------- Antigravity

test('agy: a turn runs `agy` with stream-json in and out, edits allowed, commands not, and no API key', async () => {
  await withFake({ GEMINI_API_KEY: 'AIza-should-not-leak', GOOGLE_API_KEY: 'AIza-should-not-leak-either' }, async ({ dir, calls }) => {
    const acts: ProviderActivity[] = [];
    const res = await new AgyCliProvider().run(req({ cwd: dir, onActivity: (a) => acts.push(a) }));
    assert.match(res.text, /^Wrote hello.txt.\n<report>/);
    assert.equal(res.usage?.inputTokens, 10418);
    assert.equal(res.usage?.steps, 1);
    assert.ok(existsSync(join(dir, 'hello.txt')));

    const [call] = calls();
    assert.equal(realpathSync(call.workdir), realpathSync(dir));
    assert.equal(call.args[call.args.indexOf('--output-format') + 1], 'stream-json');
    assert.equal(call.args[call.args.indexOf('--mode') + 1], 'accept-edits');
    assert.ok(call.args.includes('--disable-slash-commands'));
    assert.equal(call.args[call.args.indexOf('--input-format') + 1], 'stream-json');
    assert.equal(call.prompt, 'JOB CARD\n\n---\n\nBRIEFING\n');
    assert.ok(!call.args.some((a) => a.includes('JOB CARD')), 'the job card never goes on the command line, where ps shows it');
    for (const bad of ['--dangerously-skip-permissions', '--sandbox', '-p']) assert.ok(!call.args.includes(bad), bad);
    assert.equal(call.env.GEMINI_API_KEY, null);
    assert.equal(call.env.GOOGLE_API_KEY, null, 'the Gemini SDKs read GOOGLE_API_KEY too');

    assert.ok(acts.some((a) => a.kind === 'status' && a.summary === 'Antigravity started'));
    assert.ok(acts.some((a) => a.kind === 'tool' && a.summary === 'Wrote hello.txt'));
    assert.ok(acts.some((a) => a.kind === 'text' && a.summary === 'Wrote hello.txt.'));
  });
});

test('agy: shell access means auto mode in the sandbox; planner calls run in a throwaway folder', async () => {
  await withFake({}, async ({ dir, calls }) => {
    const p = new AgyCliProvider();
    await p.run(req({ cwd: dir, allowShell: true, model: 'gemini-4-hydrogen-medium' }));
    await p.run(req({ textOnly: true, allowShell: true }));
    const [agent, planner] = calls();
    assert.equal(agent.args[agent.args.indexOf('--mode') + 1], 'auto');
    assert.ok(agent.args.includes('--sandbox'));
    assert.equal(agent.args[agent.args.indexOf('--model') + 1], 'gemini-4-hydrogen-medium');
    assert.equal(planner.args[planner.args.indexOf('--mode') + 1], 'accept-edits', 'planner calls never get commands');
    assert.match(planner.workdir, /orchez-agy-/);
    assert.equal(existsSync(planner.workdir), false);
  });
});

test('agy: a prompt too long for one argument still goes over stdin as a stream-json user event', async () => {
  await withFake({}, async ({ dir, calls }) => {
    const big = 'x'.repeat(150_000);
    const res = await new AgyCliProvider().run(req({ cwd: dir, prompt: big }));
    assert.match(res.text, /<report>/);
    const [call] = calls();
    assert.ok(!call.args.includes('-p'));
    assert.equal(call.args[call.args.indexOf('--input-format') + 1], 'stream-json');
    assert.equal(call.prompt, `JOB CARD\n\n---\n\n${big}\n`);
  });
});

test('agy: soft-denied actions are shown, and the turn still counts', async () => {
  await withFake({ FAKE_AGY_SCENARIO: 'soft-denied' }, async ({ dir }) => {
    const acts: ProviderActivity[] = [];
    const res = await new AgyCliProvider().run(req({ cwd: dir, onActivity: (a) => acts.push(a) }));
    assert.match(res.text, /<report>/);
    assert.ok(acts.some((a) => a.summary === 'run_command failed: run_command requires approval'));
    assert.ok(acts.some((a) => a.kind === 'status' && a.summary.startsWith('Antigravity skipped an action: Permission denied: run_command(npm test)')));
  });
});

test('agy: not signed in, used-up quota, unknown model and API-key mode each pause with a clear sentence', async () => {
  const cases: [string, RegExp, boolean][] = [
    ['not-signed-in', /^Antigravity is not signed in\. Run `agy login`/, false],
    ['quota', /^Your Google AI plan's Antigravity quota is used up.*`agy usage`.*RESOURCE_EXHAUSTED \(429\)/, true],
    ['unknown-model', /^Antigravity does not know that model\. Run `agy models`/, false],
    ['api-key-mode', /^Antigravity is set to use a Gemini API key/, false],
  ];
  for (const [scenario, re, retryable] of cases) {
    await withFake({ FAKE_AGY_SCENARIO: scenario }, async ({ dir }) => {
      await assert.rejects(new AgyCliProvider().run(req({ cwd: dir })), isProviderError(re, retryable));
    });
  }
});

test('agy: a crash, broken JSON and a silent exit are errors; plain text is used as the reply', async () => {
  await withFake({ FAKE_AGY_SCENARIO: 'crash' }, async ({ dir }) => {
    await assert.rejects(new AgyCliProvider().run(req({ cwd: dir })), isProviderError(/^Antigravity failed: panic: runtime error/));
  });
  await withFake({ FAKE_AGY_SCENARIO: 'malformed' }, async ({ dir }) => {
    await assert.rejects(new AgyCliProvider().run(req({ cwd: dir })), isProviderError(/output could not be read/));
  });
  await withFake({ FAKE_AGY_SCENARIO: 'silent' }, async ({ dir }) => {
    await assert.rejects(new AgyCliProvider().run(req({ cwd: dir })), isProviderError(/exited without any output.*1\.1\.1/, true));
  });
  await withFake({ FAKE_AGY_SCENARIO: 'plain-text' }, async ({ dir }) => {
    const acts: ProviderActivity[] = [];
    const res = await new AgyCliProvider().run(req({ cwd: dir, onActivity: (a) => acts.push(a) }));
    assert.match(res.text, /^Wrote hello.txt.\n<report>/);
    assert.ok(acts.some((a) => /plain text/.test(a.summary)));
  });
});

test('agy: a hung turn times out and stop kills the whole process group', async () => {
  await withFake({ FAKE_AGY_SCENARIO: 'hang' }, async ({ dir, pidFile }) => {
    await assert.rejects(new AgyCliProvider(undefined, { timeoutMs: 600, killGraceMs: 300 }).run(req({ cwd: dir })), isProviderError(/did not finish within 600 ms/, true));
    await assertChildGone(pidFile);
  });
  await withFake({ FAKE_AGY_SCENARIO: 'hang' }, async ({ dir, pidFile }) => {
    const ac = new AbortController();
    abortOnceStarted(ac, pidFile);
    await assert.rejects(new AgyCliProvider().run(req({ cwd: dir, signal: ac.signal })), isProviderError(/^Stopped$/));
    await assertChildGone(pidFile);
  });
});

test('agy: status shows signed in / not signed in / not installed, with setup steps', async () => {
  await withFake({ FAKE_AGY_LOGIN: 'signed-in' }, async ({ calls }) => {
    assert.deepEqual(await new AgyCliProvider().available(), { ok: true, state: 'ready', detail: 'Signed in with Google' });
    assert.deepEqual(calls()[0].args, ['login', '--status']);
  });
  await withFake({ FAKE_AGY_LOGIN: 'signed-out' }, async () => {
    const av = await new AgyCliProvider().available();
    assert.equal(av.state, 'signed-out');
    assert.ok(av.setup!.steps.some((s) => s.includes('`agy login`')));
    assert.match(av.setup!.docsUrl!, /^https:\/\/antigravity\.google\//);
  });
  const missing = await new AgyCliProvider('definitely-not-agy-xyz').available();
  assert.deepEqual([missing.ok, missing.state], [false, 'not-installed']);
});

test('agy: error wording for statuses with no message', () => {
  assert.match(explainAgyError('WAITING', '').text, /wait for input/);
  assert.match(explainAgyError('CANCELED', '').text, /interrupted/);
  assert.match(explainAgyError('INVALID', 'odd').text, /^Antigravity ended with status INVALID: odd/);
});

// ---------------------------------------------------------------- Registry and engine

test('both subscription CLIs stay experimental and report their state through the registry', async () => {
  await withFake({ FAKE_CODEX_LOGIN: 'none', FAKE_AGY_LOGIN: 'signed-in' }, async () => {
    const info = Object.fromEntries((await defaultRegistry().describe()).map((p) => [p.id, p]));
    assert.equal(info['codex-cli'].experimental, true);
    assert.equal(info['agy-cli'].experimental, true);
    assert.equal(info['codex-cli'].availability.state, 'signed-out');
    assert.ok(info['codex-cli'].availability.setup);
    assert.equal(info['agy-cli'].availability.state, 'ready');
  });
});

for (const [id, envKey] of [
  ['codex-cli', 'FAKE_CODEX_SCENARIO'],
  ['agy-cli', 'FAKE_AGY_SCENARIO'],
] as const) {
  test(`${id}: a run finishes through the engine, and a used-up plan pauses it with a readable note`, async () => {
    const provider = id === 'codex-cli' ? new CodexCliProvider() : new AgyCliProvider();
    await withFake({ [envKey]: 'success' }, async () => {
      const t = setup({ extra: [provider] });
      try {
        const run = await t.engine.createRun({ task: 'job', providerId: 'mock', teamSize: 2 });
        t.store.updateRun(run.id, { providerId: id });
        for (const task of t.store.getTasks(run.id)) t.store.updateTask(run.id, task.id, { reviewer: null });
        await t.engine.start(run.id);
        const r = t.store.getRun(run.id)!;
        assert.equal(r.status, 'done', r.statusNote ?? '');
        assert.equal(readFileSync(join(run.workspace, 'main', 'hello.txt'), 'utf8'), 'hi\n');
      } finally {
        await t.cleanup();
      }
    });
    await withFake({ [envKey]: id === 'codex-cli' ? 'usage-limit' : 'quota' }, async () => {
      const t = setup({ extra: [provider] });
      try {
        const run = await t.engine.createRun({ task: 'job', providerId: 'mock', teamSize: 2 });
        t.store.updateRun(run.id, { providerId: id });
        await t.engine.start(run.id);
        const r = t.store.getRun(run.id)!;
        assert.equal(r.status, 'paused');
        assert.match(r.statusNote!, /hit a problem: Your (ChatGPT plan's Codex usage limit|Google AI plan's Antigravity quota) is used up/);
        assert.equal(t.store.getTask(run.id, 'T1')!.status, 'todo', 'the task goes back on the board');
      } finally {
        await t.cleanup();
      }
    });
  });
}

test('codex and agy report the pid of the CLI they start, so a daemon that takes over a run can stop an orphan', async () => {
  for (const p of [new CodexCliProvider(), new AgyCliProvider()]) {
    // The CLI leaves a helper running (like a forgotten dev server) and exits normally.
    await withFake({ FAKE_CLI_LEAVE_CHILD: '1' }, async ({ dir, pidFile }) => {
      const pids: number[] = [];
      await p.run(req({ cwd: dir, onSpawn: (pid) => pids.push(pid) }));
      assert.equal(pids.length, 1, p.id);
      assert.ok(Number.isInteger(pids[0]) && pids[0] > 0, p.id);
      assert.equal(alive(pids[0]), false, `${p.id}: the CLI has exited`);
      await assertChildGone(pidFile);
      assert.equal(groupAlive(pids[0]), false, `${p.id}: nothing was left in its process group`);
    });
  }
});

test('codex with shell off, and agy, get the files\' text in the briefing; codex with shell on reads them itself', async () => {
  // Codex reads files only through its shell tool, which is switched off by default. Without
  // the text in the briefing, a reviewer can't see the work and T2 can't build on T1 (REVIEW-2).
  const exec = (cs: Call[]) => cs.filter((c) => c.cli === 'codex' ? c.args[0] === 'exec' && !c.args.includes('read-only') : !!c.prompt);
  const textOf = (c: Call) => (c.cli === 'codex' ? c.stdin! : c.prompt!);
  for (const [id, allowShell, expectText] of [
    ['codex-cli', false, true],
    ['codex-cli', true, false],
    ['agy-cli', false, true],
  ] as const) {
    const provider = id === 'codex-cli' ? new CodexCliProvider() : new AgyCliProvider();
    await withFake({}, async ({ calls }) => {
      const t = setup({ extra: [provider] });
      try {
        const run = await t.engine.createRun({ task: 'Say hello in a file', providerId: 'mock', teamSize: 2 });
        t.store.updateRun(run.id, { providerId: id, settings: { ...run.settings, allowShell } });
        for (const task of t.store.getTasks(run.id)) t.store.updateTask(run.id, task.id, { reviewer: null });
        await t.engine.start(run.id);
        assert.equal(t.store.getRun(run.id)!.status, 'done', t.store.getRun(run.id)!.statusNote ?? '');
        const turns = exec(calls());
        assert.ok(turns.length >= 2, `${id}: at least two turns ran`);
        const first = textOf(turns[0]);
        const later = textOf(turns[1]);
        const label = `${id} shell ${allowShell ? 'on' : 'off'}`;
        if (expectText) {
          assert.match(first, /<current path="GOAL\.md">\n# Goal\n\nSay hello in a file/, `${label}: the goal file's text is in the first briefing`);
          // The first turn wrote hello.txt and it was merged; the next agent sees what it says.
          assert.match(later, /<current path="hello\.txt">\nhi\n\n<\/current>/, `${label}: a later turn sees the earlier turn's file`);
          assert.match(first, /The current text of the project files is in your briefing/, `${label}: the agent is told where the files are`);
        } else {
          assert.doesNotMatch(first + later, /<current path=/, `${label}: it opens files itself`);
          assert.doesNotMatch(first, /The current text of the project files is in your briefing/, label);
          assert.match(later, /^- hello\.txt$/m, `${label}: the file is still listed`);
        }
      } finally {
        await t.cleanup();
      }
    });
  }
});

test('codex: with shell off, both shell features are switched off', async () => {
  await withFake({}, async ({ dir, calls }) => {
    await new CodexCliProvider().run(req({ cwd: dir }));
    const [call] = calls();
    const configs = call.args.filter((_, i) => call.args[i - 1] === '-c');
    assert.ok(configs.includes('features.shell_tool=false'));
    assert.ok(configs.includes('features.unified_exec=false'), 'unified_exec is a second, separate shell tool');
  });
});

test('job-card and planner folders left in the temp folder by a killed process are swept; fresh ones and other files stay', async () => {
  const { sweepTempDirs } = await import('../src/index.ts');
  const { mkdirSync, utimesSync, writeFileSync } = await import('node:fs');
  const tmp = mkdtempSync(join(tmpdir(), 'orchez-sweep-test-'));
  try {
    const old = (Date.now() - 2 * 60 * 60_000) / 1000;
    for (const name of ['orchez-card-old1', 'orchez-codex-old2', 'orchez-agy-old3', 'orchez-card-new', 'someone-else-old']) {
      mkdirSync(join(tmp, name));
      writeFileSync(join(tmp, name, 'system.md'), 'job card');
      if (name.includes('old')) utimesSync(join(tmp, name), old, old);
    }
    writeFileSync(join(tmp, 'orchez-card-file'), 'not a folder');
    utimesSync(join(tmp, 'orchez-card-file'), old, old);
    const removed = sweepTempDirs({ dir: tmp }).sort();
    assert.deepEqual(removed, ['orchez-agy-old3', 'orchez-card-old1', 'orchez-codex-old2']);
    for (const kept of ['orchez-card-new', 'someone-else-old', 'orchez-card-file']) assert.ok(existsSync(join(tmp, kept)), kept);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
