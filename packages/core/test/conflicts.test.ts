import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Workspace, type Provider, type ProviderRequest } from '../src/index.ts';
import { setup } from './helpers.ts';

const GIT = process.env.ORCHEZ_GIT || 'git';
const MARKERS = /^(<{7}|>{7})( |$)/m;

function scripted(id: string, reply: (req: ProviderRequest, n: number) => string, latencyMs = 0): Provider & { calls: ProviderRequest[] } {
  const calls: ProviderRequest[] = [];
  return {
    id, label: id, kind: 'chat', billing: 'none', defaultModel: null, calls,
    available: async () => ({ ok: true, detail: '' }),
    run: async (req) => {
      calls.push(req);
      if (latencyMs) await new Promise((r) => setTimeout(r, latencyMs));
      return { text: reply(req, calls.length) };
    },
  };
}
const me = (req: ProviderRequest) => /Remember: you are .*? \(`([^`]+)`\)/.exec(req.prompt)![1];

/** Every file in main's checkout and every committed version on main, scanned for markers. */
function mainHasMarkers(repo: string): string[] {
  const hits: string[] = [];
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      if (n === '.git') continue;
      const p = join(d, n);
      if (statSync(p).isDirectory()) walk(p);
      else if (MARKERS.test(readFileSync(p, 'utf8'))) hits.push(p);
    }
  };
  walk(repo);
  const grep = spawnSync(GIT, ['log', '-p', '--format=', 'main'], { cwd: repo, encoding: 'utf8', maxBuffer: 64 << 20 }).stdout;
  if (/^\+(<{7}|>{7})( |$)/m.test(grep)) hits.push('main history');
  return hits;
}

async function twoAgentsConflict() {
  const root = mkdtempSync(join(tmpdir(), 'orchez-cf-'));
  const ws = new Workspace(root);
  await ws.init('x');
  await ws.ensureWorktree('a');
  await ws.ensureWorktree('b');
  writeFileSync(join(ws.worktree('a'), 'f.txt'), 'A\n');
  await ws.commitAll('a', 'a');
  await ws.integrate('a');
  writeFileSync(join(ws.worktree('b'), 'f.txt'), 'B\n');
  await ws.commitAll('b', 'b');
  return { ws, done: () => rmSync(root, { recursive: true, force: true }) };
}

test('an agent that ignores a conflict never gets markers into main, and the task is not marked done', async () => {
  // Both agents write shared.txt at the same time; neither ever resolves the conflict.
  const p = scripted('lazy', (req) => {
    if (!/Your turn: T[12]\b/.test(req.prompt)) return '<report>{"status":"done","summary":"ok"}</report>';
    return `<file path="shared.txt">\nline from ${me(req)}\n</file><report>{"status":"done","summary":"wrote"}</report>`;
  }, 30);
  const t = setup({ extra: [p] });
  try {
    const run = await t.engine.createRun({ task: 'job', providerId: 'mock', teamSize: 3, settings: { parallel: 3 } });
    t.store.updateRun(run.id, { providerId: 'lazy' });
    for (const task of t.store.getTasks(run.id)) t.store.updateTask(run.id, task.id, { reviewer: null, dependsOn: [] });
    await t.engine.start(run.id);
    const r = t.store.getRun(run.id)!;
    assert.deepEqual(mainHasMarkers(join(run.workspace, 'main')), [], 'main never contains conflict markers');
    assert.notEqual(r.status, 'done', 'a run with unresolved markers is not "done"');
    const stuck = t.store.getTasks(run.id).filter((x) => x.status === 'blocked');
    assert.equal(stuck.length, 1, 'the task whose markers were never resolved waits for the user');
    assert.match(stuck[0].note ?? '', /conflict markers/i);
    assert.match(r.statusNote ?? '', /Waiting for you/);
    // the agent was told about the markers on every retry
    const retries = p.calls.filter((c) => /Your turn: FIX/.test(c.prompt));
    assert.ok(retries.length >= 1);
    assert.ok(retries.every((c) => /conflict markers/.test(c.prompt) && /shared\.txt/.test(c.prompt)));
  } finally {
    await t.cleanup();
  }
});

test('after an interrupted conflict turn, the next sync still reports the files with markers', async () => {
  const { ws, done } = await twoAgentsConflict();
  try {
    const first = await ws.syncFromMain('b');
    assert.deepEqual(first.conflicts, ['f.txt']);
    // the turn crashes here; the next turn syncs again
    const second = await ws.syncFromMain('b');
    assert.deepEqual(second.conflicts, ['f.txt'], 'the markers are still reported');
    // once resolved, they are not
    writeFileSync(join(ws.worktree('b'), 'f.txt'), 'A and B\n');
    assert.deepEqual((await ws.syncFromMain('b')).conflicts, []);
  } finally {
    done();
  }
});

test('integrate refuses a branch that still has conflict markers and leaves main alone', async () => {
  const { ws, done } = await twoAgentsConflict();
  try {
    await ws.syncFromMain('b'); // commits the markers on agents/b
    const before = await ws.head();
    const r = await ws.integrate('b');
    assert.equal(r.merged, false);
    assert.deepEqual(r.markers, ['f.txt']);
    assert.equal(await ws.head(), before);
    assert.deepEqual(mainHasMarkers(ws.repo), []);
  } finally {
    done();
  }
});

test('lines of equals signs or arrows in ordinary text are not mistaken for conflicts', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orchez-cf-'));
  const ws = new Workspace(root);
  try {
    await ws.init('x');
    await ws.ensureWorktree('a');
    writeFileSync(join(ws.worktree('a'), 'README.md'), 'Title\n=======\n\nSome text\n\n>>>>>>>this is a quote style\n');
    await ws.commitAll('a', 'docs');
    const r = await ws.integrate('a');
    assert.equal(r.merged, true);
    assert.deepEqual(r.markers, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a file the user left in main/ that an agent also writes pauses the run with a clear note, not fake conflicts', async () => {
  const { mkdirSync, unlinkSync } = await import('node:fs');
  const { MockProvider } = await import('../src/index.ts');
  const t = setup({ extra: [new MockProvider({ id: 'm2', latencyMs: 0, strictReview: false })] });
  try {
    const run = await t.engine.createRun({ task: 'job', providerId: 'mock', teamSize: 2 });
    t.store.updateRun(run.id, { providerId: 'm2' });
    mkdirSync(join(run.workspace, 'main', 'work'), { recursive: true });
    writeFileSync(join(run.workspace, 'main', 'work', 'T1.md'), 'my own notes\n');
    await t.engine.start(run.id);
    const r = t.store.getRun(run.id)!;
    assert.equal(r.status, 'paused');
    assert.match(r.statusNote ?? '', /unsaved changes in main\/.*work\/T1\.md/);
    const ev = t.store.eventsAfter(run.id, 0, 10_000);
    assert.equal(ev.filter((e) => e.type === 'git.conflict').length, 0, 'no fake conflicts');
    assert.ok(r.turnsUsed <= 2, `stopped right away (${r.turnsUsed} turns)`);
    assert.equal(readFileSync(join(run.workspace, 'main', 'work', 'T1.md'), 'utf8'), 'my own notes\n', "the user's file is untouched");
    // the user moves their file away and resumes: the work merges and the run finishes
    unlinkSync(join(run.workspace, 'main', 'work', 'T1.md'));
    await t.engine.start(run.id);
    assert.equal(t.store.getRun(run.id)!.status, 'done', t.store.getRun(run.id)!.statusNote ?? '');
    assert.match(readFileSync(join(run.workspace, 'main', 'work', 'T1.md'), 'utf8'), /Written by builder/);
  } finally {
    await t.cleanup();
  }
});

test('an edited tracked file in main/ pauses the run before any turn is spent; Finder litter does not', async () => {
  const t = setup({ mock: { strictReview: false } });
  try {
    const run = await t.engine.createRun({ task: 'job', providerId: 'mock', teamSize: 2 });
    const main = join(run.workspace, 'main');
    writeFileSync(join(main, '.DS_Store'), 'finder');
    writeFileSync(join(main, 'GOAL.md'), '# Goal\n\nmy edit\n');
    await t.engine.start(run.id);
    const r = t.store.getRun(run.id)!;
    assert.equal(r.status, 'paused');
    assert.equal(r.turnsUsed, 0);
    assert.match(r.statusNote ?? '', /GOAL\.md/);
    assert.doesNotMatch(r.statusNote ?? '', /DS_Store/);
    spawnSync(GIT, ['checkout', '--', 'GOAL.md'], { cwd: main });
    await t.engine.start(run.id);
    assert.equal(t.store.getRun(run.id)!.status, 'done');
  } finally {
    await t.cleanup();
  }
});
