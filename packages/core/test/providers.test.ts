import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ClaudeCliProvider, OllamaProvider, defaultRegistry, type ProviderActivity } from '../src/index.ts';

const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));

test('claude-cli: drives the CLI headless with isolation flags and never --bare', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pg-claude-'));
  const log = join(dir, 'calls.jsonl');
  process.env.FAKE_CLAUDE_LOG = log;
  process.env.ANTHROPIC_API_KEY = 'sk-should-not-leak';
  process.env.ANTHROPIC_BASE_URL = 'http://elsewhere.example';
  try {
    const p = new ClaudeCliProvider(FAKE);
    const acts: ProviderActivity[] = [];
    const res = await p.run({ system: 'SYS', prompt: 'BRIEFING', cwd: dir, maxSteps: 7, onActivity: (a) => acts.push(a) });
    assert.match(res.text, /<report>/);
    assert.equal(res.usage?.costUsd, 0.01);
    assert.equal(res.usage?.steps, 2);
    assert.ok(existsSync(join(dir, 'hello.txt')));
    const call = JSON.parse(readFileSync(log, 'utf8').trim());
    for (const flag of ['-p', '--safe-mode', '--restricted', '--strict-mcp-config', '--no-session-persistence', '--verbose']) assert.ok(call.args.includes(flag), flag);
    assert.ok(!call.args.includes('--bare'));
    assert.equal(call.args[call.args.indexOf('--output-format') + 1], 'stream-json');
    // the job card goes in a private file, not in argv where every user on the machine sees it (ps)
    assert.ok(!call.args.includes('SYS'), 'job card not in argv');
    assert.ok(!call.args.includes('--append-system-prompt'));
    assert.equal(call.system, 'SYS');
    if (process.platform !== 'win32') assert.equal(call.systemMode, 0o600); // no file modes on Windows
    assert.ok(!existsSync(call.args[call.args.indexOf('--append-system-prompt-file') + 1]), 'removed after the turn');
    assert.equal(call.args[call.args.indexOf('--max-turns') + 1], '7');
    assert.equal(call.args[call.args.indexOf('--tools') + 1], 'Read,Write,Edit,Glob,Grep');
    assert.equal(call.stdin, 'BRIEFING');
    assert.equal(call.apiKey, null, 'API key must not reach the subscription CLI');
    assert.equal(call.baseUrl, null, 'the subscription sign-in must not be sent to another server');
    assert.ok(acts.some((a) => a.summary === 'Wrote hello.txt'));
    assert.ok(acts.some((a) => a.kind === 'text' && a.summary === 'All set.'));
  } finally {
    delete process.env.FAKE_CLAUDE_LOG;
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_BASE_URL;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('claude-cli: reports every tool step in order, with what each command printed and whether it failed', async () => {
  process.env.FAKE_CLAUDE_MODE = 'suite';
  const dir = mkdtempSync(join(tmpdir(), 'pg-claude-'));
  try {
    const res = await new ClaudeCliProvider(FAKE).run({ system: 's', prompt: 'p', cwd: dir });
    assert.equal(res.commandsRun, 4);
    assert.deepEqual(
      res.steps?.map((s) => [s.tool, s.command ?? null, s.failed ?? null]),
      [
        ['Edit', null, null],
        ['Bash', 'python -m pytest', true],
        ['Bash', 'python -m pytest', false],
        ['Bash', 'python -m pytest', false],
        ['Bash', 'git diff', false],
        ['Write', null, null],
      ],
    );
    assert.match(res.steps![2].output!, /3 passed in 0.1s/);
    assert.match(res.steps![1].output!, /1 failed/);
    // Started in the background: marked, so it never counts as a finished run.
    assert.equal(res.steps![3].background, true);
    assert.equal(res.steps![2].background, undefined);
  } finally {
    delete process.env.FAKE_CLAUDE_MODE;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('claude-cli: results of commands run in parallel each keep their own output', async () => {
  process.env.FAKE_CLAUDE_MODE = 'batched';
  const dir = mkdtempSync(join(tmpdir(), 'pg-claude-'));
  try {
    const res = await new ClaudeCliProvider(FAKE).run({ system: 's', prompt: 'p', cwd: dir });
    const bash = res.steps!.filter((s) => s.tool === 'Bash');
    assert.deepEqual(bash.map((s) => [s.command, s.output]), [['python -m pytest', '5 passed in 0.1s'], ['git status', 'nothing to commit']]);
  } finally {
    delete process.env.FAKE_CLAUDE_MODE;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('claude-cli: planner calls get no tools; shell only when allowed', () => {
  const p = new ClaudeCliProvider(FAKE);
  const plan = p.buildArgs({ system: 's', prompt: 'p', textOnly: true });
  assert.equal(plan[plan.indexOf('--tools') + 1], '');
  assert.ok(!plan.includes('--restricted'));
  const shell = p.buildArgs({ system: 's', prompt: 'p', allowShell: true, model: 'sonnet' });
  assert.match(shell[shell.indexOf('--tools') + 1], /Bash/);
  assert.equal(shell[shell.indexOf('--model') + 1], 'sonnet');
});

test('claude-cli: errors surface as ProviderError; availability hides account details', async () => {
  process.env.FAKE_CLAUDE_MODE = 'error';
  try {
    const p = new ClaudeCliProvider(FAKE);
    await assert.rejects(p.run({ system: 's', prompt: 'p', cwd: tmpdir() }), (e: Error & { retryable?: boolean }) => /Usage limit/.test(e.message) && e.retryable === true);
    const av = await p.available();
    assert.equal(av.ok, true);
    assert.equal(av.detail, 'Signed in with subscription (max)');
    assert.doesNotMatch(av.detail, /@/);
  } finally {
    delete process.env.FAKE_CLAUDE_MODE;
  }
});

test('claude-cli: an ANTHROPIC_API_KEY set for the API provider does not change the subscription status', async () => {
  process.env.ANTHROPIC_API_KEY = 'sk-ant-for-the-api-provider';
  try {
    assert.equal((await new ClaudeCliProvider(FAKE).available()).detail, 'Signed in with subscription (max)');
  } finally {
    delete process.env.ANTHROPIC_API_KEY;
  }
});

test('claude-cli: a hung CLI is killed at the timeout with a clear error', async () => {
  process.env.FAKE_CLAUDE_MODE = 'hang';
  try {
    const started = Date.now();
    await assert.rejects(new ClaudeCliProvider(FAKE, 400).run({ system: 's', prompt: 'p', cwd: tmpdir() }), /did not finish within 0s/);
    assert.ok(Date.now() - started < 5000);
  } finally {
    delete process.env.FAKE_CLAUDE_MODE;
  }
});

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test('claude-cli: an answer is kept when a background command it left running would keep Claude Code alive', async () => {
  // B-Q3-r2 in the quality benchmark: the maker answered, a hung background pytest kept the CLI
  // alive, and the turn limit then threw the finished work away.
  const dir = mkdtempSync(join(tmpdir(), 'pg-claude-'));
  process.env.FAKE_CLAUDE_MODE = 'linger';
  process.env.FAKE_CLAUDE_PIDS = join(dir, 'pids.json');
  try {
    const acts: ProviderActivity[] = [];
    const started = Date.now();
    // A 60 s turn limit: the turn must end long before it, soon after the answer.
    const res = await new ClaudeCliProvider(FAKE, 60_000, () => false, 300).run({ system: 's', prompt: 'p', cwd: dir, onActivity: (a) => acts.push(a) });
    assert.ok(Date.now() - started < 10_000, `took ${Date.now() - started} ms`);
    assert.match(res.text, /<report>\{"status":"done"/);
    assert.ok(existsSync(join(dir, 'hello.txt')), 'the work is there');
    assert.ok(acts.some((a) => /answered; Orchez stopped the commands it left running/.test(a.summary)));
    const pids = JSON.parse(readFileSync(join(dir, 'pids.json'), 'utf8')) as number[];
    // Both background commands are gone: the one in Claude Code's group and the one that left it.
    const t0 = Date.now();
    while (pids.some(alive) && Date.now() - t0 < 5000) await new Promise((r) => setTimeout(r, 50));
    for (const pid of pids) assert.ok(!alive(pid), `left-over process ${pid} still runs`);
  } finally {
    delete process.env.FAKE_CLAUDE_MODE;
    delete process.env.FAKE_CLAUDE_PIDS;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('claude-cli: out of time after an answer, the answer is kept instead of an error', async () => {
  // No report yet, so Orchez waits for the background work, but the turn limit still keeps what was said.
  process.env.FAKE_CLAUDE_MODE = 'unfinished';
  try {
    const acts: ProviderActivity[] = [];
    const res = await new ClaudeCliProvider(FAKE, 3000).run({ system: 's', prompt: 'p', cwd: tmpdir(), onActivity: (a) => acts.push(a) });
    assert.match(res.text, /Waiting for the tests to finish/);
    assert.ok(acts.some((a) => /kept the answer it had given/.test(a.summary)));
  } finally {
    delete process.env.FAKE_CLAUDE_MODE;
  }
});

test('claude-cli: a crash without a result is a ProviderError that includes stderr', async () => {
  process.env.FAKE_CLAUDE_MODE = 'crash';
  try {
    await assert.rejects(new ClaudeCliProvider(FAKE).run({ system: 's', prompt: 'p', cwd: tmpdir() }), /exited without a result: segfault-ish crash/);
  } finally {
    delete process.env.FAKE_CLAUDE_MODE;
  }
});

test('claude-cli: aborting kills the process and reports Stopped', async () => {
  process.env.FAKE_CLAUDE_MODE = 'hang';
  try {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 200);
    await assert.rejects(new ClaudeCliProvider(FAKE).run({ system: 's', prompt: 'p', cwd: tmpdir(), signal: ac.signal }), /^ProviderError: Stopped$|Stopped/);
  } finally {
    delete process.env.FAKE_CLAUDE_MODE;
  }
});

test('claude-cli: a missing binary is reported, not thrown', async () => {
  const av = await new ClaudeCliProvider('definitely-not-a-real-binary-xyz').available();
  assert.equal(av.ok, false);
});

test('ollama: sends system + user messages and reads the reply', async () => {
  const calls: { url: string; body: unknown }[] = [];
  const fake = (async (url: string, init?: RequestInit) => {
    calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null });
    if (url.endsWith('/api/tags')) return new Response(JSON.stringify({ models: [{ name: 'qwen2.5-coder:3b' }] }));
    return new Response(JSON.stringify({ message: { content: 'hello <report>{}</report>' }, eval_count: 3 }));
  }) as typeof fetch;
  const p = new OllamaProvider('http://ollama.test', fake);
  assert.equal((await p.available()).ok, true);
  const res = await p.run({ system: 'S', prompt: 'P', model: 'm1' });
  assert.match(res.text, /hello/);
  const body = calls[1].body as { model: string; messages: { role: string; content: string }[]; stream: boolean };
  assert.equal(calls[1].url, 'http://ollama.test/api/chat');
  assert.equal(body.model, 'm1');
  assert.equal(body.stream, false);
  assert.deepEqual(body.messages.map((m) => m.role), ['system', 'user']);
});

test('ollama: not running is a clear "not available"', async () => {
  const p = new OllamaProvider('http://127.0.0.1:1', (async () => { throw new Error('ECONNREFUSED'); }) as typeof fetch);
  assert.deepEqual(await p.available(), { ok: false, detail: 'Ollama is not running on this machine.' });
});

test('providers not yet verified end to end are flagged experimental', () => {
  const flag = Object.fromEntries(defaultRegistry().list().map((p) => [p.id, !!p.experimental]));
  assert.equal(flag['claude-cli'], false);
  // Codex and Antigravity are built from their docs and tested against fake CLIs only.
  assert.equal(flag['codex-cli'], true);
  assert.equal(flag['agy-cli'], true);
  assert.equal(flag['ollama'], true);
  // API-key providers are built but not yet run against the live services
  for (const id of ['anthropic', 'openai', 'google', 'openrouter', 'nebius', 'openai-compatible']) assert.equal(flag[id], true, id);
});

test('codex-cli: an OpenAI API key in the environment does not reach the CLI that runs on the ChatGPT plan', async () => {
  const { writeFileSync, chmodSync } = await import('node:fs');
  const { CodexCliProvider } = await import('../src/index.ts');
  const dir = mkdtempSync(join(tmpdir(), 'pg-codex-test-'));
  // .cjs: run through its shebang on POSIX, and with node on Windows (no shebangs there).
  const bin = join(dir, 'codex.cjs');
  const log = join(dir, 'env.json');
  writeFileSync(
    bin,
    // Prints the `codex exec --json` events of a finished turn (see fixtures/cli/codex.json).
    `#!${process.execPath}\nconst fs = require('node:fs');\nfs.writeFileSync(${JSON.stringify(log)}, JSON.stringify({ key: process.env.OPENAI_API_KEY ?? null, codexKey: process.env.CODEX_API_KEY ?? null }));\nconst out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');\nout({ type: 'thread.started', thread_id: 't' });\nout({ type: 'item.completed', item: { id: 'i', type: 'agent_message', text: '<report>{"status":"done","summary":"ok"}</report>' } });\nout({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } });\n`,
  );
  chmodSync(bin, 0o755);
  process.env.OPENAI_API_KEY = 'sk-should-not-leak';
  process.env.CODEX_API_KEY = 'sk-should-not-leak-either';
  try {
    const res = await new CodexCliProvider(bin).run({ system: 's', prompt: 'p', cwd: dir });
    assert.match(res.text, /<report>/);
    assert.deepEqual(JSON.parse(readFileSync(log, 'utf8')), { key: null, codexKey: null });
  } finally {
    delete process.env.OPENAI_API_KEY;
    delete process.env.CODEX_API_KEY;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('claude-cli: a binary path that does not exist is "not installed", not ready', async () => {
  const av = await new ClaudeCliProvider('/nonexistent/orchez-test/claude').available();
  assert.equal(av.ok, false);
  assert.equal(av.state, 'not-installed');
});
