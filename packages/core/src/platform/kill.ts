import { spawn, spawnSync } from 'node:child_process';

/**
 * Stopping an agent CLI together with everything it started.
 *
 * POSIX: the CLI leads its own process group, so signalling the group reaches its children.
 * Windows has no process groups and no signals: `process.kill` is TerminateProcess on that one
 * pid, so the CLI's children (node behind a shim, MCP servers, shells) would survive and keep
 * files in the worktree open. There `taskkill /T /F` ends the whole tree, and after the CLI
 * has exited, `sweepTree` finds what it left behind by parent pid.
 */

/** Runs a command and returns its exit status and stdout. Tests replace it. */
export type Runner = (cmd: string, args: string[]) => { status: number | null; stdout: string };

export const runHidden: Runner = (cmd, args) => {
  const r = spawnSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 15_000 });
  return { status: r.error ? null : r.status, stdout: typeof r.stdout === 'string' ? r.stdout : '' };
};

type Kill = (pid: number, signal: NodeJS.Signals | number) => unknown;

export interface KillOptions {
  platform?: NodeJS.Platform;
  run?: Runner;
  kill?: Kill;
}

/**
 * End a process and its descendants. On POSIX `signal` goes to the group (falling back to
 * the process); on Windows the tree is always ended at once, since there is nothing gentler.
 * Never throws: the process may already be gone.
 */
export function killTree(pid: number, signal: NodeJS.Signals, opts: KillOptions = {}): void {
  const platform = opts.platform ?? process.platform;
  const kill: Kill = opts.kill ?? ((p, s) => process.kill(p, s));
  if (platform === 'win32') {
    let status: number | null = null;
    try {
      status = (opts.run ?? runHidden)('taskkill', ['/PID', String(pid), '/T', '/F']).status;
    } catch {
      // taskkill missing or not allowed: fall back below
    }
    if (status === 0) return;
    try {
      kill(pid, 'SIGKILL');
    } catch {
      // already gone
    }
    return;
  }
  try {
    kill(-pid, signal);
  } catch {
    try {
      kill(pid, signal);
    } catch {
      // already gone
    }
  }
}

/**
 * PowerShell that stops every process descending from `pid` and started at or after
 * `sinceMs` (so a later process that reused a pid of the tree is left alone). Windows keeps
 * the parent pid of an orphan, so the tree can be walked after its root has exited.
 */
export function windowsDescendantsScript(pid: number, sinceMs: number): string {
  if (!Number.isInteger(pid) || pid <= 0) throw new Error(`not a pid: ${pid}`);
  const since = new Date(Math.max(0, sinceMs)).toISOString();
  return [
    `$root = ${pid}`,
    `$since = [DateTime]::Parse('${since}').ToUniversalTime()`,
    `$all = @(Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, CreationDate)`,
    // The root has exited, so its pid may already belong to a newer, unrelated process: then
    // only children created before that process started are the agent's.
    `$holder = $all | Where-Object { $_.ProcessId -eq $root } | Select-Object -First 1`,
    `$until = if ($holder -and $holder.CreationDate -and $holder.CreationDate.ToUniversalTime() -gt $since.AddSeconds(2)) { $holder.CreationDate.ToUniversalTime() } else { [DateTime]::MaxValue }`,
    `$queue = @($root); $kill = @(); $i = 0`,
    `while ($i -lt $queue.Count) { $p = $queue[$i]; $i++; foreach ($c in $all) { if ($c.ParentProcessId -eq $p -and $c.ProcessId -ne $p -and $c.CreationDate -and $c.CreationDate.ToUniversalTime() -ge $since -and ($p -ne $root -or $c.CreationDate.ToUniversalTime() -lt $until) -and -not ($queue -contains $c.ProcessId)) { $queue += $c.ProcessId; $kill += $c.ProcessId } } }`,
    `foreach ($k in $kill) { Stop-Process -Id $k -Force -ErrorAction SilentlyContinue }`,
  ].join('\n');
}

export type AsyncRunner = (cmd: string, args: string[]) => Promise<unknown>;

const runAsyncHidden: AsyncRunner = (cmd, args) =>
  new Promise<void>((res) => {
    const child = spawn(cmd, args, { stdio: 'ignore', windowsHide: true });
    const timer = setTimeout(() => child.kill(), 20_000);
    const done = () => {
      clearTimeout(timer);
      res();
    };
    child.once('error', done);
    child.once('close', done);
  });

/**
 * After an agent CLI exits on Windows, stop what it left running (a dev server, a test
 * watcher). On POSIX the process group does this, so nothing happens here. Never throws.
 */
export async function sweepTree(pid: number, sinceMs: number, opts: { platform?: NodeJS.Platform; runAsync?: AsyncRunner } = {}): Promise<void> {
  if ((opts.platform ?? process.platform) !== 'win32') return;
  try {
    await (opts.runAsync ?? runAsyncHidden)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', windowsDescendantsScript(pid, sinceMs)]);
  } catch {
    // best effort, like the POSIX group sweep
  }
}

/** When a Windows process started (ms since the epoch), from PowerShell; null if that can't be told. */
export function windowsStartedAt(pid: number, run: Runner = runHidden): number | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    const r = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')`]);
    if (r.status !== 0) return null;
    const t = Date.parse(r.stdout.trim());
    return Number.isFinite(t) ? t : null;
  } catch {
    return null;
  }
}
