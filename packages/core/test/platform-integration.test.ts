import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { UnsafePathError, Workspace, parseFileBlocks, pidAlive, processStartedAt, writeFilesInside } from '../src/index.ts';
import { runProcess } from '../src/providers/util.ts';

// The platform helpers wired into the engine. These run on every OS in CI; the ones about
// process trees are what the Windows job exists for (taskkill /T, the orphan sweep).

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const GIT = process.env.ORCHEZ_GIT || 'git';

async function waitFor(check: () => boolean, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await sleep(50);
  }
  return check();
}

/** A HOME whose global git config is hostile: CRLF conversion on, and a hook that fails every commit. */
function hostileGitHome() {
  const home = mkdtempSync(join(tmpdir(), 'orchez-githome-'));
  const hooks = join(home, 'hooks');
  mkdirSync(hooks);
  const marker = join(home, 'hook-ran');
  writeFileSync(join(hooks, 'pre-commit'), `#!/bin/sh\necho ran > "${marker.replace(/\\/g, '/')}"\nexit 1\n`, { mode: 0o755 });
  writeFileSync(join(home, '.gitconfig'), `[core]\n\tautocrlf = true\n\thooksPath = ${hooks.replace(/\\/g, '/')}\n`);
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.XDG_CONFIG_HOME = join(home, '.config');
  return {
    marker,
    restore() {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(home, { recursive: true, force: true });
    },
  };
}

test('git: a global core.autocrlf=true and global hooks change nothing in a run (LF stays LF, no hook runs)', async () => {
  const env = hostileGitHome();
  const root = mkdtempSync(join(tmpdir(), 'orchez-crlf-'));
  try {
    const ws = new Workspace(root);
    await ws.init('line endings');
    await ws.ensureWorktree('a');
    ws.writeFiles('a', [{ path: 'src/app.js', content: 'one\ntwo\n' }]);
    assert.equal(await ws.commitAll('a', 'add app'), true);
    const res = await ws.integrate('a');
    assert.equal(res.merged, true);
    assert.equal(readFileSync(join(ws.repo, 'src/app.js'), 'utf8'), 'one\ntwo\n');
    assert.equal(readFileSync(join(ws.repo, 'GOAL.md'), 'utf8').includes('\r'), false);
    // A fresh worktree is checked out from main the same way.
    await ws.ensureWorktree('b');
    assert.equal(readFileSync(join(ws.worktree('b'), 'src/app.js'), 'utf8'), 'one\ntwo\n');
    assert.equal(existsSync(env.marker), false, 'a global hook ran');
    // The user's own git commands in main/ don't convert either.
    const own = spawnSync(GIT, ['config', '--local', 'core.autocrlf'], { cwd: ws.repo, encoding: 'utf8' });
    assert.equal(own.stdout.trim(), 'false');
  } finally {
    env.restore();
    rmSync(root, { recursive: true, force: true });
  }
});

