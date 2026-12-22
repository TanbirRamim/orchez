import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkGit, explainGitFailure, git } from '../src/git.ts';
import { setup } from './helpers.ts';

/**
 * When git itself can't run (on a Mac: the Xcode licence not accepted, or no Command Line
 * Tools), planning used to fail with git's raw output. Orchez now says what to run.
 */

/** A git that fails the way macOS's /usr/bin/git does, before it runs anything. */
function fakeGit(stderr: string, code: number) {
  const dir = mkdtempSync(join(tmpdir(), 'oz-fake-git-'));
  const bin = join(dir, 'git');
  writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' ${JSON.stringify(stderr)} >&2\nexit ${code}\n`);
  chmodSync(bin, 0o755);
  return { bin, done: () => rmSync(dir, { recursive: true, force: true }) };
}

async function withGit<T>(bin: string, fn: () => Promise<T>): Promise<T> {
  const before = process.env.ORCHEZ_GIT;
  process.env.ORCHEZ_GIT = bin;
  try {
    return await fn();
  } finally {
    if (before === undefined) delete process.env.ORCHEZ_GIT;
    else process.env.ORCHEZ_GIT = before;
  }
}

const LICENCE =
  "You have not agreed to the Xcode license agreements. Please run 'sudo xcodebuild -license' from within a Terminal window to review and agree to the Xcode and Apple SDKs license.";
const NO_CLT = 'xcrun: error: invalid active developer path (/Library/Developer/CommandLineTools), missing xcrun at: /Library/Developer/CommandLineTools/usr/bin/xcrun';

test('planning with a git that needs the Xcode licence fails with what to run, not git’s output', { skip: process.platform === 'win32' && 'needs a shell script' }, async () => {
  const g = fakeGit(LICENCE, 69);
  const t = setup();
  try {
    await withGit(g.bin, async () => {
      await assert.rejects(t.engine.createRun({ task: 'make a thing', providerId: 'mock' }));
    });
    const run = t.store.listRuns()[0];
    assert.equal(run.status, 'failed');
    assert.match(run.statusNote ?? '', /Git needs the Xcode licence accepted/);
    assert.match(run.statusNote ?? '', /sudo xcodebuild -license/);
    assert.doesNotMatch(run.statusNote ?? '', /git -c commit\.gpgsign/, 'no raw git command line');
  } finally {
    await t.cleanup();
    g.done();
  }
});

test('the git check says what to do when git is missing, has no Command Line Tools, or needs the licence', { skip: process.platform === 'win32' && 'needs a shell script' }, async () => {
  const noClt = fakeGit(NO_CLT, 1);
  const licence = fakeGit(LICENCE, 69);
  try {
    const a = await withGit(noClt.bin, () => checkGit());
    assert.equal(a.ok, false);
    assert.match(a.detail, /xcode-select --install/);
    const b = await withGit(licence.bin, () => checkGit());
    assert.equal(b.ok, false);
    assert.match(b.detail, /sudo xcodebuild -license/);
    const c = await withGit(join(tmpdir(), 'oz-no-such-git', 'git'), () => checkGit());
    assert.equal(c.ok, false);
    assert.match(c.detail, /isn't installed|not installed/);
    const real = await checkGit();
    assert.equal(real.ok, true, real.detail);
    assert.match(real.detail, /^git version/);
  } finally {
    noClt.done();
    licence.done();
  }
});

test('other git failures are left as they are', () => {
  assert.equal(explainGitFailure('fatal: not a git repository'), null);
  assert.match(explainGitFailure('xcode-select: note: No developer tools were found, requesting install.') ?? '', /xcode-select --install/);
});

test('a missing working folder is not reported as missing git', async () => {
  const r = await git(join(tmpdir(), 'oz-no-such-folder', 'main'), ['status'], { allowFail: true }).catch((e: Error) => e);
  assert.ok(!(r instanceof Error) || !/isn't installed/.test(r.message), String(r instanceof Error ? r.message : ''));
  assert.ok(!(r instanceof Error), 'allowFail still returns the failure');
});

test('git output too large to read: git() stops git and what it started before answering, so the folder is free to delete', { skip: process.platform === 'win32' && 'needs a shell script' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oz-fake-git-'));
  const bin = join(dir, 'git');
  // Like Git for Windows' git.exe, which starts the real git: stopping only the first process
  // leaves the second running, in the folder. Then more output than git() reads (32 MB).
  writeFileSync(bin, `#!/bin/sh\nsleep 30 >/dev/null 2>&1 &\necho $! > "$0.child"\nhead -c 40000000 /dev/zero\nwait\n`);
  chmodSync(bin, 0o755);
  try {
    const r = await withGit(bin, () => git(dir, ['diff'], { allowFail: true }));
    assert.notEqual(r.code, 0);
    const child = Number(readFileSync(`${bin}.child`, 'utf8'));
    const alive = () => {
      try {
        process.kill(child, 0);
        return true;
      } catch {
        return false;
      }
    };
    for (let i = 0; i < 20 && alive(); i++) await new Promise((r) => setTimeout(r, 100));
    assert.equal(alive(), false, 'what git started still runs');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
