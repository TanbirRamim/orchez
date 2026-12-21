import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, posix as posixPath, win32 } from 'node:path';
import { canonicalPath, gitCommand } from '../src/git.ts';
import { READ_CHECK, resolveInside, writeFilesInside } from '../src/safe-path.ts';
import {
  cmdQuote,
  emptyHooksDir,
  fileManagerCommand,
  findExecutable,
  gitPlatformConfig,
  guiPath,
  killTree,
  npmShimTarget,
  onShutdown,
  planSpawn,
  portableNameProblem,
  shellCommand,
  sweepStaleHooksDirs,
  sweepTree,
  windowsDescendantsScript,
  windowsStartedAt,
  type Runner,
} from '../src/platform/index.ts';

// Everything here runs on any OS: the platform is passed in, and the file system and the
// commands that would run are fakes. The real Windows behaviour is checked by the CI matrix.

const winFiles = (...paths: string[]) => {
  const set = new Set(paths.map((p) => p.toLowerCase()));
  return (p: string) => set.has(p.toLowerCase());
};

// ---------------------------------------------------------------------------
// which() with PATHEXT

test('findExecutable skips relative PATH entries, which would name another file in the agent folder', () => {
  const winEnv = { Path: '.;node_modules\\.bin;C:\\bin', PATHEXT: '.EXE' };
  const win = winFiles('.\\git.exe', 'node_modules\\.bin\\git.exe', 'C:\\bin\\git.exe');
  assert.equal(findExecutable('git', { platform: 'win32', env: winEnv, isExecutable: win }), 'C:\\bin\\git.exe');
  const posixHas = (p: string) => p === 'bin/git' || p === '/usr/bin/git';
  assert.equal(findExecutable('git', { platform: 'linux', env: { PATH: 'bin:/usr/bin' }, isExecutable: posixHas }), '/usr/bin/git');
  assert.equal(findExecutable('git', { platform: 'linux', env: { PATH: 'bin' }, isExecutable: posixHas }), null);
});

test('gitCommand is a full path on Windows, and one that fails like a missing git when git is not on PATH', () => {
  assert.equal(gitCommand('linux', { PATH: '/usr/bin' }), 'git');
  assert.equal(gitCommand('linux', { PATH: '/usr/bin', ORCHEZ_GIT: '/opt/git' }), '/opt/git');
  assert.equal(gitCommand('linux', { PATH: '/usr/bin', ORCHEZ_GIT: 'tools/git' }), posixPath.resolve('tools/git'), 'never relative to an agent folder');
  const missing = gitCommand('win32', { Path: 'Z:\\nowhere-orchez-test', PATHEXT: '.EXE', SystemRoot: 'C:\\Windows' });
  assert.ok(win32.isAbsolute(missing), missing);
  assert.match(missing, /git\.exe$/);
});