test('git: a hook inside the run repository never runs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orchez-hooks-'));
  try {
    const ws = new Workspace(root);
    await ws.init('hooks');
    const marker = join(root, 'ran');
    writeFileSync(join(ws.repo, '.git', 'hooks', 'pre-commit'), `#!/bin/sh\necho x > "${marker.replace(/\\/g, '/')}"\nexit 1\n`, { mode: 0o755 });
    assert.equal(await ws.commitToMain([{ path: '.team/notes.md', content: 'hi\n' }], 'notes'), true);
    assert.equal(existsSync(marker), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('git: removing a worktree that git refuses to remove still removes it, and the registration is pruned', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orchez-wtrm-'));
  try {
    const ws = new Workspace(root);
    await ws.init('remove');
    const wt = await ws.ensureWorktree('a');
    // Without its .git file `git worktree remove --force` fails, as it does on Windows while a file is held open.
    rmSync(join(wt, '.git'));
    await ws.removeWorktree('a');
    assert.equal(existsSync(wt), false);
    const list = spawnSync(GIT, ['worktree', 'list', '--porcelain'], { cwd: ws.repo, encoding: 'utf8' }).stdout;
    assert.doesNotMatch(list, /worktrees[\\/]a\b/);
    // and it can be made again
    await ws.ensureWorktree('a');
    assert.ok(existsSync(join(ws.worktree('a'), 'GOAL.md')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('agent file paths: Windows device names, trailing dots/spaces and forbidden characters are refused, and nothing is written', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchez-names-'));
  try {
    for (const p of ['CON', 'src/nul.txt', 'docs/COM1.md', 'aux/readme.md', 'notes.', 'dir /a.txt', 'a?.md', 'LPT9']) {
      assert.throws(() => writeFilesInside(dir, [{ path: 'ok.txt', content: 'x' }, { path: p, content: 'x' }]), UnsafePathError, p);
    }
    assert.deepEqual(readdirSync(dir), []);
    assert.deepEqual(writeFilesInside(dir, [{ path: 'src/console.ts', content: 'x' }, { path: 'CONTRIBUTING.md', content: 'y' }]), ['src/console.ts', 'CONTRIBUTING.md']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('commitToMain stages the top folder of a path written with backslashes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orchez-sep-'));
  try {
    const ws = new Workspace(root);
    await ws.init('sep');
    assert.equal(await ws.commitToMain([{ path: '.team\\board.md', content: 'b\n' }], 'board'), true);
    const files = spawnSync(GIT, ['ls-files'], { cwd: ws.repo, encoding: 'utf8' }).stdout;
    assert.match(files, /^\.team\/board\.md$/m);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('file blocks with Windows line endings parse like LF ones (no stray \\r, fences removed)', () => {
  const lf = '<file path="a.py">\n```python\nprint(1)\n```\n</file>\n<report>{"status":"done"}</report>';
  const crlf = lf.replace(/\n/g, '\r\n');
  const [a] = parseFileBlocks(lf);
  const [b] = parseFileBlocks(crlf);
  assert.equal(a.content, 'print(1)\n');
  assert.equal(b.path, 'a.py');
  assert.equal(b.content.replace(/\r\n/g, '\n'), 'print(1)\n');
  assert.ok(!b.content.startsWith('\r'), 'no \\r left from the opening line');
});

test('processStartedAt on Windows asks PowerShell instead of giving up (so orphans are found after a crash)', () => {
  const calls: string[] = [];
  const t = processStartedAt(process.pid, {
    platform: 'win32',
    run: (cmd, args) => {
      calls.push(cmd + ' ' + args.join(' '));
      return { status: 0, stdout: '2026-12-19T10:00:00.0000000Z\r\n' };
    },
  });
  assert.equal(t, Date.parse('2026-12-19T10:00:00Z'));
  assert.match(calls[0], /^powershell\.exe .*Get-Process -Id \d+/);
});

// A child that starts a grandchild, writes the grandchild's pid, then hangs or exits.
const FAMILY = `
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
fs.writeFileSync(process.argv[1], String(g.pid));
if (process.argv[2] === 'exit') setTimeout(() => process.exit(0), 200);
else setInterval(() => {}, 1000);
`;

for (const how of ['abort', 'exit'] as const) {
  test(`runProcess: ${how === 'abort' ? 'aborting' : 'the CLI exiting'} also stops what it started (process tree)`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orchez-tree-'));
    const pidFile = join(dir, 'grandchild.pid');
    const ac = new AbortController();
    let grandchild = 0;
    try {
      const run = runProcess({ cmd: process.execPath, args: ['-e', FAMILY, pidFile, how], signal: ac.signal, killGraceMs: 500 });
      assert.ok(await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').length > 0), 'grandchild started');
      grandchild = Number(readFileSync(pidFile, 'utf8'));
      assert.ok(pidAlive(grandchild));
      if (how === 'abort') ac.abort();
      const res = await run;
      assert.equal(res.aborted, how === 'abort');
      assert.ok(await waitFor(() => !pidAlive(grandchild), 8000), 'grandchild survived');
    } finally {
      if (grandchild && pidAlive(grandchild)) process.kill(grandchild, 'SIGKILL');
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

// windowsHide: true for console programs (no window flashing up per agent turn on Windows);
// false, said explicitly, only where a window must show (the editor, the file manager).
test('every spawn, spawnSync and execFile in the app decides about windowsHide', () => {
  const repo = join(dirname(fileURLToPath(import.meta.url)), '../../..');
  const roots = ['packages/core/src', 'apps/daemon/src', 'apps/cli/src'].map((r) => join(repo, r));
  const offenders: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, name.name);
      if (name.isDirectory()) walk(p);
      else if (/\.tsx?$/.test(name.name)) check(p);
    }
  };
  const check = (file: string) => {
    const text = readFileSync(file, 'utf8');
    for (const m of text.matchAll(/(?<!function )\b(spawn|spawnSync|execFile|execFileSync)\(/g)) {
      // the call's text up to its closing parenthesis
      let depth = 0;
      let i = m.index! + m[0].length - 1;
      for (; i < text.length; i++) {
        if (text[i] === '(') depth++;
        else if (text[i] === ')' && --depth === 0) break;
      }
      const call = text.slice(m.index!, i + 1);
      if (!/windowsHide/.test(call)) offenders.push(`${relative(repo, file)}: ${call.split('\n')[0].slice(0, 90)}`);
    }
  };
  for (const r of roots) walk(r);
  assert.deepEqual(offenders, []);
});
