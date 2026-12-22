import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Workspace, git } from '../src/git.ts';

const fresh = async () => {
  const root = mkdtempSync(join(tmpdir(), 'pg-ws-'));
  const ws = new Workspace(root);
  await ws.init('make a thing');
  return { ws, root, done: () => rmSync(root, { recursive: true, force: true }) };
};

test('agents work in separate worktrees and merge into main', async () => {
  const { ws, done } = await fresh();
  try {
    await ws.syncFromMain('a');
    await ws.syncFromMain('b');
    writeFileSync(join(ws.worktree('a'), 'a.txt'), 'from a\n');
    writeFileSync(join(ws.worktree('b'), 'b.txt'), 'from b\n');
    assert.equal(existsSync(join(ws.worktree('a'), 'b.txt')), false, 'b work is invisible to a before merge');
    await ws.commitAll('a', 'a work', 'A <a@agents.local>');
    await ws.commitAll('b', 'b work');
    assert.deepEqual((await ws.integrate('a')).merged, true);
    assert.deepEqual((await ws.integrate('b')).merged, true);
    assert.equal(readFileSync(join(ws.repo, 'a.txt'), 'utf8'), 'from a\n');
    assert.equal(readFileSync(join(ws.repo, 'b.txt'), 'utf8'), 'from b\n');
    // next sync brings b's work to a
    await ws.syncFromMain('a');
    assert.equal(existsSync(join(ws.worktree('a'), 'b.txt')), true);
    const log = (await git(ws.repo, ['log', '--format=%an', '-n', '5'])).stdout;
    assert.match(log, /\bA\b/);
  } finally {
    done();
  }
});

test('conflicts leave main untouched and are handed to the agent', async () => {
  const { ws, done } = await fresh();
  try {
    await ws.syncFromMain('a');
    await ws.syncFromMain('b');
    writeFileSync(join(ws.worktree('a'), 'same.txt'), 'A version\n');
    writeFileSync(join(ws.worktree('b'), 'same.txt'), 'B version\n');
    await ws.commitAll('a', 'a');
    await ws.commitAll('b', 'b');
    assert.equal((await ws.integrate('a')).merged, true);
    const r = await ws.integrate('b');
    assert.equal(r.merged, false);
    assert.deepEqual(r.conflicts, ['same.txt']);
    assert.equal(readFileSync(join(ws.repo, 'same.txt'), 'utf8'), 'A version\n');
    const status = (await git(ws.repo, ['status', '--porcelain'])).stdout.trim();
    assert.equal(status, '', 'main is clean after the aborted merge');
    const s = await ws.syncFromMain('b');
    assert.deepEqual(s.conflicts, ['same.txt']);
    assert.match(readFileSync(join(ws.worktree('b'), 'same.txt'), 'utf8'), /<<<<<<<[\s\S]*>>>>>>>/);
    writeFileSync(join(ws.worktree('b'), 'same.txt'), 'A and B\n');
    await ws.commitAll('b', 'resolve');
    assert.equal((await ws.integrate('b')).merged, true);
    assert.equal(readFileSync(join(ws.repo, 'same.txt'), 'utf8'), 'A and B\n');
  } finally {
    done();
  }
});

test('chat-model file writes cannot escape the worktree', async () => {
  const { ws, done } = await fresh();
  try {
    await ws.syncFromMain('a');
    assert.deepEqual(ws.writeFiles('a', [{ path: 'src/x.js', content: '1' }]), ['src/x.js']);
    for (const bad of ['../evil.txt', '/etc/passwd', '.git/config', 'src/../../x']) {
      assert.throws(() => ws.writeFiles('a', [{ path: bad, content: 'x' }]), /refusing to write/, bad);
    }
  } finally {
    done();
  }
});

