import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { Engine, MockProvider, ProviderRegistry, isRecordedProcess, killGroupSync, parseProcStat, processStartedAt, recordedProcess, type Provider, type ProviderRequest } from '../src/index.ts';
import { setup } from './helpers.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A chat provider whose every reply is tagged, so we can tell which engine's turn did what. */
function tagged(tag: string, latencyMs: number): Provider & { calls: ProviderRequest[] } {
  const calls: ProviderRequest[] = [];
  return {
    id: 'slow', label: 'slow', kind: 'chat', billing: 'none', defaultModel: null, calls,
    available: async () => ({ ok: true, detail: '' }),
    run: async (req) => {
      calls.push(req);
      await new Promise<void>((res, rej) => {
        const t = setTimeout(res, latencyMs);
        req.signal?.addEventListener('abort', () => {
          clearTimeout(t);
          rej(new Error('Stopped'));
        }, { once: true });
      });
      const task = /## Your turn: (?:REVIEW |FIX )?(T\d+)/.exec(req.prompt)?.[1] ?? 'T0';
      if (/Your turn: REVIEW/.test(req.prompt)) {
        return { text: `<report>{"status":"done","summary":"${tag} approved ${task}","review":{"verdict":"approve","notes":"ok"}}</report>` };
      }
      return { text: `<file path="${task}.txt">\n${tag}\n</file><report>{"status":"done","summary":"${tag} finished ${task}"}</report>` };
    },
  };
}

function deadPid(): number {
  const r = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
  return Number(r.stdout);
}

test('the recovery sweep leaves a run that is still planning alone, in this process and in another', async () => {
  const t = setup({ extra: [new MockProvider({ id: 'slowplan', latencyMs: 400 })] });
  const other = new Engine({ store: t.store, providers: t.providers, home: t.home, pollMs: 20, renderer: null });
  try {
    const run = await t.engine.createRun({ task: 'job', providerId: 'slowplan', teamSize: 2, wait: false });
    await sleep(50);
    t.engine.recover(); // the daemon's own sweep
    other.recover(); // a second process sweeping (the daemon while the CLI plans)
    assert.equal(t.store.getRun(run.id)!.status, 'planning');
    // even with the clock pushed past the old 60 s rule
    t.store.db.prepare('UPDATE runs SET updated_at = ? WHERE id = ?').run(Date.now() - 120_000, run.id);
    other.recover();
    assert.equal(t.store.getRun(run.id)!.status, 'planning');
    while (t.store.getRun(run.id)!.status === 'planning') await sleep(20);
    assert.equal(t.store.getRun(run.id)!.status, 'draft');
    const failed = t.store.eventsAfter(run.id, 0, 9999).filter((e) => e.type === 'run.status' && e.data.status === 'failed');
    assert.deepEqual(failed, []);
  } finally {
    await other.shutdown();
    await t.cleanup();
  }
});

test('a planning run whose planner process is gone is marked failed', async () => {
  const t = setup();
  try {
    const dead = t.store.createRun({ title: 'x', task: 'x', providerId: 'mock', workspace: join(t.home, 'runs', 'a'), status: 'planning', owner: `${hostname()}:${deadPid()}:abc` });
    const legacy = t.store.createRun({ title: 'y', task: 'y', providerId: 'mock', workspace: join(t.home, 'runs', 'b'), status: 'planning' });
    t.engine.recover();
    assert.equal(t.store.getRun(dead.id)!.status, 'failed');
    assert.equal(t.store.getRun(legacy.id)!.status, 'failed');
  } finally {
    await t.cleanup();
  }
});

test('heartbeat says when the lease has been taken by someone else', async () => {
  const t = setup();
  try {
    const run = await t.engine.createRun({ task: 'job', providerId: 'mock', teamSize: 2 });
    assert.equal(t.store.acquireLease(run.id, 'me'), true);
    assert.equal(t.store.heartbeat(run.id, 'me'), true);
    t.store.db.prepare('UPDATE runs SET heartbeat_at = ? WHERE id = ?').run(Date.now() - 60_000, run.id);
    assert.equal(t.store.acquireLease(run.id, 'them'), true);
    assert.equal(t.store.heartbeat(run.id, 'me'), false);
  } finally {
    await t.cleanup();
  }
});

