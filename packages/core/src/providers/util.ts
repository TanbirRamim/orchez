import { spawn } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { delimiter, join } from 'node:path';
import { signalGroup } from '../lease.ts';

/** Find an executable on PATH without spawning a shell. */
export function which(cmd: string): string | null {
  const dirs = (process.env.PATH ?? '').split(delimiter).filter(Boolean);
  for (const d of dirs) {
    const p = join(d, cmd);
    try {
      accessSync(p, constants.X_OK);
      return p;
    } catch {
      // keep looking
    }
  }
  return null;
}

/** Resolve a configured binary: a path is used as is (if executable), a bare name is looked up on PATH. */
export function resolveBin(bin: string): string | null {
  if (!bin.includes('/')) return which(bin);
  try {
    accessSync(bin, constants.X_OK);
    return bin;
  } catch {
    return null;
  }
}

export interface ProcessResult {
  code: number | null;
  stdout: string;
  stderr: string;
  aborted: boolean;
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
 * Windows has no process groups and falls back to killing the child.
 */
export function runProcess(opts: {
  cmd: string;
  args: string[];
  cwd?: string;
  stdin?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Time between SIGTERM and SIGKILL. Default 3s. */
  killGraceMs?: number;
  onLine?: (line: string) => void;
  onSpawn?: (pid: number) => void;
}): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) {
      resolve({ code: null, stdout: '', stderr: '', aborted: true });
      return;
    }
    const group = process.platform !== 'win32';
    const child = spawn(opts.cmd, opts.args, {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: group,
    });
    if (child.pid) opts.onSpawn?.(child.pid);
    let stdout = '';
    let stderr = '';
    let buf = '';
    let aborted = false;
    let killTimer: NodeJS.Timeout | undefined;
    const signal = (sig: NodeJS.Signals) => {
      if (child.pid) signalGroup(child.pid, sig);
      else child.kill(sig);
    };
    const kill = () => {
      if (aborted) return;
      aborted = true;
      signal('SIGTERM');
      killTimer = setTimeout(() => signal('SIGKILL'), opts.killGraceMs ?? 3000);
    };
    const onAbort = () => kill();
    opts.signal?.addEventListener('abort', onAbort, { once: true });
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
      if (timer) clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      opts.signal?.removeEventListener('abort', onAbort);
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      // Sweep anything the CLI left running in its group (a stray dev server, a hung test).
      if (group && child.pid) {
        try {
          process.kill(-child.pid, aborted ? 'SIGKILL' : 'SIGTERM');
        } catch {
          // nothing left
        }
      }
      if (opts.onLine && buf.trim()) opts.onLine(buf.trim());
      resolve({ code, stdout, stderr, aborted });
    });
    child.stdin.on('error', () => {
      // the CLI may exit before reading stdin; that is reported through `close`
    });
    child.stdin.end(opts.stdin ?? '');
  });
}

export function shorten(s: string, n = 140): string {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > n ? one.slice(0, n - 1) + '…' : one;
}
