import { spawn, spawnSync } from 'node:child_process';
import { signalGroup } from '../lease.ts';
import { findExecutable, planSpawn, sweepTree } from '../platform/index.ts';

/** Find an executable on PATH without spawning a shell (with PATHEXT on Windows). */
export function which(cmd: string): string | null {
  return findExecutable(cmd);
}

/** Resolve a configured binary: a path is used as is (if executable), a bare name is looked up on PATH. */
export function resolveBin(bin: string): string | null {
  return findExecutable(bin);
}

export interface ProcessResult {
  code: number | null;
  stdout: string;
  stderr: string;
  aborted: boolean;
  /** Orchez ended it through `end` because it had finished its work (not a stop or a timeout). */
  ended: boolean;
}

/**
 * Run a child process, feed it stdin, and stream stdout line by line.
 *
 * The child always leads its own process group (`detached`, POSIX only), so:
 * - aborting or a timeout signals the whole group (SIGTERM, then SIGKILL after `killGraceMs`),
 *   and tools the CLI started (shells, test runners, dev servers) die with it instead of
 *   holding the output pipe open;
 * - when the CLI exits, anything it left running in its group is swept;
 * - a Ctrl-C meant for Orchez doesn't hit the agent directly.
 * `onSpawn` reports the pid so the caller can record it; recovery after a crash checks the
 * pid together with its start time (`isRecordedProcess` in lease.ts) before killing anything.
 * Windows has no process groups: there the tree is ended with taskkill /T at once (no grace
 * period, and no second kill that could hit a reused pid), and after the CLI exits whatever
 * it started is found by parent pid and stopped (`sweepTree`). An npm `.cmd` shim is run as
 * node + script, without a shell (`planSpawn`), and no console window is shown.
 */
export function runProcess(opts: {
  cmd: string;
  args: string[];
  cwd?: string;
  stdin?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  /**
   * The process has given its answer and only what it left running keeps it alive (a hung
   * background test run): end it and everything in its group, without calling that a stop.
   */
  end?: AbortSignal;
  timeoutMs?: number;
  /** Time between SIGTERM and SIGKILL. Default 3s. */
  killGraceMs?: number;
  onLine?: (line: string) => void;
  onSpawn?: (pid: number) => void;
}): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) {
      resolve({ code: null, stdout: '', stderr: '', aborted: true, ended: false });
      return;
    }
    const group = process.platform !== 'win32';
    let plan;
    try {
      plan = planSpawn(opts.cmd, opts.args, { env: opts.env ?? process.env });
    } catch (err) {
      reject(err);
      return;
    }
    const startedAt = Date.now();
    const child = spawn(plan.command, plan.args, {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: group,
      windowsHide: true,
      windowsVerbatimArguments: plan.windowsVerbatimArguments,
    });
    if (child.pid) opts.onSpawn?.(child.pid);
    let stdout = '';
    let stderr = '';
    let buf = '';
    let aborted = false;
    let ended = false;
    let killTimer: NodeJS.Timeout | undefined;
    // Processes the CLI started that moved to a group of their own (a background command can):
    // found before the first signal, while they are still its descendants, and signalled too.
    let strays: number[] = [];
    const signal = (sig: NodeJS.Signals) => {
      if (sig === 'SIGTERM' && group && child.pid) strays = descendants(child.pid);
      if (child.pid) signalGroup(child.pid, sig);
      else child.kill(sig);
      for (const p of strays) {
        try {
          process.kill(p, sig);
        } catch {
          // gone already
        }
      }
    };
    const kill = () => {
      if (aborted || ended) return;
      aborted = true;
      signal('SIGTERM');
      // On Windows the first kill already ended the tree; a second one could hit a reused pid.
      if (group) killTimer = setTimeout(() => signal('SIGKILL'), opts.killGraceMs ?? 3000);
    };
    const finish = () => {
      if (aborted || ended) return;
      ended = true;
      signal('SIGTERM');
      if (group) killTimer = setTimeout(() => signal('SIGKILL'), opts.killGraceMs ?? 3000);
    };
    const onAbort = () => kill();
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    if (opts.end?.aborted) queueMicrotask(finish);
    else opts.end?.addEventListener('abort', finish, { once: true });
    const timer = opts.timeoutMs ? setTimeout(kill, opts.timeoutMs) : undefined;

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
      if (stdout.length > 4_000_000) stdout = stdout.slice(-4_000_000);
      if (!opts.onLine) return;
      buf += chunk;
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line) opts.onLine(line);
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (c: string) => {
      stderr += c;
      if (stderr.length > 64_000) stderr = stderr.slice(-64_000);
    });
    child.on('error', (err) => {
      opts.signal?.removeEventListener('abort', onAbort);
      opts.end?.removeEventListener('abort', finish);
      if (timer) clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      opts.signal?.removeEventListener('abort', onAbort);
      opts.end?.removeEventListener('abort', finish);
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      // Sweep anything the CLI left running in its group (a stray dev server, a hung test).
      if (group && child.pid) {
        try {
          process.kill(-child.pid, aborted || ended ? 'SIGKILL' : 'SIGTERM');
        } catch {
          // nothing left
        }
        for (const p of strays) {
          try {
            process.kill(p, 'SIGKILL');
          } catch {
            // gone already
          }
        }
      }
      if (opts.onLine && buf.trim()) opts.onLine(buf.trim());
      const result = { code, stdout, stderr, aborted, ended };
      if (!group && child.pid) void sweepTree(child.pid, startedAt).then(() => resolve(result));
      else resolve(result);
    });
    child.stdin.on('error', () => {
      // the CLI may exit before reading stdin; that is reported through `close`
    });
    child.stdin.end(opts.stdin ?? '');
  });
}

/** Every process below `pid`, children first found by walking `ps`. POSIX only; empty when `ps` fails. */
export function descendants(pid: number): number[] {
  if (process.platform === 'win32') return [];
  const r = spawnSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8', timeout: 5000, windowsHide: true });
  if (r.status !== 0 || !r.stdout) return [];
  const kids = new Map<number, number[]>();
  for (const line of r.stdout.split('\n')) {
    const [c, p] = line.trim().split(/\s+/).map(Number);
    if (!c || !p) continue;
    const list = kids.get(p) ?? [];
    list.push(c);
    kids.set(p, list);
  }
  const out: number[] = [];
  const todo = [...(kids.get(pid) ?? [])];
  while (todo.length) {
    const c = todo.pop()!;
    if (out.includes(c)) continue;
    out.push(c);
    todo.push(...(kids.get(c) ?? []));
  }
  return out;
}

export function shorten(s: string, n = 140): string {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > n ? one.slice(0, n - 1) + '…' : one;
}