test('a loop whose lease was taken over (laptop sleep) stops at once and applies nothing more', async () => {
  const p1 = tagged('ENGINE1', 300);
  const p2 = tagged('ENGINE2', 10);
  const t = setup({ extra: [p1] });
  const second = new Engine({ store: t.store, providers: new ProviderRegistry([new MockProvider({ latencyMs: 0 }), p2]), home: t.home, pollMs: 20, renderer: null });
  try {
    const run = await t.engine.createRun({ task: 'job', providerId: 'mock', teamSize: 3 });
    t.store.updateRun(run.id, { providerId: 'slow' });
    const loop1 = t.engine.start(run.id);
    while (!p1.calls.length) await sleep(5);
    // the first owner looks frozen for more than 15 s: its heartbeat is stale
    t.store.db.prepare('UPDATE runs SET heartbeat_at = ? WHERE id = ?').run(Date.now() - 60_000, run.id);
    const takeover = t.store.lastSeq(run.id);
    assert.deepEqual(second.recover(), [run.id]);
    const exited = await Promise.race([loop1.then(() => true, () => true), sleep(2000).then(() => false)]);
    assert.ok(exited, 'the first loop gave up the run');
    await second.waitForLoop(run.id);
    assert.equal(t.store.getRun(run.id)!.status, 'done');
    const after = t.store.eventsAfter(run.id, takeover, 9999);
    const fromEngine1 = after.filter((e) => JSON.stringify(e.data).includes('ENGINE1'));
    assert.deepEqual(fromEngine1, [], 'nothing from the old owner landed after the takeover');
    assert.ok(t.store.getTasks(run.id).every((x) => !x.note?.includes('ENGINE1')));
  } finally {
    await second.shutdown();
    await t.cleanup();
  }
});

test('removing an agent from another process: the owner stops its turn, then removes the worktree; the board keeps the hand-over', async () => {
  const p = tagged('OWNER', 300);
  const t = setup({ extra: [p] });
  const cli = new Engine({ store: t.store, providers: t.providers, home: t.home, pollMs: 20, renderer: null });
  try {
    const run = await t.engine.createRun({ task: 'job', providerId: 'mock', teamSize: 3 });
    t.store.updateRun(run.id, { providerId: 'slow' });
    const loop = t.engine.start(run.id);
    while (!p.calls.some((c) => /you are Builder/.test(c.prompt))) await sleep(5);
    const wt = join(run.workspace, 'worktrees', 'builder');
    await cli.removeAgent(run.id, 'builder'); // e.g. `orchez remove-agent` while the daemon drives
    const removedAt = t.store.eventsAfter(run.id, 0, 9999).find((e) => e.type === 'agent.removed')!.seq;
    const turnEnded = () => t.store.eventsAfter(run.id, removedAt, 9999).some((e) => e.agentId === 'builder' && (e.type === 'turn.end' || e.type === 'turn.error'));
    if (!turnEnded()) assert.ok(existsSync(join(wt, '.git')), 'the worktree is not pulled out from under a running turn');
    await loop;
    assert.equal(t.store.getRun(run.id)!.status, 'done', t.store.getRun(run.id)!.statusNote ?? '');
    const late = t.store.eventsAfter(run.id, removedAt, 9999).filter((e) => e.agentId === 'builder' && e.type === 'task.updated');
    assert.deepEqual(late, [], 'the removed agent did not move any task after it was removed');
    const end = t.store.eventsAfter(run.id, removedAt, 9999).find((e) => e.agentId === 'builder' && (e.type === 'turn.end' || e.type === 'turn.error'));
    assert.equal(end?.type, 'turn.error');
    assert.equal(end?.data.aborted, true);
    assert.ok(!existsSync(wt), 'the worktree is removed once the turn is over');
  } finally {
    await cli.shutdown();
    await t.cleanup();
  }
});

