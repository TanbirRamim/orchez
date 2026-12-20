import { lstatSync, mkdirSync, mkdtempSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * One private folder for everything Orchez puts in a temp folder: Claude Code job cards and
 * their sandbox settings, Chrome profiles of page checks, planners' scratch folders.
 *
 * Keeping them in one place lets the sandbox close them with one rule, which matters on Linux,
 * where the temp folder is the shared /tmp that sandboxed commands could otherwise read.
 *
 * The folder must be a real folder owned by this user with mode 0700. It is checked again every
 * time a folder is made in it, because a temp folder can be cleaned while Orchez runs, and on a
 * shared /tmp someone else could then take the name. If the usual place doesn't pass, Orchez uses
 * a folder in the home folder instead, never one it didn't make itself.
 */

const uid = () => process.getuid?.();

/** Where the folder can be, in order: the per-user runtime folder (Linux), the temp folder, the home folder. */
export function tempRootCandidates(): string[] {
  const out: string[] = [];
  const runtime = process.env.XDG_RUNTIME_DIR;
  if (runtime && runtime.startsWith('/')) out.push(join(runtime, 'orchez'));
  out.push(join(tmpdir(), `orchez-${uid() ?? 'user'}`));
  out.push(join(homedir(), '.cache', 'orchez', 'tmp'));
  return out;
}

/** Ours: a real folder (not a link), owned by this user, that nobody else can use. */
export function isPrivate(dir: string): boolean {
  try {
    const st = lstatSync(dir);
    const me = uid();
    return st.isDirectory() && !st.isSymbolicLink() && (me === undefined || st.uid === me) && (process.platform === 'win32' || (st.mode & 0o077) === 0);
  } catch {
    return false;
  }
}

function claim(dir: string, parents: boolean): boolean {
  try {
    mkdirSync(dir, { mode: 0o700, recursive: parents });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') return false;
  }
  return isPrivate(dir);
}

/** The private temp folder, made if it is missing. */
export function orchezTempRoot(): string {
  const [first, ...rest] = tempRootCandidates();
  // Only the home-folder one may make its parents: elsewhere a parent we'd make could be someone else's.
  if (claim(first, false)) return first;
  for (const dir of rest) if (claim(dir, dir.startsWith(homedir()))) return dir;
  throw new Error(`Orchez could not make a private temp folder (tried ${tempRootCandidates().join(', ')})`);
}

/** A new 0700 folder inside the private temp folder. */
export function makeTempDir(prefix: string): string {
  return mkdtempSync(join(orchezTempRoot(), prefix));
}
