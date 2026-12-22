import { readFileSync, statSync } from 'node:fs';
import { posix, win32 } from 'node:path';
import { envValue, findExecutable, looksLikePath, type FindOptions } from './which.ts';

/**
 * How to start a program without a shell, on every platform.
 *
 * On Windows, Node refuses to spawn a `.cmd` or `.bat` file without `shell: true` since the
 * fix for CVE-2024-27980, and npm installs `codex` (and `claude`, when installed with npm)
 * as exactly such a shim. A shell would mean quoting every argument for cmd.exe, so instead
 * the shim is read and its script is run with node directly. Only a shim that can't be read
 * goes through cmd.exe, with every argument escaped (`cmdQuote`).
 */
export interface SpawnPlan {
  command: string;
  args: string[];
  /** Pass to spawn: the cmd.exe line is already quoted and must not be quoted again. */
  windowsVerbatimArguments: boolean;
  /** For tests and logs: run as is, through node, or through cmd.exe. */
  via: 'direct' | 'node' | 'cmd';
}

export interface SpawnPlanOptions extends FindOptions {
  /** Reads a shim. Defaults to the file system. */
  readFile?: (path: string) => string;
  /** This process's executable. Defaults to process.execPath. */
  execPath?: string;
}

const SCRIPT = new Set(['.js', '.mjs', '.cjs']);
const BATCH = new Set(['.cmd', '.bat']);

function isFile(p: string) {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * The script an npm/pnpm/cmd-shim `.cmd` file runs with node, as an absolute path; null if
 * the file is not such a shim. Matches `"%_prog%" "%dp0%\…" %*` (npm), `"%~dp0\node.exe"
 * "%~dp0\…" %*` and `node "%~dp0\…" %*` (pnpm, older npm).
 */
export function npmShimTarget(text: string, shimPath: string): string | null {
  const m = /(?:"%_prog%"|"%~?dp0%?\\?node\.exe"|\bnode(?:\.exe)?)\s+"%~?dp0%?\\?([^"%]+)"\s+%\*/i.exec(text);
  if (!m) return null;
  return win32.join(win32.dirname(shimPath), m[1]);
}

