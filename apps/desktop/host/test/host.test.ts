// The host as the app runs it: a child process with a pipe on stdin, one JSON line on stdout.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { isFree } from '../src/port.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const MAIN = join(HERE, '../src/main.ts');
const TSX = ['--disable-warning=ExperimentalWarning', '--import', 'tsx'];
const FAKE_CLAUDE = join(HERE, '../../../../packages/core/test/fixtures/fake-claude.mjs');

interface Started {
  child: ChildProcess;
  msg: Record<string, unknown>;
  exited: Promise<number | null>;
}

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), 'orchez-host-'));
  const home = join(root, 'home');
  const tmp = join(root, 'tmp');
  mkdirSync(home);
  mkdirSync(tmp);
  const web = join(root, 'web');
  mkdirSync(web);
  writeFileSync(join(web, 'index.html'), '<!doctype html><title>desktop web</title>');
  return { root, home, tmp, web, done: () => rmSync(root, { recursive: true, force: true }) };
}

function startHost(args: string[], env: NodeJS.ProcessEnv): Promise<Started> {
  const child = spawn(process.execPath, [...TSX, MAIN, ...args], { cwd: join(HERE, '..', '..'), env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = new Promise<number | null>((res) => child.once('exit', (code) => res(code)));
  child.stderr!.resume();
  return new Promise((res, rej) => {
    const rl = createInterface({ input: child.stdout! });
    const timer = setTimeout(() => rej(new Error('the host did not answer within 20 s')), 20_000);
    rl.once('line', (line) => {
      clearTimeout(timer);
      res({ child, msg: JSON.parse(line), exited });
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      rej(new Error(`the host exited (${code}) without a line`));
    });
  });
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const until = async (fn: () => boolean | Promise<boolean>, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!(await fn())) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 50));
  }
};
async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  const { port } = s.address() as { port: number };
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

test('starts the daemon, serves the bundled web folder and version, and stops cleanly when stdin closes', async () => {
  const s = sandbox();
  try {
    const port = await freePort();
    const h = await startHost(['--port', String(port), '--fallback-ports', '', '--web', s.web, '--app-version', '0.9.0', '--no-path-fix'], { ORCHEZ_HOME: s.home, TMPDIR: s.tmp });
    assert.equal(h.msg.type, 'ready');
    assert.equal(h.msg.port, port);
    assert.equal(h.msg.version, '0.9.0');
    const health = await (await fetch(`http://127.0.0.1:${port}/api/health`)).json();
    assert.equal(health.version, '0.9.0');
    assert.match(await (await fetch(`http://127.0.0.1:${port}/`)).text(), /desktop web/);

    // A job in flight when the app quits: it is left resumable, nothing leaks.
    const run = await (await fetch(`http://127.0.0.1:${port}/api/runs`, { method: 'POST', headers: { 'x-orchez': '1', 'content-type': 'application/json' }, body: JSON.stringify({ task: 'make a page', providerId: 'mock', teamSize: 2 }) })).json();
    await until(async () => (await (await fetch(`http://127.0.0.1:${port}/api/runs/${run.id}`)).json()).run.status === 'draft');
    await fetch(`http://127.0.0.1:${port}/api/runs/${run.id}/start`, { method: 'POST', headers: { 'x-orchez': '1' } });

    const t = Date.now();
    h.child.stdin!.end();
    assert.equal(await h.exited, 0, 'clean exit');
    assert.ok(Date.now() - t < 10_000);
    assert.equal(await isFree(port), true, 'port released');
    assert.deepEqual(readdirSync(s.tmp).filter((n) => n.startsWith('orchez')), [], 'no temp folders left');
  } finally {
    s.done();
  }
});