test('gitCommand on Windows takes git.exe, never a git.cmd wrapper earlier on PATH (it would need a shell)', { skip: process.platform !== 'win32' && 'needs real Windows paths' }, () => {
  const root = mkdtempSync(join(tmpdir(), 'orchez-gitcmd-'));
  try {
    mkdirSync(join(root, 'a'));
    mkdirSync(join(root, 'b'));
    writeFileSync(join(root, 'a', 'git.cmd'), '@echo off');
    writeFileSync(join(root, 'b', 'git.exe'), '');
    assert.equal(gitCommand('win32', { Path: `${join(root, 'a')};${join(root, 'b')}`, PATHEXT: '.COM;.EXE;.BAT;.CMD' }), join(root, 'b', 'git.exe'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('canonicalPath: one spelling per folder, and the plain realpath where the native one fails (some Windows volumes)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchez-canon-'));
  try {
    const failing = () => {
      throw Object.assign(new Error('EISDIR: illegal operation on a directory, realpath'), { code: 'EISDIR' });
    };
    assert.equal(canonicalPath(dir, 'linux', failing), realpathSync(dir));
    assert.equal(canonicalPath(dir, 'linux'), realpathSync.native(dir));
    // Windows: no case, and backslashes whichever realpath answered
    assert.equal(canonicalPath(dir, 'win32', () => 'C:/Users/RunnerAdmin/Temp/X'), 'c:\\users\\runneradmin\\temp\\x');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('findExecutable on Windows tries PATHEXT and skips the extensionless sh script npm also installs', () => {
  const env = { Path: 'C:\\npm;C:\\bin', PATHEXT: '.COM;.EXE;.BAT;.CMD' };
  const isExecutable = winFiles('C:\\npm\\claude', 'C:\\npm\\claude.cmd', 'C:\\npm\\claude.ps1');
  assert.equal(findExecutable('claude', { platform: 'win32', env, isExecutable }), 'C:\\npm\\claude.cmd');
});

test('findExecutable on Windows prefers .exe over .cmd in the same folder, in PATHEXT order', () => {
  const env = { PATH: 'C:\\a', PATHEXT: '.COM;.EXE;.BAT;.CMD' };
  assert.equal(findExecutable('codex', { platform: 'win32', env, isExecutable: winFiles('C:\\a\\codex.cmd', 'C:\\a\\codex.exe') }), 'C:\\a\\codex.exe');
});

test('findExecutable on Windows: a name with a known extension is used as is; an unknown name is not found', () => {
  const env = { PATH: 'C:\\a;"C:\\Program Files\\Git\\cmd"', PATHEXT: '.EXE;.CMD' };
  const isExecutable = winFiles('C:\\Program Files\\Git\\cmd\\git.exe', 'C:\\a\\claude');
  assert.equal(findExecutable('git.exe', { platform: 'win32', env, isExecutable }), 'C:\\Program Files\\Git\\cmd\\git.exe');
  assert.equal(findExecutable('claude', { platform: 'win32', env, isExecutable }), null);
});

test('findExecutable on Windows falls back to the default PATHEXT when it is unset', () => {
  assert.equal(findExecutable('agy', { platform: 'win32', env: { PATH: 'C:\\x' }, isExecutable: winFiles('C:\\x\\agy.bat') }), 'C:\\x\\agy.bat');
});

test('findExecutable: a configured Windows path (backslashes, drive letter) is checked directly, not looked up on PATH', () => {
  const env = { PATH: 'C:\\npm', PATHEXT: '.EXE;.CMD' };
  const isExecutable = winFiles('C:\\Tools\\claude.exe', 'C:\\npm\\claude.cmd');
  assert.equal(findExecutable('C:\\Tools\\claude.exe', { platform: 'win32', env, isExecutable }), 'C:\\Tools\\claude.exe');
  assert.equal(findExecutable('C:\\Tools\\claude', { platform: 'win32', env, isExecutable }), 'C:\\Tools\\claude.exe');
  assert.equal(findExecutable('C:\\Missing\\claude.exe', { platform: 'win32', env, isExecutable }), null);
  // relative: checked from Orchez's folder and returned as a full path from there, so it can't
  // become a file in the agent's folder when the CLI starts there
  assert.equal(findExecutable('tools\\claude.exe', { platform: 'win32', env, isExecutable: winFiles('tools\\claude.exe') }), win32.resolve('tools\\claude.exe'));
});

test('findExecutable on Windows accepts a configured node script path (it runs with node, see planSpawn)', () => {
  const env = { PATH: 'C:\\x', PATHEXT: '.EXE;.CMD' };
  const isExecutable = winFiles('C:\\t\\fake-claude.mjs', 'C:\\t\\codex.cjs');
  assert.equal(findExecutable('C:\\t\\fake-claude.mjs', { platform: 'win32', env, isExecutable }), 'C:\\t\\fake-claude.mjs');
  assert.equal(findExecutable('C:\\t\\codex.cjs', { platform: 'win32', env, isExecutable }), 'C:\\t\\codex.cjs');
  assert.equal(findExecutable('C:\\t\\missing.mjs', { platform: 'win32', env, isExecutable }), null);
});

test('findExecutable on POSIX keeps the old behaviour: PATH order, no extensions, paths used as is', () => {
  const files = new Set(['/usr/local/bin/claude', '/opt/claude']);
  const isExecutable = (p: string) => files.has(p);
  const env = { PATH: '/usr/bin:/usr/local/bin' };
  assert.equal(findExecutable('claude', { platform: 'darwin', env, isExecutable }), '/usr/local/bin/claude');
  assert.equal(findExecutable('/opt/claude', { platform: 'linux', env, isExecutable }), '/opt/claude');
  assert.equal(findExecutable('/opt/missing', { platform: 'linux', env, isExecutable }), null);
  assert.equal(findExecutable('codex', { platform: 'linux', env, isExecutable }), null);
});

test('findExecutable on this machine: a folder named like the command is not an executable', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchez-which-'));
  try {
    mkdirSync(join(dir, 'claude'));
    assert.equal(findExecutable('claude', { env: { PATH: dir, Path: dir } }), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// .cmd shims, spawned without a shell where possible

const NPM_SHIM = `@ECHO off\r
GOTO start\r
:find_dp0\r
SET dp0=%~dp0\r
EXIT /b\r
:start\r
SETLOCAL\r
CALL :find_dp0\r
\r
IF EXIST "%dp0%\\node.exe" (\r
  SET "_prog=%dp0%\\node.exe"\r
) ELSE (\r
  SET "_prog=node"\r
  SET PATHEXT=%PATHEXT:;.JS;=;%\r
)\r
\r
endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r
`;

test('npmShimTarget reads the script an npm, pnpm or older cmd-shim runs', () => {
  assert.equal(npmShimTarget(NPM_SHIM, 'C:\\npm\\codex.cmd'), 'C:\\npm\\node_modules\\@openai\\codex\\bin\\codex.js');
  assert.equal(npmShimTarget('@IF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe"  "%~dp0\\..\\lib\\cli.js" %*\r\n)', 'C:\\x\\bin\\a.cmd'), 'C:\\x\\lib\\cli.js');
  assert.equal(npmShimTarget('@node "%~dp0\\codex" %*\r\n', 'D:\\fix\\codex.cmd'), 'D:\\fix\\codex');
  assert.equal(npmShimTarget('@echo off\r\npython "%~dp0\\tool.py" %*', 'C:\\x\\tool.cmd'), null, 'not a node shim');
  assert.equal(npmShimTarget('@echo hello', 'C:\\x\\a.cmd'), null);
});

test('planSpawn on Windows runs an npm .cmd shim as node + script, with no shell in between', () => {
  const env = { PATH: 'C:\\npm;C:\\node', PATHEXT: '.EXE;.CMD' };
  const isExecutable = winFiles('C:\\npm\\codex.cmd', 'C:\\node\\node.exe', 'C:\\npm\\node_modules\\@openai\\codex\\bin\\codex.js');
  const plan = planSpawn('codex', ['exec', '--json', '&calc', ''], { platform: 'win32', env, isExecutable, readFile: () => NPM_SHIM });
  assert.deepEqual(plan, {
    command: 'C:\\node\\node.exe',
    args: ['C:\\npm\\node_modules\\@openai\\codex\\bin\\codex.js', 'exec', '--json', '&calc', ''],
    windowsVerbatimArguments: false,
    via: 'node',
  });
});

test('planSpawn on Windows prefers the node.exe next to the shim, like the shim itself', () => {
  const env = { PATH: 'C:\\npm;C:\\node', PATHEXT: '.EXE;.CMD' };
  const isExecutable = winFiles('C:\\npm\\codex.cmd', 'C:\\npm\\node.exe', 'C:\\node\\node.exe', 'C:\\npm\\node_modules\\@openai\\codex\\bin\\codex.js');
  assert.equal(planSpawn('codex', [], { platform: 'win32', env, isExecutable, readFile: () => NPM_SHIM }).command, 'C:\\npm\\node.exe');
});

test('planSpawn on Windows: a shim it cannot read, or whose script is missing, goes through cmd.exe with every argument escaped', () => {
  const env = { PATH: 'C:\\npm', PATHEXT: '.EXE;.CMD', ComSpec: 'C:\\Windows\\system32\\cmd.exe' };
  const isExecutable = winFiles('C:\\npm\\codex.cmd', 'C:\\node\\node.exe');
  for (const readFile of [() => '@echo off\r\nsomething "%~dp0\\x" else', () => NPM_SHIM /* script not on disk */, () => { throw new Error('EACCES'); }]) {
    const plan = planSpawn('codex', ['--tools', '', 'a b'], { platform: 'win32', env, isExecutable, readFile });
    assert.equal(plan.via, 'cmd');
    assert.equal(plan.command, 'C:\\Windows\\system32\\cmd.exe');
    assert.equal(plan.windowsVerbatimArguments, true);
    assert.deepEqual(plan.args.slice(0, 3), ['/d', '/s', '/c']);
    assert.equal(plan.args.length, 4);
  }
});

test('planSpawn on Windows: .exe runs directly; a .js/.mjs script runs with node; an unknown name is ENOENT, never a bare name for spawn', () => {
  const env = { PATH: 'C:\\bin;C:\\node', PATHEXT: '.EXE;.CMD' };
  const isExecutable = winFiles('C:\\bin\\claude.exe', 'C:\\node\\node.exe', 'C:\\t\\fake-claude.mjs');
  assert.deepEqual(planSpawn('claude', ['-p'], { platform: 'win32', env, isExecutable }), { command: 'C:\\bin\\claude.exe', args: ['-p'], windowsVerbatimArguments: false, via: 'direct' });
  const js = planSpawn('C:\\t\\fake-claude.mjs', ['-p'], { platform: 'win32', env, isExecutable });
  assert.equal(js.via, 'node');
  assert.deepEqual(js.args, ['C:\\t\\fake-claude.mjs', '-p']);
  // a bare name would make Windows look in the agent's folder before PATH
  assert.throws(() => planSpawn('nope', ['x'], { platform: 'win32', env, isExecutable }), (err: NodeJS.ErrnoException) => err.code === 'ENOENT' && /spawn nope ENOENT/.test(err.message));
});

test('planSpawn on Windows: a script with no node on PATH runs with this process only when it is node', () => {
  const env = { PATH: 'C:\\bin', PATHEXT: '.EXE;.CMD' };
  const isExecutable = winFiles('C:\\t\\fake-claude.mjs');
  const plan = (execPath: string) => planSpawn('C:\\t\\fake-claude.mjs', ['-p'], { platform: 'win32', env, isExecutable, execPath });
  assert.equal(plan('C:\\Program Files\\nodejs\\node.exe').command, 'C:\\Program Files\\nodejs\\node.exe');
  // Inside the desktop app this process is the engine host: never start another one.
  assert.throws(() => plan('C:\\Users\\me\\AppData\\Local\\Orchez\\orchez-host.exe'), (err: NodeJS.ErrnoException) => err.code === 'ENOENT');
});

test('planSpawn on POSIX changes nothing, except that a relative path is made full from Orchez\'s folder', () => {
  assert.deepEqual(planSpawn('claude', ['-p', ''], { platform: 'linux' }), { command: 'claude', args: ['-p', ''], windowsVerbatimArguments: false, via: 'direct' });
  assert.equal(planSpawn('/opt/claude', [], { platform: 'linux' }).command, '/opt/claude');
  // started in an agent's folder, `tools/claude` would be a file the agent could have written
  assert.equal(planSpawn('tools/claude', [], { platform: 'linux' }).command, posixPath.resolve('tools/claude'));
});

/** What cmd.exe does to an escaped line: drop one level of ^ escapes. */
const uncaret = (s: string) => s.replace(/\^([\s\S])/g, '$1');

/** How a Windows program (MSVCRT / CommandLineToArgvW rules) splits its command line. */
function parseWindowsArgv(line: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < line.length) {
    while (line[i] === ' ' || line[i] === '\t') i++;
    if (i >= line.length) break;
    let arg = '';
    let quoted = false;
    for (; i < line.length; i++) {
      const c = line[i];
      if (c === '\\') {
        let n = 0;
        while (line[i + n] === '\\') n++;
        if (line[i + n] === '"') {
          arg += '\\'.repeat(Math.floor(n / 2));
          if (n % 2) arg += '"';
          else quoted = !quoted;
          i += n;
        } else {
          arg += '\\'.repeat(n);
          i += n - 1;
        }
      } else if (c === '"') {
        if (quoted && line[i + 1] === '"') {
          arg += '"';
          i++;
        } else quoted = !quoted;
      } else if ((c === ' ' || c === '\t') && !quoted) break;
      else arg += c;
    }
    out.push(arg);
  }
  return out;
}

const HOSTILE = ['&calc', 'a b', '"quoted"', 'back\\slash\\', '%PATH%', '!PATH!', '^caret', 'a|b', '<in>out', '', '(x)', ';,=', 'tail\\\\"', 'x"&calc&"y', '%%', '*?'];

test('cmd.exe escaping: hostile arguments come through as single literal arguments, with no metacharacter left for cmd to act on', () => {
  for (const arg of HOSTILE) {
    const once = cmdQuote(arg, false);
    // Every cmd metacharacter is escaped: after cmd removes one level of carets nothing else is special.
    assert.doesNotMatch(once.replace(/\^[\s\S]/g, ''), /[()[\]%!^"`<>&|;, *?]/, `unescaped metacharacter in ${once}`);
    assert.deepEqual(parseWindowsArgv(uncaret(once)), [arg], JSON.stringify(arg));
    // A .cmd shim re-parses its arguments through %*, so they are escaped twice.
    const twice = cmdQuote(arg, true);
    assert.doesNotMatch(uncaret(twice).replace(/\^[\s\S]/g, ''), /[()[\]%!^"`<>&|;, *?]/, `second level unescaped in ${twice}`);
    assert.deepEqual(parseWindowsArgv(uncaret(uncaret(twice))), [arg], JSON.stringify(arg));
  }
});

test('cmd.exe fallback: the whole command line keeps empty arguments (claude --tools "") and survives a shim re-parse', () => {
  const env = { PATH: 'C:\\npm', PATHEXT: '.EXE;.CMD' };
  const plan = planSpawn('claude', ['-p', '--tools', '', '--max-turns', '2', '&calc'], { platform: 'win32', env, isExecutable: winFiles('C:\\npm\\claude.cmd'), readFile: () => '' });
  const line = plan.args[3];
  assert.ok(line.startsWith('"') && line.endsWith('"'), '/s strips exactly the outer quotes');
  const argv = parseWindowsArgv(uncaret(uncaret(line.slice(1, -1))));
  assert.deepEqual(argv, ['C:\\npm\\claude.cmd', '-p', '--tools', '', '--max-turns', '2', '&calc']);
});

test('cmd.exe fallback refuses arguments with line breaks or NUL: cmd.exe would cut the command there', () => {
  const env = { PATH: 'C:\\npm', PATHEXT: '.CMD' };
  const opts = { platform: 'win32' as const, env, isExecutable: winFiles('C:\\npm\\x.cmd'), readFile: () => '' };
  assert.throws(() => planSpawn('x', ['ok', 'line\nbreak'], opts), /line break/);
  assert.throws(() => planSpawn('x', ['a\r'], opts), /line break/);
  assert.throws(() => planSpawn('x', ['a\0b'], opts), /line break|NUL/);
});

test('shellCommand runs a user command line (EDITOR="code --wait") with the file as one argument', () => {
  assert.deepEqual(shellCommand('code --wait', ['/tmp/a b/x.md'], 'darwin'), {
    command: '/bin/sh',
    args: ['-c', 'code --wait "$1"', 'sh', '/tmp/a b/x.md'],
    windowsVerbatimArguments: false,
  });
  const win = shellCommand('code --wait', ['C:\\Users\\a b\\x&y.md'], 'win32', { ComSpec: 'C:\\Windows\\system32\\cmd.exe' });
  assert.equal(win.command, 'C:\\Windows\\system32\\cmd.exe');
  assert.equal(win.windowsVerbatimArguments, true);
  assert.deepEqual(win.args.slice(0, 3), ['/d', '/s', '/c']);
  assert.deepEqual(parseWindowsArgv(uncaret(win.args[3].slice(1, -1))), ['code', '--wait', 'C:\\Users\\a b\\x&y.md']);
});

// ---------------------------------------------------------------------------
// Killing a process tree

function recorder(result: { status: number | null; stdout?: string } = { status: 0 }) {
  const calls: [string, string[]][] = [];
  const run: Runner = (cmd, args) => {
    calls.push([cmd, args]);
    return { status: result.status, stdout: result.stdout ?? '' };
  };
  return { calls, run };
}

test('killTree on Windows uses taskkill /T /F for the whole tree, whatever the signal', () => {
  for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
    const { calls, run } = recorder();
    const kills: unknown[] = [];
    killTree(4242, signal, { platform: 'win32', run, kill: (...a) => void kills.push(a) });
    assert.deepEqual(calls, [['taskkill', ['/PID', '4242', '/T', '/F']]]);
    assert.deepEqual(kills, []);
  }
});

test('killTree on Windows falls back to killing the process itself when taskkill fails', () => {
  const { run } = recorder({ status: 1 });
  const kills: unknown[][] = [];
  killTree(4242, 'SIGTERM', { platform: 'win32', run, kill: (...a) => void kills.push(a) });
  assert.deepEqual(kills, [[4242, 'SIGKILL']]);
});

test('killTree on POSIX signals the process group, and the process alone if there is no group', () => {
  const kills: unknown[][] = [];
  killTree(77, 'SIGTERM', { platform: 'linux', kill: (pid, sig) => void kills.push([pid, sig]) });
  assert.deepEqual(kills, [[-77, 'SIGTERM']]);
  const second: unknown[][] = [];
  killTree(77, 'SIGKILL', {
    platform: 'darwin',
    kill: (pid, sig) => {
      second.push([pid, sig]);
      if (pid < 0) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
    },
  });
  assert.deepEqual(second, [[-77, 'SIGKILL'], [77, 'SIGKILL']]);
});

test('killTree never throws for a process that is already gone', () => {
  assert.doesNotThrow(() => killTree(5, 'SIGTERM', { platform: 'linux', kill: () => { throw new Error('ESRCH'); } }));
  assert.doesNotThrow(() => killTree(5, 'SIGTERM', { platform: 'win32', run: () => { throw new Error('ENOENT'); }, kill: () => { throw new Error('ESRCH'); } }));
});

test('the Windows sweep script only kills descendants started after the agent', () => {
  const s = windowsDescendantsScript(1234, Date.parse('2026-12-19T10:00:00.000Z'));
  assert.match(s, /ParentProcessId/);
  assert.match(s, /\$root = 1234\b/);
  assert.match(s, /2026-12-19T10:00:00\.000Z/);
  assert.match(s, /CreationDate/);
  assert.match(s, /Stop-Process -Id \$k -Force/);
  assert.throws(() => windowsDescendantsScript(Number.NaN, 0), /pid/);
  // If the root's pid now belongs to a newer process, that process's children are not ours:
  // only children created before it started are taken.
  assert.match(s, /\$holder = \$all \| Where-Object \{ \$_.ProcessId -eq \$root \}/);
  assert.match(s, /\$p -ne \$root -or \$c\.CreationDate\.ToUniversalTime\(\) -lt \$until/);
});

test('sweepTree runs the sweep through PowerShell on Windows and does nothing elsewhere', async () => {
  const calls: [string, string[]][] = [];
  await sweepTree(99, 0, { platform: 'win32', runAsync: async (cmd, args) => void calls.push([cmd, args]) });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'powershell.exe');
  assert.deepEqual(calls[0][1].slice(0, 3), ['-NoProfile', '-NonInteractive', '-Command']);
  const none: unknown[] = [];
  await sweepTree(99, 0, { platform: 'linux', runAsync: async (...a) => void none.push(a) });
  assert.deepEqual(none, []);
  // A failing PowerShell is not an error for the turn.
  await sweepTree(99, 0, { platform: 'win32', runAsync: async () => { throw new Error('ENOENT'); } });
});

test('windowsStartedAt reads the start time from PowerShell, and is null when it cannot tell', () => {
  const ok = recorder({ status: 0, stdout: '2026-12-19T10:00:01.5000000Z\r\n' });
  assert.equal(windowsStartedAt(321, ok.run), Date.parse('2026-12-19T10:00:01.500Z'));
  assert.equal(ok.calls[0][0], 'powershell.exe');
  assert.match(ok.calls[0][1].at(-1)!, /Get-Process -Id 321\b/);
  assert.equal(windowsStartedAt(321, recorder({ status: 1, stdout: '' }).run), null);
  assert.equal(windowsStartedAt(321, recorder({ status: 0, stdout: 'garbage' }).run), null);
  assert.equal(windowsStartedAt(321, () => { throw new Error('ENOENT'); }), null);
  assert.equal(windowsStartedAt(-1, ok.run), null);
});

// ---------------------------------------------------------------------------
// git: hooks, line endings, long paths

test('git config: hooks point at /dev/null on POSIX and an empty folder on Windows, line endings are left alone, long paths on Windows', () => {
  // A folder in the temp dir could be written by an agent (its sandbox allows $TMPDIR)
  // between the emptiness check and the commit; /dev/null can't hold a hook.
  const posixArgs = gitPlatformConfig({ platform: 'linux', hooksDir: '/tmp/orchez-nohooks-x' });
  const pairs = (a: string[]) => a.filter((_, i) => i % 2 === 1);
  assert.ok(posixArgs.every((x, i) => i % 2 === 1 || x === '-c'));
  assert.deepEqual(pairs(posixArgs), ['core.hooksPath=/dev/null', 'core.autocrlf=false', 'core.eol=lf']);
  assert.deepEqual(pairs(gitPlatformConfig({ platform: 'darwin' })), ['core.hooksPath=/dev/null', 'core.autocrlf=false', 'core.eol=lf']);
  const winArgs = gitPlatformConfig({ platform: 'win32', hooksDir: 'C:\\Temp\\orchez-nohooks-x' });
  assert.deepEqual(pairs(winArgs), ['core.hooksPath=C:/Temp/orchez-nohooks-x', 'core.autocrlf=false', 'core.eol=lf', 'core.longpaths=true']);
});

test('emptyHooksDir is an existing empty folder, made again if it was removed or something was put in it', () => {
  const a = emptyHooksDir();
  assert.ok(existsSync(a));
  assert.deepEqual(readdirSync(a), []);
  assert.equal(emptyHooksDir(), a, 'reused while it stays empty');
  rmSync(a, { recursive: true, force: true });
  const b = emptyHooksDir();
  assert.ok(existsSync(b));
  writeFileSync(join(b, 'pre-commit'), '#!/bin/sh\nexit 1\n');
  const c = emptyHooksDir();
  assert.notEqual(c, b);
  assert.deepEqual(readdirSync(c), []);
  rmSync(b, { recursive: true, force: true });
});

test('emptyHooksDir carries its process id, and folders of processes that are gone are cleaned up (only if empty)', async () => {
  const { spawnSync } = await import('node:child_process');
  assert.match(emptyHooksDir(), new RegExp(`orchez-nohooks-${process.pid}-`));
  const root = mkdtempSync(join(tmpdir(), 'orchez-sweep-'));
  try {
    const dead = Number(spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout);
    const mk = (name: string, file?: string) => {
      mkdirSync(join(root, name));
      if (file) writeFileSync(join(root, name, file), 'x');
    };
    mk(`orchez-nohooks-${dead}-aaaaaa`);
    mk(`orchez-nohooks-${dead}-bbbbbb`, 'pre-commit');
    mk(`orchez-nohooks-${process.pid}-cccccc`);
    mk('orchez-nohooks-legacy');
    mk('unrelated');
    sweepStaleHooksDirs(root);
    assert.deepEqual(readdirSync(root).sort(), [`orchez-nohooks-${dead}-bbbbbb`, `orchez-nohooks-${process.pid}-cccccc`, 'orchez-nohooks-legacy', 'unrelated'].sort());
    assert.doesNotThrow(() => sweepStaleHooksDirs(join(root, 'missing')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// File names an agent may write

test('portable names: Windows device names with any extension are refused', () => {
  for (const s of ['CON', 'con', 'NUL.txt', 'nul.tar.gz', 'Aux', 'PRN.md', 'COM1', 'com9.log', 'LPT1', 'lpt9.txt', 'COM¹', 'LPT³.x', 'CONIN$', 'conout$', 'CON .txt', 'COM0']) {
    assert.match(portableNameProblem(s) ?? '', /reserved/, s);
  }
  for (const s of ['CONTRIBUTING.md', 'console.ts', 'null.js', 'com10', 'lpt.txt', 'aux-tools', 'company.md', 'nul_', 'icon.png']) {
    assert.equal(portableNameProblem(s), null, s);
  }
});

test('portable names: trailing dots and spaces (Windows drops them, so two names become one) and characters Windows forbids', () => {
  for (const s of ['notes.', 'notes ', 'a. .', 'x..']) assert.match(portableNameProblem(s) ?? '', /ends with/, s);
  for (const s of ['a<b', 'a>b', 'a"b', 'a|b', 'what?', 'star*']) assert.match(portableNameProblem(s) ?? '', /character/, s);
  for (const s of ['.env', '.gitignore', 'a.b.c', 'file name.txt', '.hidden']) assert.equal(portableNameProblem(s), null, s);
});

test('portable names are a rule for writing; a file that is already there (aux.ts, con.go) can still be previewed off Windows', () => {
  const root = mkdtempSync(join(tmpdir(), 'orchez-names-'));
  try {
    assert.throws(() => writeFilesInside(root, [{ path: 'src/aux.ts', content: 'x' }]), /reserved/);
    assert.throws(() => resolveInside(root, 'con.go'), /reserved/);
    if (process.platform !== 'win32') {
      mkdirSync(join(root, 'src'));
      writeFileSync(join(root, 'src', 'aux.ts'), 'export {}');
      assert.equal(resolveInside(root, 'src/aux.ts', READ_CHECK).rel, 'src/aux.ts');
    }
    // on Windows con.go opens the console, so reading checks the name there
    assert.equal(READ_CHECK.portable, process.platform === 'win32');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Opening a folder

test('fileManagerCommand: open on macOS, explorer on Windows, xdg-open then gio on Linux, and a clear error without either', () => {
  assert.deepEqual(fileManagerCommand('/r', { platform: 'darwin' }), { command: 'open', args: ['/r'] });
  assert.deepEqual(fileManagerCommand('C:\\r', { platform: 'win32' }), { command: 'explorer', args: ['C:\\r'] });
  const has = (...names: string[]) => (n: string) => (names.includes(n) ? `/usr/bin/${n}` : null);
  assert.deepEqual(fileManagerCommand('/r', { platform: 'linux', find: has('xdg-open', 'gio') }), { command: '/usr/bin/xdg-open', args: ['/r'] });
  assert.deepEqual(fileManagerCommand('/r', { platform: 'linux', find: has('gio') }), { command: '/usr/bin/gio', args: ['open', '/r'] });
  assert.throws(() => fileManagerCommand('/r', { platform: 'linux', find: has() }), /xdg-open.*\/r/);
});

// ---------------------------------------------------------------------------
// Stopping the daemon

class FakeProc extends EventEmitter {
  send?: () => void;
}

test('onShutdown: SIGINT and SIGTERM everywhere, SIGBREAK on Windows, and an IPC "shutdown" message from a desktop host', () => {
  const posix = new FakeProc();
  let n = 0;
  onShutdown(() => n++, { platform: 'linux', proc: posix });
  posix.emit('SIGINT');
  posix.emit('SIGTERM');
  assert.equal(n, 2);
  assert.equal(posix.listenerCount('SIGBREAK'), 0);
  assert.equal(posix.listenerCount('message'), 0, 'no IPC channel, no listener');

  const win = new FakeProc();
  win.send = () => undefined;
  let m = 0;
  const off = onShutdown(() => m++, { platform: 'win32', proc: win });
  win.emit('SIGBREAK');
  win.emit('message', { type: 'shutdown' });
  win.emit('message', 'shutdown');
  win.emit('message', { type: 'other' });
  assert.equal(m, 3);
  win.emit('disconnect'); // the host sent shutdown, then quit: not a second request
  assert.equal(m, 3);
  off();
  win.emit('SIGTERM');
  win.emit('SIGBREAK');
  win.emit('disconnect');
  assert.equal(m, 3);

  // the host that started us is gone without a word: stop once
  const orphan = new FakeProc();
  orphan.send = () => undefined;
  let k = 0;
  onShutdown(() => k++, { platform: 'win32', proc: orphan });
  orphan.emit('disconnect');
  assert.equal(k, 1);
});

test('onShutdown: a host that went away while we were starting (before anyone listened) still stops us, once', async () => {
  const gone = new FakeProc() as FakeProc & { connected?: boolean };
  gone.send = () => undefined;
  gone.connected = false;
  let n = 0;
  onShutdown(() => n++, { platform: 'win32', proc: gone });
  assert.equal(n, 0, 'not from inside the call');
  await Promise.resolve();
  assert.equal(n, 1);
  // removed before it ran: nothing happens
  const early = new FakeProc() as FakeProc & { connected?: boolean };
  early.send = () => undefined;
  early.connected = false;
  let e = 0;
  onShutdown(() => e++, { platform: 'win32', proc: early })();
  await Promise.resolve();
  assert.equal(e, 0);
});

// ---------------------------------------------------------------------------
// PATH for apps started from Finder, Explorer or a desktop launcher

test('guiPath on macOS/Linux asks the login shell, keeps the current PATH, adds install folders, drops duplicates and missing folders', () => {
  const calls: string[][] = [];
  const run: Runner = (cmd, args) => {
    calls.push([cmd, ...args]);
    return { status: 0, stdout: 'Welcome!\n__ORCHEZ_PATH__/opt/homebrew/bin:/usr/bin:/home/u/.nvm/bin__ORCHEZ_PATH__' };
  };
  const exists = (p: string) => !p.includes('missing') && !p.includes('.bun');
  const p = guiPath({ platform: 'darwin', env: { PATH: '/usr/bin:/bin:/missing', SHELL: '/bin/zsh' }, home: '/home/u', run, exists });
  const dirs = p.split(':');
  assert.deepEqual(dirs.slice(0, 4), ['/opt/homebrew/bin', '/usr/bin', '/home/u/.nvm/bin', '/bin']);
  assert.ok(dirs.includes('/home/u/.local/bin'));
  assert.ok(!dirs.includes('/missing') && !dirs.some((d) => d.includes('.bun')));
  assert.equal(new Set(dirs).size, dirs.length);
  assert.deepEqual(calls[0].slice(0, 2), ['/bin/zsh', '-ilc']);
});

test('guiPath: when the shell probe fails it still returns the current PATH plus the install folders', () => {
  const p = guiPath({ platform: 'linux', env: { PATH: '/usr/bin' }, home: '/h', run: () => ({ status: null, stdout: '' }), exists: () => true });
  assert.ok(p.startsWith('/usr/bin:'));
  assert.ok(p.split(':').includes('/h/.local/bin'));
});

test('guiPath on Windows re-reads the user and system PATH from the registry and expands %VARS%', () => {
  const run: Runner = (cmd, args) => {
    assert.equal(cmd, 'reg');
    if (args[1] === 'HKCU\\Environment') return { status: 0, stdout: '\r\nHKEY_CURRENT_USER\\Environment\r\n    Path    REG_EXPAND_SZ    %USERPROFILE%\\.local\\bin;C:\\npm\r\n\r\n' };
    return { status: 0, stdout: '\r\nHKEY_LOCAL_MACHINE\\...\r\n    Path    REG_EXPAND_SZ    %SystemRoot%\\system32;C:\\Program Files\\Git\\cmd\r\n' };
  };
  const env = { Path: 'C:\\old', USERPROFILE: 'C:\\Users\\t', SystemRoot: 'C:\\Windows' };
  const p = guiPath({ platform: 'win32', env, home: 'C:\\Users\\t', run, exists: () => true });
  assert.deepEqual(p.split(';').slice(0, 5), ['C:\\Windows\\system32', 'C:\\Program Files\\Git\\cmd', 'C:\\Users\\t\\.local\\bin', 'C:\\npm', 'C:\\old']);
  // reg missing or failing: the current PATH is kept
  assert.equal(guiPath({ platform: 'win32', env, home: 'C:\\Users\\t', run: () => { throw new Error('ENOENT'); }, exists: (d) => d === 'C:\\old' }), 'C:\\old');
});

test('the page check finds Chrome or Edge in the usual Windows places, and nothing else there', async () => {
  const { findChrome } = await import('../src/chrome.ts');
  const env = { ProgramFiles: 'C:\\Program Files', 'ProgramFiles(x86)': 'C:\\Program Files (x86)', LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local' };
  const has = (...paths: string[]) => (p: string) => paths.includes(p);
  const chrome = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  const userChrome = 'C:\\Users\\a\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe';
  const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
  assert.equal(findChrome(env, { platform: 'win32', exists: has(chrome, edge) }), chrome);
  assert.equal(findChrome(env, { platform: 'win32', exists: has(userChrome) }), userChrome);
  assert.equal(findChrome(env, { platform: 'win32', exists: has(edge) }), edge, 'Edge is Chromium and comes with Windows');
  assert.equal(findChrome(env, { platform: 'win32', exists: has() }), null);
  // No Program Files variables: nothing is guessed from a relative path.
  assert.equal(findChrome({}, { platform: 'win32', exists: (p) => !p.startsWith('/') }), null);
  // The Mac and Linux places are not looked at on Windows, and the other way round.
  assert.equal(findChrome(env, { platform: 'win32', exists: has('/usr/bin/chromium') }), null);
  assert.equal(findChrome(env, { platform: 'linux', exists: has(chrome) }), null);
  assert.equal(findChrome(env, { platform: 'linux', exists: has('/usr/bin/chromium') }), '/usr/bin/chromium');
  // ORCHEZ_CHROME still wins, and a wrong one isn't replaced by a guess.
  assert.equal(findChrome({ ...env, ORCHEZ_CHROME: 'D:\\chrome.exe' }, { platform: 'win32', exists: has('D:\\chrome.exe', chrome) }), 'D:\\chrome.exe');
  assert.equal(findChrome({ ...env, ORCHEZ_CHROME: 'D:\\gone.exe' }, { platform: 'win32', exists: has(chrome) }), null);
});

test("a Chrome that leaves an undeletable profile behind still reports why it didn't start", { skip: process.platform === 'win32' ? 'POSIX file modes stand in for a locked file' : false }, async () => {
  const { launchChrome } = await import('../src/chrome.ts');
  const dir = mkdtempSync(join(tmpdir(), 'orchez-fake-chrome-'));
  let profile = '';
  try {
    // A "Chrome" that leaves a folder it can't remove in its profile, the way a renderer still
    // holding files makes rmSync fail with EBUSY on Windows, then exits without a DevTools port.
    const bin = join(dir, 'chrome');
    writeFileSync(bin, '#!/bin/sh\nfor a in "$@"; do case "$a" in --user-data-dir=*) p="${a#--user-data-dir=}";; esac; done\nmkdir -p "$p/locked" && touch "$p/locked/f" && chmod 500 "$p/locked"\necho "$p" > "' + join(dir, 'profile') + '"\nexit 3\n', { mode: 0o755 });
    await assert.rejects(launchChrome({ bin, timeoutMs: 5000 }), /Chrome did not start: exited \(3\)/);
    profile = readFileSync(join(dir, 'profile'), 'utf8').trim();
  } finally {
    if (profile) spawnSync('chmod', ['-R', 'u+w', profile]);
    if (profile) rmSync(profile, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});
