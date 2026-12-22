import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RunSnapshot } from '@orchez/core';

const MAIN = fileURLToPath(new URL('../src/main.ts', import.meta.url));

const freePort = () =>
  new Promise<number>((res) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => res(port));
    });
  });

function startDaemon(home: string, port: number, env: Record<string, string> = {}): Promise<ChildProcess> {
  return new Promise((res, rej) => {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', 'tsx', MAIN], {
      env: { ...process.env, ORCHEZ_HOME: home, ORCHEZ_PORT: String(port), ...env },
      // The IPC channel is how a desktop host (and this test, on Windows) asks for a clean stop.
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    let out = '';
    child.stdout!.on('data', (d) => {
      out += d;
      if (out.includes('Orchez is running')) res(child);
    });
    child.stderr!.on('data', (d) => (out += d));
    child.on('exit', (code) => rej(new Error(`daemon exited early (${code}): ${out}`)));
  });
}

test('kill -9 the daemon mid-run, start it again: the run resumes and finishes', async () => {
  const home = mkdtempSync(join(tmpdir(), 'orchez-crash-'));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const api = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const r = await fetch(base + path, {
      method,
      headers: { 'x-orchez': '1', ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return (await r.json()) as T;
  };
  const waitFor = async (id: string, ok: (s: RunSnapshot) => boolean, ms = 30_000) => {
    const end = Date.now() + ms;
    for (;;) {
      const s = await api<RunSnapshot>('GET', `/api/runs/${id}`);
      if (ok(s)) return s;
      if (Date.now() > end) throw new Error(`timed out; status ${s.run.status}, ${s.run.statusNote}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  };

  let daemon = await startDaemon(home, port);
  try {
    const run = await api<{ id: string }>('POST', '/api/runs', { task: 'make a tic-tac-toe', providerId: 'mock', teamSize: 3 });
    await waitFor(run.id, (s) => s.run.status === 'draft');
    await api('POST', `/api/runs/${run.id}/start`);
    const mid = await waitFor(run.id, (s) => s.run.turnsUsed >= 2 && s.agents.some((a) => a.status === 'working'));
    assert.equal(mid.run.status, 'running');

    daemon.kill('SIGKILL');
    await new Promise((r) => daemon.once('exit', r));

    daemon = await startDaemon(home, port);
    const done = await waitFor(run.id, (s) => s.run.status === 'done');
    assert.ok(done.tasks.every((t) => t.status === 'done'));
    const events = await new Promise<string>((res) => {
      const ac = new AbortController();
      fetch(`${base}/api/runs/${run.id}/events?after=0`, { signal: ac.signal }).then(async (r) => {
        const reader = r.body!.getReader();
        let text = '';
        while (!text.includes('"status":"done"')) text += new TextDecoder().decode((await reader.read()).value);
        ac.abort();
        res(text);
      });
    });
    assert.match(events, /run\.recovered/);
    assert.ok(existsSync(join(home, 'runs', run.id, 'main', 'work', 'T1.md')));
  } finally {
    daemon.kill('SIGKILL');
    rmSync(home, { recursive: true, force: true });
  }
});

const FAKE = fileURLToPath(new URL('../../../packages/core/test/fixtures/fake-claude.mjs', import.meta.url));

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test('kill -9 the daemon while Claude Code works: the restart kills the orphan before starting again, and shutdown kills its children', async () => {
  const home = mkdtempSync(join(tmpdir(), 'orchez-orphan-'));
  const log = join(home, 'fake.log');
  // The daemon's temp folder is inside `home`, so the job-card folder the kill -9 leaves
  // behind is removed with it instead of piling up in the real temp folder.
  const tmp = join(home, 'tmp');
  mkdirSync(tmp);
  const env = { ORCHEZ_CLAUDE_BIN: FAKE, FAKE_CLAUDE_MODE: 'hang', FAKE_CLAUDE_LOG: log, TMPDIR: tmp, TEMP: tmp, TMP: tmp };
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const api = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const r = await fetch(base + path, {
      method,
      headers: { 'x-orchez': '1', ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return (await r.json()) as T;
  };
  const calls = () =>
    existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as { pid: number; cwd: string; earlierAlive: number[] }) : [];
  const until = async (fn: () => boolean, what: string, ms = 20_000) => {
    const end = Date.now() + ms;
    while (!fn()) {
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  };

  let daemon = await startDaemon(home, port, env);
  try {
    const run = await api<{ id: string }>('POST', '/api/runs', { task: 'tiny', providerId: 'mock', teamSize: 2, settings: { parallel: 1 } });
    await until(() => existsSync(join(home, 'runs', run.id, 'main', '.team')), 'planning');
    await new Promise((r) => setTimeout(r, 300));
    for (const a of ['builder', 'tester']) await api('PATCH', `/api/runs/${run.id}/agents/${a}`, { providerId: 'claude-cli' });
    await api('POST', `/api/runs/${run.id}/start`);
    await until(() => calls().length === 1, 'the first agent process');
    const first = calls()[0];

    daemon.kill('SIGKILL');
    await new Promise((r) => daemon.once('exit', r));
    await new Promise((r) => setTimeout(r, 300));
    if (process.platform === 'win32') {
      // Node puts a child in a job object that is closed with the parent, so on Windows the
      // agent goes with the daemon and there is no orphan to find.
      await until(() => !alive(first.pid), 'the agent to stop with the killed daemon', 5000);
    } else {
      // the agent process outlives a kill -9 of the daemon; the restart must deal with it
      assert.ok(alive(first.pid), 'the orphaned agent is still running before the restart');
    }

    daemon = await startDaemon(home, port, env);
    await until(() => calls().length === 2, 'the restarted turn');
    const second = calls()[1];
    // Recorded by the new process as it started: the orphan was already dead by then. (Not on
    // Windows: there is no orphan, its death was checked above, and Windows hands a freed pid to
    // a new process so soon that a later check by pid can see a stranger.)
    if (process.platform !== 'win32') {
      assert.deepEqual(second.earlierAlive, [], 'the old agent process was killed before a new one started');
      assert.ok(!alive(first.pid));
    }
    assert.equal(second.cwd, first.cwd);
    assert.ok(alive(second.pid));

    // a clean shutdown takes its agents with it (Windows has no SIGTERM: the stop message)
    if (process.platform === 'win32') daemon.send({ type: 'shutdown' });
    else daemon.kill('SIGTERM');
    await new Promise((r) => daemon.once('exit', r));
    await until(() => !alive(second.pid), 'the agent to stop with the daemon', 8000).catch(() => undefined);
    assert.ok(!alive(second.pid), 'shutdown killed the running agent');
  } finally {
    daemon.kill('SIGKILL');
    for (const c of calls()) if (alive(c.pid)) process.kill(c.pid, 'SIGKILL');
    rmSync(home, { recursive: true, force: true });
  }
});