test('a task the user changes while an agent works on it keeps the user\'s change', async () => {
  const p = tagged('AGENT', 150);
  const t = setup({ extra: [p] });
  try {
    const run = await t.engine.createRun({ task: 'job', providerId: 'mock', teamSize: 3 });
    t.store.updateRun(run.id, { providerId: 'slow' });
    const off = t.store.subscribe((e) => {
      if (e.type === 'turn.start' && e.taskId === 'T1') {
        off();
        queueMicrotask(() => t.engine.updateTask(run.id, 'T1', { status: 'done' }));
      }
    });
    await t.engine.start(run.id);
    const ev = t.store.eventsAfter(run.id, 0, 9999);
    const userSet = ev.findIndex((e) => e.type === 'task.updated' && e.taskId === 'T1' && e.data.by === 'user');
    assert.ok(userSet >= 0);
    const overwritten = ev.slice(userSet + 1).filter((e) => e.type === 'task.updated' && e.taskId === 'T1');
    assert.deepEqual(overwritten, [], 'the finished turn did not move T1 again');
    assert.equal(t.store.getTask(run.id, 'T1')!.status, 'done');
    assert.ok(ev.some((e) => e.type === 'run.warning' && /changed while/.test(String(e.data.message))));
  } finally {
    await t.cleanup();
  }
});

