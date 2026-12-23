import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { killTree, windowsStartedAt, type Runner } from './platform/index.ts';

/** A lease goes stale when its owner hasn't sent a heartbeat for this long. */
export const LEASE_STALE_MS = 15_000;

/** Is a process with this pid running on this machine? */
export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * A lease owner is "host:pid:nonce". If that process lived on this machine and is gone
 * (crashed, killed), its lease can be taken at once instead of waiting for it to go stale.
 */
export function leaseOwnerIsDead(owner: string): boolean {
  const [host, pidText] = owner.split(':');
  const pid = Number(pidText);
  if (host !== hostname() || !Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  return !pidAlive(pid);
}

/** A tiny async mutex: git operations on one repository must not interleave. */
export class Mutex {
  private tail: Promise<unknown> = Promise.resolve();
  run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.tail.then(fn, fn);
    this.tail = next.catch(() => undefined);
    return next;
  }
}

export interface Lock {
  run<T>(fn: () => Promise<T>): Promise<T>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * A lock shared by every process on this machine: an in-process mutex plus a lock folder
 * (mkdir is atomic). The CLI and the daemon can both touch one run's repository, for
 * example when a job card is edited in the terminal while the daemon drives the run.
 * A lock left by a dead process is taken over at once.
 */
export class FileLock implements Lock {
  private mutex = new Mutex();
  constructor(
    readonly path: string,
    private opts: { timeoutMs?: number; staleMs?: number } = {},
  ) {}

  run<T>(fn: () => Promise<T>): Promise<T> {
    return this.mutex.run(async () => {
      await this.acquire();
      try {
        return await fn();
      } finally {
        rmSync(this.path, { recursive: true, force: true });
      }
    });
  }

  private async acquire() {
    const deadline = Date.now() + (this.opts.timeoutMs ?? 120_000);
    mkdirSync(dirname(this.path), { recursive: true });
    for (;;) {
      try {
        mkdirSync(this.path);
        writeFileSync(join(this.path, 'owner'), `${hostname()}:${process.pid}:${Date.now()}`);
        return;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      }
      if (this.isStale()) {
        rmSync(this.path, { recursive: true, force: true });
        continue;
      }
      if (Date.now() > deadline) throw new Error(`Timed out waiting for another Orchez process to finish with ${dirname(this.path)}.`);
      await sleep(20);
    }
  }

  private isStale(): boolean {
    let owner = '';
    let age = 0;
    try {
      age = Date.now() - statSync(this.path).mtimeMs;
      owner = readFileSync(join(this.path, 'owner'), 'utf8');
    } catch {
      // being created right now, or just released
      return age > 30_000;
    }
    const [host, pidText] = owner.split(':');
    if (host === hostname() && !pidAlive(Number(pidText))) return true;
    return age > (this.opts.staleMs ?? 10 * 60_000);
  }
}

// ---------------------------------------------------------------------------
// Agent processes. Agents run as process-group leaders, so killing the group takes any
// helper they started with it. Their pids are recorded in the database so a process
// that takes over a run can stop an orphan before starting a new turn in the same
// worktree.

/**
 * When a process started: from `ps`, or from /proc on a Linux system without `ps` (slim
 * container images have no procps), or from PowerShell on Windows. Null if it isn't running,
 * or if none can tell; a process whose start time can't be checked is never treated as ours,
 * so never killed.
 */
export function processStartedAt(pid: number, opts: { platform?: NodeJS.Platform; run?: Runner } = {}): number | null {
  if (!pidAlive(pid)) return null;
  if ((opts.platform ?? process.platform) === 'win32') return windowsStartedAt(pid, opts.run);
  const r = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' }, windowsHide: true });
  if (!r.error && typeof r.stdout === 'string') {
    const t = Date.parse(r.stdout.trim());
    if (Number.isFinite(t)) return t;
  }
  return procStartedAt(pid);
}

function procStartedAt(pid: number): number | null {
  try {
    const btime = /^btime (\d+)$/m.exec(readFileSync('/proc/stat', 'utf8'))?.[1];
    if (!btime) return null;
    return parseProcStat(readFileSync(`/proc/${pid}/stat`, 'utf8'), Number(btime));
  } catch {
    return null; // no /proc (macOS), or the process just exited
  }
}

/**
 * Start time in ms from a /proc/<pid>/stat line (field 22, in clock ticks since boot) and
 * the boot time in seconds from /proc/stat. Linux reports ticks to user space at 100 Hz.
 * Exported for tests.
 */
export function parseProcStat(stat: string, bootSeconds: number, ticksPerSecond = 100): number | null {
  // The process name (field 2) is in parentheses and may contain spaces or ')'.
  const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  const ticks = Number(rest[22 - 3]);
  if (!Number.isFinite(ticks) || !Number.isFinite(bootSeconds)) return null;
  return bootSeconds * 1000 + Math.round((ticks / ticksPerSecond) * 1000);
}

/** A process Orchez recorded: its pid, this computer's name and when it started (ms). */
export interface RecordedProcess {
  pid: number;
  host: string;
  startedAt: number;
}

/**
 * Is a recorded process still running? `ours`: yes, the same process. `other`: it has ended, or
 * its pid now belongs to a later process (Windows reuses pids within moments), or it ran on
 * another computer. `unknown`: something runs under that pid here, but its start time can't be
 * read, so it can't be told apart from a later process. Only `ours` may ever be stopped.
 */
export function recordedProcess(rec: RecordedProcess): 'ours' | 'other' | 'unknown' {
  if (rec.host !== hostname()) return 'other';
  const started = processStartedAt(rec.pid);
  if (started !== null) return Math.abs(started - rec.startedAt) < 5_000 ? 'ours' : 'other';
  return pidAlive(rec.pid) ? 'unknown' : 'other';
}

/** True if `pid` is running and is the process we recorded (not a later process that reused the pid). */
export function isRecordedProcess(rec: RecordedProcess): boolean {
  return recordedProcess(rec) === 'ours';
}

function groupAlive(pgid: number): boolean {
  if (process.platform === 'win32') return false; // no process groups; the tree was ended at once
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Send a signal to a whole process group, falling back to the process alone. On Windows the
 * whole process tree is ended (taskkill /T /F), whatever the signal.
 */
export function signalGroup(pid: number, signal: NodeJS.Signals) {
  killTree(pid, signal);
}

/**
 * SIGTERM the process group of a recorded process, wait up to `graceMs`, then SIGKILL it.
 * Blocks; used only during recovery. The caller checks first that the process is still the
 * one recorded (`isRecordedProcess`). True once it has ended (or its pid has gone to a later
 * process); false if it is still running, or if Orchez can't tell.
 */
export function killGroupSync(rec: RecordedProcess, graceMs = 2000): boolean {
  const { pid } = rec;
  signalGroup(pid, 'SIGTERM');
  const wait = new Int32Array(new SharedArrayBuffer(4));
  const end = Date.now() + graceMs;
  while (Date.now() < end && (groupAlive(pid) || pidAlive(pid))) Atomics.wait(wait, 0, 0, 50);
  // The pid may belong to a later process by now (on Windows within moments), so it is signalled
  // again only if it is still the one recorded. A group that is still alive is safe to signal:
  // a pid that leads a living group is never given to a new process.
  if (groupAlive(pid) || (pidAlive(pid) && recordedProcess(rec) === 'ours')) {
    signalGroup(pid, 'SIGKILL');
    const hard = Date.now() + 1000;
    while (Date.now() < hard && pidAlive(pid)) Atomics.wait(wait, 0, 0, 20);
  }
  return !pidAlive(pid) || recordedProcess(rec) === 'other';
}