test('the app crashing closes stdout and stderr too: the host still shuts the daemon down and its agents with it', async () => {
  const s = sandbox();
  const log = join(s.root, 'fake.log');
  const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as { pid: number }) : []);
  try {
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    const h = await startHost(['--port', String(port), '--fallback-ports', '', '--no-path-fix', '--web', s.web], {
      ORCHEZ_HOME: s.home,
      TMPDIR: s.tmp,
      ORCHEZ_CLAUDE_BIN: FAKE_CLAUDE,
      FAKE_CLAUDE_MODE: 'hang',
      FAKE_CLAUDE_LOG: log,
    });
    assert.equal(h.msg.type, 'ready');
    const post = (path: string, body?: unknown) =>
      fetch(base + path, { method: body === undefined ? 'POST' : path.includes('/agents/') ? 'PATCH' : 'POST', headers: { 'x-orchez': '1', 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const run = await (await post('/api/runs', { task: 'tiny', providerId: 'mock', teamSize: 2, settings: { parallel: 1 } })).json();
    await until(async () => (await (await fetch(`${base}/api/runs/${run.id}`)).json()).run.status === 'draft');
    for (const a of ['builder', 'tester']) await post(`/api/runs/${run.id}/agents/${a}`, { providerId: 'claude-cli' });
    await post(`/api/runs/${run.id}/start`);
    await until(() => calls().length === 1, 20_000);
    const agent = calls()[0].pid;
    assert.ok(alive(agent));

    // What the OS does when the app dies: every pipe to the host is closed, so its stop
    // message on stderr has nowhere to go.
    h.child.stdout!.destroy();
    h.child.stderr!.destroy();
    h.child.stdin!.destroy();
    assert.equal(await h.exited, 0, 'a clean stop, not a crash on EPIPE');
    await until(() => !alive(agent), 8000).catch(() => undefined);
    assert.ok(!alive(agent), 'the agent process was stopped with the daemon');
    assert.equal(await isFree(port), true, 'port released');
  } finally {
    for (const c of calls()) if (alive(c.pid)) process.kill(c.pid, 'SIGKILL');
    s.done();
  }
});

test('the app crashing (kill -9 of the parent) stops the host too: no orphan, port released', async () => {
  const s = sandbox();
  try {
    const port = await freePort();
    // A stand-in for the app: it starts the host with a stdin pipe, reports its pid, then waits.
    const parentJs = `
      const { spawn } = require('node:child_process');
      const c = spawn(process.execPath, ${JSON.stringify([...TSX, MAIN, '--port', String(port), '--fallback-ports', '', '--no-path-fix', '--web', s.web])}, { cwd: ${JSON.stringify(join(HERE, '..', '..'))}, stdio: ['pipe', 'pipe', 'inherit'] });
      c.stdout.once('data', (d) => process.stdout.write(JSON.stringify({ host: c.pid, line: String(d) }) + '\\n'));
      setInterval(() => {}, 1000);
    `;
    const parent = spawn(process.execPath, ['-e', parentJs], { env: { ...process.env, ORCHEZ_HOME: s.home, TMPDIR: s.tmp }, stdio: ['ignore', 'pipe', 'inherit'] });
    const first = await new Promise<{ host: number; line: string }>((res) => createInterface({ input: parent.stdout! }).once('line', (l) => res(JSON.parse(l))));
    assert.equal(JSON.parse(first.line).type, 'ready');
    assert.ok(alive(first.host));
    parent.kill('SIGKILL');
    await until(() => !alive(first.host));
    await until(() => isFree(port));
  } finally {
    s.done();
  }
});

test('an Orchez already on the port is reused: the second host says so and exits, the first keeps running', async () => {
  const s = sandbox();
  try {
    const port = await freePort();
    const a = await startHost(['--port', String(port), '--fallback-ports', '', '--app-version', '1.0.0', '--no-path-fix', '--web', s.web], { ORCHEZ_HOME: s.home });
    const b = await startHost(['--port', String(port), '--no-path-fix'], { ORCHEZ_HOME: s.home });
    assert.deepEqual({ type: b.msg.type, port: b.msg.port, version: b.msg.version }, { type: 'reuse', port, version: '1.0.0' });
    assert.equal(await b.exited, 0);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/health`)).status, 200, 'the first daemon is untouched');
    a.child.stdin!.end();
    assert.equal(await a.exited, 0);
  } finally {
    s.done();
  }
});

test('a port held by another program: the host moves to a fallback and says why', async () => {
  const s = sandbox();
  const blocker = createServer((c) => c.destroy());
  try {
    await new Promise<void>((r) => blocker.listen(0, '127.0.0.1', () => r()));
    const taken = (blocker.address() as { port: number }).port;
    const fallback = await freePort();
    const h = await startHost(['--port', String(taken), '--fallback-ports', String(fallback), '--no-path-fix', '--web', s.web], { ORCHEZ_HOME: s.home });
    assert.equal(h.msg.type, 'ready');
    assert.equal(h.msg.port, fallback);
    assert.match(String(h.msg.note), new RegExp(`${taken} is used by another program`));
    h.child.stdin!.end();
    assert.equal(await h.exited, 0);
  } finally {
    blocker.close();
    s.done();
  }
});

test('the daemon failing to start is reported as one error line and exit code 1', async () => {
  const s = sandbox();
  try {
    const notAFolder = join(s.root, 'file');
    writeFileSync(notAFolder, 'x');
    const h = await startHost(['--port', String(await freePort()), '--fallback-ports', '', '--no-path-fix'], { ORCHEZ_HOME: notAFolder });
    assert.equal(h.msg.type, 'error');
    assert.ok(String(h.msg.message).length > 0);
    assert.equal(await h.exited, 1);
  } finally {
    s.done();
  }
});

test('check mode on a machine with nothing installed: git and every CLI missing, with steps', async () => {
  const s = sandbox();
  try {
    const empty = join(s.root, 'empty-bin');
    mkdirSync(empty);
    const h = await startHost(['check', '--no-path-fix'], { ORCHEZ_HOME: s.home, PATH: empty, OLLAMA_HOST: 'http://127.0.0.1:9', ANTHROPIC_API_KEY: '', OPENAI_API_KEY: '', GEMINI_API_KEY: '', GOOGLE_API_KEY: '', OPENROUTER_API_KEY: '', NEBIUS_API_KEY: '', ORCHEZ_OPENAI_COMPAT_API_KEY: '' });
    assert.equal(h.msg.type, 'checks');
    const report = h.msg.report as { ok: boolean; providerReady: boolean; items: { id: string; ok: boolean; steps?: unknown[] }[] };
    assert.equal(report.ok, false);
    assert.equal(report.providerReady, false);
    const git = report.items.find((i) => i.id === 'git')!;
    assert.equal(git.ok, false);
    assert.ok(git.steps!.length > 0);
    for (const id of ['claude-cli', 'codex-cli']) {
      const i = report.items.find((x) => x.id === id)!;
      assert.equal(i.ok, false, id);
      assert.ok(i.steps!.length > 0, id);
    }
    assert.equal(await h.exited, 0);
    assert.equal(existsSync(join(s.home, 'state.db')), false, 'a check opens no database');
  } finally {
    s.done();
  }
});

test('the PATH probe result is cached in the Orchez home for the next start', async () => {
  const s = sandbox();
  try {
    const port = await freePort();
    const a = await startHost(['--port', String(port), '--fallback-ports', '', '--web', s.web], { ORCHEZ_HOME: s.home });
    assert.equal((a.msg.path as { source: string }).source, 'probe');
    a.child.stdin!.end();
    await a.exited;
    assert.ok(existsSync(join(s.home, 'desktop.json')));
  } finally {
    s.done();
  }
});
