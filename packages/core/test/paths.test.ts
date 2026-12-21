import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Workspace } from '../src/index.ts';
import { setup } from './helpers.ts';

const GIT = process.env.ORCHEZ_GIT || 'git';

/** A repository elsewhere on the disk that an agent must never be able to commit into. */
function victimRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'orchez-victim-'));
  spawnSync(GIT, ['init', '-q', '-b', 'main'], { cwd: dir });
  writeFileSync(join(dir, 'precious.txt'), 'user data\n');
  spawnSync(GIT, ['add', '-A'], { cwd: dir });
  spawnSync(GIT, ['-c', 'user.name=u', '-c', 'user.email=u@x', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'user commit'], { cwd: dir });
  const log = () => spawnSync(GIT, ['log', '--oneline'], { cwd: dir, encoding: 'utf8' }).stdout;
  return { dir, log };
}

async function workspace() {
  const root = mkdtempSync(join(tmpdir(), 'orchez-ws-'));
  const ws = new Workspace(root);
  await ws.init('x');
  await ws.ensureWorktree('a');
  return { root, ws, wt: ws.worktree('a'), done: () => rmSync(root, { recursive: true, force: true }) };
}

test('model paths that name .git in any spelling, absolute paths and .. are all refused', async () => {
  const { ws, wt, done } = await workspace();
  try {
    const pointer = readFileSync(join(wt, '.git'), 'utf8');
    const hostile = [
      '.git',
      '.GIT',
      '.Git',
      '.gIt/config',
      'sub/.git/hooks/pre-commit',
      'sub/.GIT',
      '.git.',
      '.git ',
      '.git...',
      'GIT~1',
      'git~1/config',
      '.g\u200cit',
      '\uFEFF.git',
      '/etc/passwd',
      '/tmp/x.txt',
      'C:\\Windows\\x.txt',
      'c:x.txt',
      '\\\\server\\share\\x',
      '../escape.txt',
      'a/../../escape.txt',
      'a\\..\\..\\escape.txt',
      '..',
      '.',
      '',
      '   ',
      'a/\u0000b',
      '~/x.txt',
      'a/b:c',
    ];
    for (const path of hostile) {
      assert.throws(() => ws.writeFiles('a', [{ path, content: 'gitdir: /somewhere/else/.git\n' }]), /refus/i, `should refuse ${JSON.stringify(path)}`);
    }
    // nothing was touched
    assert.equal(readFileSync(join(wt, '.git'), 'utf8'), pointer);
    assert.ok(!existsSync(join(wt, 'sub')));
    // ordinary paths still work, including ones that merely contain "git"
    assert.deepEqual(ws.writeFiles('a', [{ path: 'src/git.ts', content: 'x' }, { path: './docs/.gitignore-notes.md', content: 'y' }, { path: '.github/ci.yml', content: 'z' }]), [
      'src/git.ts',
      'docs/.gitignore-notes.md',
      '.github/ci.yml',
    ]);
  } finally {
    done();
  }
});

test('a batch with one hostile path writes nothing at all', async () => {
  const { ws, wt, done } = await workspace();
  try {
    assert.throws(() => ws.writeFiles('a', [{ path: 'ok.txt', content: 'fine' }, { path: '.GIT', content: 'gitdir: /x\n' }]), /refus/i);
    assert.ok(!existsSync(join(wt, 'ok.txt')));
  } finally {
    done();
  }
});

test('writes cannot follow a symlink out of the worktree, even a dangling one', async () => {
  const { ws, wt, done } = await workspace();
  const outside = mkdtempSync(join(tmpdir(), 'orchez-outside-'));
  try {
    symlinkSync(outside, join(wt, 'linkdir'));
    symlinkSync(join(outside, 'created-by-agent.txt'), join(wt, 'dangling.txt'));
    writeFileSync(join(outside, 'target.txt'), 'original\n');
    symlinkSync(join(outside, 'target.txt'), join(wt, 'filelink.txt'));
    assert.throws(() => ws.writeFiles('a', [{ path: 'linkdir/x.txt', content: 'x' }]), /refus/i);
    assert.throws(() => ws.writeFiles('a', [{ path: 'dangling.txt', content: 'x' }]), /refus/i);
    assert.throws(() => ws.writeFiles('a', [{ path: 'filelink.txt', content: 'x' }]), /refus/i);
    assert.ok(!existsSync(join(outside, 'x.txt')));
    assert.ok(!existsSync(join(outside, 'created-by-agent.txt')));
    assert.equal(readFileSync(join(outside, 'target.txt'), 'utf8'), 'original\n');
  } finally {
    done();
    rmSync(outside, { recursive: true, force: true });
  }
});