test('describe lists files and inlines small text files', async () => {
  const { ws, done } = await fresh();
  try {
    await ws.syncFromMain('a');
    ws.writeFiles('a', [{ path: 'index.html', content: '<p>hi</p>' }, { path: '.team/x.md', content: 'skip' }]);
    const d = ws.describe(ws.worktree('a'), { withContents: true, skip: ['.team/'] });
    assert.match(d, /- index\.html/);
    assert.match(d, /<current path="index.html">\n<p>hi<\/p>/);
    assert.doesNotMatch(d, /\.team/);
    assert.doesNotMatch(ws.describe(ws.worktree('a'), { withContents: false }), /<current/);
  } finally {
    done();
  }
});

test('the result preview reads the file it checked: a symbolic link put there after the check is refused at open', async () => {
  const { readFileNoFollow } = await import('../src/index.ts');
  const { mkdtempSync, rmSync, symlinkSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'orchez-nofollow-'));
  try {
    writeFileSync(join(dir, 'secret.txt'), 'outside');
    symlinkSync(join(dir, 'secret.txt'), join(dir, 'link.txt'));
    writeFileSync(join(dir, 'ok.txt'), 'inside');
    assert.equal(readFileNoFollow(join(dir, 'link.txt'), 1000), null);
    assert.deepEqual(readFileNoFollow(join(dir, 'ok.txt'), 1000), { size: 6, text: 'inside' });
    assert.deepEqual(readFileNoFollow(join(dir, 'ok.txt'), 3), { size: 6, text: '' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the task that last changed a file reads file names literally, not as patterns', async () => {
  const { ws, done } = await fresh();
  try {
    await ws.commitToMain([{ path: '[id].js', content: 'x' }], 'T1: the page script');
    await ws.commitToMain([{ path: 'i.js', content: 'y' }], 'T2: another script');
    assert.equal(await ws.lastTaskToChange(['T1', 'T2'], ['[id].js']), 'T1');
    assert.equal(await ws.lastTaskToChange(['T1', 'T2'], '*.js'), null);
  } finally {
    done();
  }
});

test('the task that last changed a file sees deletions, and can read a branch other than main', async () => {
  const { ws, done } = await fresh();
  try {
    await ws.commitToMain([{ path: 'app.js', content: 'x' }], 'T1: the page script');
    await ws.commitToMain([{ path: 'app.js', content: null }], 'T2: tidy up');
    assert.equal(await ws.lastTaskToChange(['T1', 'T2'], ['app.js']), 'T2');
    await git(ws.repo, ['branch', 'before', 'HEAD~1']);
    await ws.commitToMain([{ path: 'app.js', content: 'z' }], 'T3: put it back');
    assert.equal(await ws.lastTaskToChange(['T1', 'T2', 'T3'], ['app.js']), 'T3');
    assert.equal(await ws.lastTaskToChange(['T1', 'T2', 'T3'], ['app.js'], 'before'), 'T1');
  } finally {
    done();
  }
});

test('a commit or merge through Orchez starts no background git upkeep, which could lock files in a folder being deleted', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pg-upkeep-'));
  try {
    const id = ['-c', 'user.name=T', '-c', 'user.email=t@example.com'];
    await git(dir, ['init', '-q', '-b', 'trunk']);
    writeFileSync(join(dir, 'a.txt'), '1\n');
    await git(dir, ['add', '-A']);
    await git(dir, [...id, 'commit', '-q', '-m', 'one']);
    await git(dir, ['checkout', '-q', '-b', 'side']);
    writeFileSync(join(dir, 'a.txt'), '2\n');
    await git(dir, [...id, 'commit', '-qam', 'two']);
    await git(dir, ['checkout', '-q', 'trunk']);
    const traced = await git(dir, [...id, 'merge', '-q', '--no-edit', 'side'], { env: { GIT_TRACE: '1' } });
    assert.equal(traced.code, 0, traced.stderr);
    assert.match(traced.stderr, /built-in: git merge/, 'the trace is on');
    assert.doesNotMatch(traced.stderr, /maintenance run|\bgc --auto/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