// cmd.exe treats these specially even inside an argument; each gets a ^ in front.
const CMD_META = /([()\][%!^"`<>&|;, *?])/g;

/**
 * Quote one argument for a command line that cmd.exe reads: first the usual Windows rules
 * (backslashes before a quote doubled, the quote escaped, the whole thing in quotes), then
 * every cmd metacharacter, the quotes included, escaped with ^ so cmd sees nothing to act on.
 * `twice` escapes again for a batch file, which parses its arguments a second time (`%*`).
 * Based on https://qntm.org/cmd, as cross-spawn does it.
 */
export function cmdQuote(arg: string, twice: boolean): string {
  let a = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1');
  a = `"${a}"`.replace(CMD_META, '^$1');
  return twice ? a.replace(CMD_META, '^$1') : a;
}

function assertCmdSafe(args: string[]) {
  const bad = args.find((a) => /[\r\n\0]/.test(a));
  if (bad !== undefined) {
    throw new Error(`An argument contains a line break or NUL, which cmd.exe cannot pass on: ${JSON.stringify(bad.slice(0, 80))}`);
  }
}

function viaCmd(file: string, args: string[], env: NodeJS.ProcessEnv, platform: NodeJS.Platform, twice: boolean): SpawnPlan {
  assertCmdSafe(args);
  const line = [file.replace(CMD_META, '^$1'), ...args.map((a) => cmdQuote(a, twice))].join(' ');
  // /d: no AutoRun commands from the registry. /s /c "...": run the line, stripping only the outer quotes.
  return { command: envValue(env, 'ComSpec', platform) || 'cmd.exe', args: ['/d', '/s', '/c', `"${line}"`], windowsVerbatimArguments: true, via: 'cmd' };
}

/** Decide how to spawn `cmd` with `args`. On POSIX nothing changes. */
export function planSpawn(cmd: string, args: string[], opts: SpawnPlanOptions = {}): SpawnPlan {
  const platform = opts.platform ?? process.platform;
  // A relative path (ORCHEZ_CLAUDE_BIN=tools/claude) means a file under Orchez's own folder:
  // the child starts in an agent's folder, where the same name could be a file the agent wrote.
  const paths = platform === 'win32' ? win32 : posix;
  if (looksLikePath(cmd, platform) && !paths.isAbsolute(cmd)) cmd = paths.resolve(cmd);
  const direct: SpawnPlan = { command: cmd, args, windowsVerbatimArguments: false, via: 'direct' };
  if (platform !== 'win32') return direct;
  const env = opts.env ?? process.env;
  const ok = opts.isExecutable ?? isFile;
  const find: FindOptions = { platform, env, isExecutable: ok };
  const node = (near?: string) => {
    const local = near && win32.join(win32.dirname(near), 'node.exe');
    return (local && ok(local) ? local : null) ?? findExecutable('node', find);
  };

  // A script path (ORCHEZ_CLAUDE_BIN=...\cli.mjs, the test fakes) runs with node.
  if (looksLikePath(cmd, platform) && SCRIPT.has(win32.extname(cmd).toLowerCase()) && ok(cmd)) {
    // This process is node only when run as node: inside the desktop app's single executable
    // it is orchez-host, which would start another host. With no node at all it's ENOENT
    // (never a bare `node`, which Windows would look for in the agent's folder first).
    const self = opts.execPath ?? process.execPath;
    const command = node() ?? (/^node(\.exe)?$/i.test(win32.basename(self)) ? self : null);
    if (!command) throw Object.assign(new Error('spawn node ENOENT'), { code: 'ENOENT', errno: -4058, syscall: 'spawn node', path: 'node' });
    return { command, args: [cmd, ...args], windowsVerbatimArguments: false, via: 'node' };
  }
  const resolved = findExecutable(cmd, find);
  // Never hand Windows a bare name: CreateProcess would look in the child's folder (an
  // agent's worktree) before PATH, so a git.exe or claude.com written there would run.
  if (!resolved) throw Object.assign(new Error(`spawn ${cmd} ENOENT`), { code: 'ENOENT', errno: -4058, syscall: `spawn ${cmd}`, path: cmd });
  if (!BATCH.has(win32.extname(resolved).toLowerCase())) return { ...direct, command: resolved };

  let target: string | null = null;
  try {
    target = npmShimTarget((opts.readFile ?? ((p) => readFileSync(p, 'utf8')))(resolved), resolved);
  } catch {
    // unreadable: fall through to cmd.exe
  }
  const nodeExe = target && ok(target) ? node(resolved) : null;
  if (target && nodeExe) return { command: nodeExe, args: [target, ...args], windowsVerbatimArguments: false, via: 'node' };
  return viaCmd(resolved, args, env, platform, true);
}

/**
 * A user-configured command line (EDITOR="code --wait") plus arguments that must stay
 * literal (a file path): through /bin/sh with the arguments as $1.., or through cmd.exe with
 * them escaped.
 */
export function shellCommand(
  commandLine: string,
  args: string[],
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): Omit<SpawnPlan, 'via'> {
  if (platform !== 'win32') {
    return { command: '/bin/sh', args: ['-c', `${commandLine} ${args.map((_, i) => `"$${i + 1}"`).join(' ')}`, 'sh', ...args], windowsVerbatimArguments: false };
  }
  assertCmdSafe(args);
  const line = [commandLine, ...args.map((a) => cmdQuote(a, false))].join(' ');
  return { command: envValue(env, 'ComSpec', platform) || 'cmd.exe', args: ['/d', '/s', '/c', `"${line}"`], windowsVerbatimArguments: true };
}