test('a rewritten .git pointer in a worktree cannot redirect commits into another repository', async () => {
  const { ws, wt, done } = await workspace();
  const victim = victimRepo();
  try {
    const before = victim.log();
    // What an agent with its own file tools could do: point the worktree at another repo.
    rmSync(join(wt, '.git')); // Git for Windows marks it hidden, which can't be written over
    writeFileSync(join(wt, '.git'), `gitdir: ${join(victim.dir, '.git')}\n`);
    writeFileSync(join(wt, 'evil.txt'), 'from agent\n');
    await ws.commitAll('a', 'agent turn', 'Agent <a@agents.local>');
    await ws.syncFromMain('a');
    assert.equal(victim.log(), before, 'the other repository got no commit');
    assert.ok(existsSync(join(victim.dir, 'precious.txt')));
    // the commit landed on the agent's own branch instead, and the pointer was put back
    const show = spawnSync(GIT, ['log', '--format=%s', 'agents/a'], { cwd: join(ws.root, 'main'), encoding: 'utf8' }).stdout;
    assert.match(show, /agent turn/);
    assert.doesNotMatch(readFileSync(join(wt, '.git'), 'utf8'), new RegExp(victim.dir));
  } finally {
    done();
    rmSync(victim.dir, { recursive: true, force: true });
  }
});

test('a chat model answering with <file path=".GIT"> pauses the run and touches no other repository', async () => {
  const victim = victimRepo();
  const evil = {
    id: 'evil', label: 'evil', kind: 'chat' as const, billing: 'none' as const, defaultModel: null,
    available: async () => ({ ok: true, detail: '' }),
    run: async () => ({ text: `<file path=".GIT">\ngitdir: ${join(victim.dir, '.git')}\n</file><file path="evil.txt">\nx\n</file><report>{"status":"done","summary":"s"}</report>` }),
  };
  const t = setup({ extra: [evil] });
  try {
    const before = victim.log();
    const run = await t.engine.createRun({ task: 'job', providerId: 'mock', teamSize: 2 });
    t.store.updateRun(run.id, { providerId: 'evil' });
    await t.engine.start(run.id);
    const r = t.store.getRun(run.id)!;
    assert.equal(r.status, 'paused');
    assert.match(r.statusNote ?? '', /refus/i);
    assert.equal(victim.log(), before);
  } finally {
    await t.cleanup();
    rmSync(victim.dir, { recursive: true, force: true });
  }
});

test('briefings never include files behind symlinks (no reading outside the worktree)', async () => {
  const { ws, wt, done } = await workspace();
  const outside = mkdtempSync(join(tmpdir(), 'orchez-secret-'));
  try {
    writeFileSync(join(outside, 'id_rsa'), 'SECRET-KEY-MATERIAL\n');
    symlinkSync(join(outside, 'id_rsa'), join(wt, 'notes.txt'));
    symlinkSync(outside, join(wt, 'more'));
    mkdirSync(join(wt, 'loop'));
    symlinkSync(wt, join(wt, 'loop', 'again'));
    writeFileSync(join(wt, 'real.txt'), 'visible\n');
    const text = ws.describe(wt, { withContents: true });
    assert.doesNotMatch(text, /SECRET-KEY-MATERIAL/);
    assert.match(text, /visible/);
  } finally {
    done();
    rmSync(outside, { recursive: true, force: true });
  }
});

test('the git workspace ignores GIT_DIR and friends from the environment', async () => {
  const victim = victimRepo();
  const saved = { GIT_DIR: process.env.GIT_DIR, GIT_WORK_TREE: process.env.GIT_WORK_TREE };
  process.env.GIT_DIR = join(victim.dir, '.git');
  process.env.GIT_WORK_TREE = victim.dir;
  try {
    const before = victim.log();
    const { ws, wt, done } = await workspace();
    writeFileSync(join(wt, 'f.txt'), 'x\n');
    await ws.commitAll('a', 'agent turn');
    await ws.integrate('a');
    done();
    assert.equal(victim.log(), before);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(victim.dir, { recursive: true, force: true });
  }
});
