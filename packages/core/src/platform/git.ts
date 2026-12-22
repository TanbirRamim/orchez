import { mkdtempSync, readdirSync, rmdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let hooksDir: string | null = null;
let cleanupRegistered = false;

function isEmptyDir(dir: string) {
  try {
    return readdirSync(dir).length === 0;
  } catch {
    return false;
  }
}

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Remove the empty hooks folders of Orchez processes that are gone (a daemon killed with
 * SIGKILL never runs its exit handler). A folder of a live process, or one with anything in
 * it, is left alone. Never throws.
 */
export function sweepStaleHooksDirs(dir = tmpdir()): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const pid = Number(/^orchez-nohooks-(\d+)-/.exec(name)?.[1]);
    if (!pid || pid === process.pid || alive(pid)) continue;
    try {
      rmdirSync(join(dir, name)); // only succeeds while it is empty
    } catch {
      // not empty, or already gone
    }
  }
}

/**
 * An empty folder for `core.hooksPath`, so no hook in a run's repository (or the user's
 * global config) runs when Orchez commits. `/dev/null` did this on POSIX, but Git for Windows
 * may resolve it to `C:\dev\null`, which then could hold hooks. Used on Windows only. Made once per process in the
 * temp folder (0700, named after the process), made again if it was removed or is no longer
 * empty, removed on exit; folders of processes that died without that are swept.
 */
export function emptyHooksDir(): string {
  if (hooksDir && isEmptyDir(hooksDir)) return hooksDir;
  if (!cleanupRegistered) sweepStaleHooksDirs();
  hooksDir = mkdtempSync(join(tmpdir(), `orchez-nohooks-${process.pid}-`));
  if (!cleanupRegistered) {
    cleanupRegistered = true;
    process.once('exit', () => {
      if (hooksDir && isEmptyDir(hooksDir)) rmSync(hooksDir, { recursive: true, force: true });
    });
  }
  return hooksDir;
}

/**
 * `-c` options every git command of Orchez gets, whatever the user's git config says:
 * - no hooks (`/dev/null` on POSIX, an empty hooks folder on Windows);
 * - no line-ending conversion: Git for Windows defaults to `core.autocrlf=true`, which would
 *   rewrite agents' files to CRLF on checkout and make merges and diffs churn;
 * - on Windows, long paths, since agent worktrees sit a few folders deep and an agent's
 *   node_modules easily passes 260 characters.
 */
export function gitPlatformConfig(opts: { platform?: NodeJS.Platform; hooksDir?: string } = {}): string[] {
  const platform = opts.platform ?? process.platform;
  // On POSIX /dev/null: it can never hold a hook. A folder in the temp dir could, since an
  // agent's sandbox may write there between the emptiness check and the commit.
  const hooks = platform === 'win32' ? (opts.hooksDir ?? emptyHooksDir()).replace(/\\/g, '/') : '/dev/null';
  const out = ['-c', `core.hooksPath=${hooks}`, '-c', 'core.autocrlf=false', '-c', 'core.eol=lf'];
  if (platform === 'win32') out.push('-c', 'core.longpaths=true');
  return out;
}