test('the git lock is shared between lock objects (processes) and a lock left by a dead process is taken over', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { FileLock } = await import('../src/index.ts');
  const dir = mkdtempSync(join(tmpdir(), 'orchez-lock-'));
  try {
    const path = join(dir, '.git-lock');
    const a = new FileLock(path);
    const b = new FileLock(path);
    const order: string[] = [];
    const slow = (name: string) => async () => {
      order.push(`${name} in`);
      await sleep(60);
      order.push(`${name} out`);
    };
    await Promise.all([a.run(slow('a')), b.run(slow('b'))]);
    assert.ok(order.join() === 'a in,a out,b in,b out' || order.join() === 'b in,b out,a in,a out', order.join());
    // a crashed process left its lock behind
    mkdirSync(path);
    writeFileSync(join(path, 'owner'), `${hostname()}:${deadPid()}:${Date.now()}`);
    const got = await Promise.race([a.run(async () => 'took it'), sleep(2000).then(() => 'stuck')]);
    assert.equal(got, 'took it');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('without `ps` on the PATH (slim Linux images), checking a recorded process does not throw', () => {
  // Used to fail with "Cannot read properties of undefined (reading 'trim')", which then
  // showed up as the pause note on every resume.
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
  const old = process.env.PATH;
  process.env.PATH = '/nonexistent';
  try {
    const started = processStartedAt(child.pid!);
    const rec = { pid: child.pid!, host: hostname(), startedAt: Date.now() };
    if (existsSync('/proc/stat')) {
      // Linux reads the start time from /proc instead, so the process is still recognised.
      assert.ok(started !== null && Math.abs(started - Date.now()) < 10_000, String(started));
      assert.equal(isRecordedProcess(rec), true);
    } else {
      // Nowhere to read it from: unknown, so never treated as ours (and never killed).
      assert.equal(started, null);
      assert.equal(isRecordedProcess(rec), false);
      assert.equal(recordedProcess(rec), 'unknown', 'something runs under the pid, but whether it is ours can’t be told');
    }
  } finally {
    process.env.PATH = old;
    child.kill('SIGKILL');
  }
});

test('stopping a recorded process never escalates to a later process that got its pid', { skip: process.platform === 'win32' && 'Windows ends the tree at the first signal' }, async () => {
  // Stands in for a pid that went to another process after the recorded one ended: it ignores
  // SIGTERM, and its start time is not the recorded one. Not a group leader, so only the pid is
  // signalled.
  const child = spawn(process.execPath, ['-e', `process.on('SIGTERM', () => {}); console.log('ready'); setTimeout(() => {}, 30000);`], { stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    await new Promise<void>((res) => child.stdout!.once('data', () => res()));
    const started = processStartedAt(child.pid!);
    assert.ok(started !== null);
    const rec = { pid: child.pid!, host: hostname(), startedAt: started - 60_000 };
    assert.equal(recordedProcess(rec), 'other');
    assert.equal(killGroupSync(rec, 200), true, 'the recorded process is gone');
    await new Promise((r) => setTimeout(r, 500)); // a signal would show up by now
    assert.equal(child.exitCode, null, 'and the later one was not killed');
    assert.equal(child.signalCode, null);
  } finally {
    child.kill('SIGKILL');
  }
});

test('the start time in /proc/<pid>/stat is read from field 22, even with spaces and parentheses in the name', () => {
  const stat = '4321 (my (odd) name) S 1 4321 4321 0 -1 4194560 100 0 0 0 5 3 0 0 20 0 1 0 12345 1000 50';
  assert.equal(parseProcStat(stat, 1_700_000_000), 1_700_000_000_000 + 123_450);
  assert.equal(parseProcStat('garbage', 1_700_000_000), null);
});

test('shutdown waits for planning started in the background, so nothing writes to the run after it returns', async () => {
  // A planner that takes a while to give up after being told to stop (a CLI finishing its
  // last write). Shutdown used to return at once, and cleanup then raced git (ENOTEMPTY).
  let finished = false;
  let called = false;
  const slowPlanner: Provider = {
    id: 'slow-planner', label: 'slow planner', kind: 'chat', billing: 'none', defaultModel: null,
    available: async () => ({ ok: true, detail: '' }),
    run: async (req) => {
      called = true;
      await sleep(400); // ignores req.signal on purpose
      finished = true;
      return new MockProvider().run(req);
    },
  };
  const t = setup({ extra: [slowPlanner] });
  let cleaned = false;
  try {
    const run = await t.engine.createRun({ task: 'make a game', providerId: 'slow-planner', wait: false });
    for (let i = 0; i < 100 && !called; i++) await sleep(10);
    assert.ok(called, 'the planner was called');
    await t.engine.shutdown();
    assert.equal(finished, true, 'shutdown returned before the planner had stopped');
    const r = t.store.getRun(run.id)!;
    assert.equal(r.status, 'failed');
    assert.match(r.statusNote ?? '', /shut down before the team was planned/);
    assert.equal(t.store.getAgents(run.id).length, 0, 'a plan that arrives after shutdown is not applied');
    const eventsAtShutdown = t.store.eventsAfter(run.id, 0, 10_000).length;
    await sleep(200);
    assert.equal(t.store.eventsAfter(run.id, 0, 10_000).length, eventsAtShutdown, 'nothing happens after shutdown returned');
    await t.cleanup(); // closes the store and removes the folder; must not race anything
    cleaned = true;
  } finally {
    if (!cleaned) await t.cleanup().catch(() => undefined);
  }
});

test('shutdown does not wait forever for a planner that never stops', async () => {
  const stuck: Provider = {
    id: 'stuck', label: 'stuck', kind: 'chat', billing: 'none', defaultModel: null,
    available: async () => ({ ok: true, detail: '' }),
    // Gives up only long after the cap (a CLI that ignores its stop signal for a while).
    run: () => new Promise((_res, rej) => setTimeout(() => rej(new Error('gave up')), 1500)),
  };
  const t = setup({ extra: [stuck] });
  try {
    await t.engine.createRun({ task: 'x', providerId: 'stuck', wait: false });
    await sleep(100);
    const started = Date.now();
    await t.engine.shutdown({ timeoutMs: 300 });
    assert.ok(Date.now() - started < 2000);
  } finally {
    await t.cleanup();
  }
});
