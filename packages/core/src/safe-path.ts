import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, realpathSync, unlinkSync, writeSync } from 'node:fs';
import { dirname, join, posix, relative, sep, win32 } from 'node:path';
import { portableNameProblem } from './platform/index.ts';

/**
 * Paths that come from a model (or from anything a model may have written) are hostile.
 * These helpers decide whether such a path may be written inside a folder, and write it
 * without following symbolic links.
 */

export class UnsafePathError extends Error {
  constructor(
    readonly path: string,
    reason: string,
  ) {
    super(`refusing to write ${JSON.stringify(path)}: ${reason}`);
    this.name = 'UnsafePathError';
  }
}

// Characters some filesystems ignore when comparing names (HFS+ ignores several of these),
// so ".g‌it" can be the same directory as ".git".
const IGNORABLE = /[­͏᠎​-‏‪-‮⁠-⁯︀-️﻿]/g;

/** True for every spelling of `.git` that some filesystem treats as `.git`. */
export function isGitName(segment: string): boolean {
  const s = segment
    .normalize('NFKC')
    .replace(IGNORABLE, '')
    .replace(/[. ]+$/, '') // Windows drops trailing dots and spaces
    .toLowerCase(); // macOS and Windows are case-insensitive by default
  return s === '.git' || /^git~\d+$/.test(s); // GIT~1 is the 8.3 short name of .git on NTFS
}

export interface PathCheckOptions {
  /**
   * Refuse names Windows can't hold (device names, trailing dots, `<>"|?*`). On by default,
   * for writes: a run's files must open everywhere. Reads of files that already exist (a
   * preview, the page server) only need it on Windows, where `con.go` opens the console.
   */
  portable?: boolean;
}

/** For reading a file that is already there: the portable-name check only where it matters. */
export const READ_CHECK: PathCheckOptions = { portable: process.platform === 'win32' };

/**
 * Lexical checks. Returns the path's segments, or throws for anything absolute, anything
 * with `..`, `.git` in any spelling, control characters, drive/stream colons, or a name that
 * Windows can't hold as written (device names like NUL, trailing dots, `<>"|?*`).
 */
export function checkRelativePath(p: unknown, opts: PathCheckOptions = {}): string[] {
  if (typeof p !== 'string') throw new UnsafePathError(String(p), 'not a path');
  if (!p.trim()) throw new UnsafePathError(p, 'empty path');
  if (/[\u0000-\u001f\u007f]/.test(p)) throw new UnsafePathError(p, 'control characters in the path');
  if (posix.isAbsolute(p) || win32.isAbsolute(p) || /^[a-zA-Z]:/.test(p) || p.startsWith('~')) {
    throw new UnsafePathError(p, 'absolute paths are not allowed');
  }
  const segments = p.split(/[\\/]+/).filter((s) => s !== '' && s !== '.');
  if (!segments.length) throw new UnsafePathError(p, 'names no file');
  for (const s of segments) {
    if (/^\.+ *$/.test(s.normalize('NFKC').replace(IGNORABLE, ''))) throw new UnsafePathError(p, 'parent-directory segments are not allowed');
    if (s.includes(':')) throw new UnsafePathError(p, 'colons are not allowed');
    if (isGitName(s)) throw new UnsafePathError(p, 'git metadata is off limits');
    const problem = opts.portable === false ? null : portableNameProblem(s);
    if (problem) throw new UnsafePathError(p, problem);
  }
  return segments;
}

/**
 * Resolve a hostile relative path inside `root`. Every existing component must be a real
 * directory (no symbolic links anywhere on the way), the target must not be a link or a
 * directory, and the canonical result must stay inside the canonical root.
 */
export function resolveInside(root: string, p: string, opts: PathCheckOptions = {}): { abs: string; rel: string } {
  const segments = checkRelativePath(p, opts);
  const realRoot = realpathSync(root);
  let cur = realRoot;
  for (let i = 0; i < segments.length; i++) {
    const next = join(cur, segments[i]);
    let st;
    try {
      st = lstatSync(next);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        cur = join(next, ...segments.slice(i + 1));
        break;
      }
      throw err;
    }
    if (st.isSymbolicLink()) throw new UnsafePathError(p, 'goes through a symbolic link');
    const last = i === segments.length - 1;
    if (!last && !st.isDirectory()) throw new UnsafePathError(p, `${segments.slice(0, i + 1).join('/')} is not a folder`);
    if (last && st.isDirectory()) throw new UnsafePathError(p, 'is a folder');
    cur = next;
  }
  const rel = relative(realRoot, cur);
  if (!rel || rel.startsWith('..') || posix.isAbsolute(rel) || win32.isAbsolute(rel)) throw new UnsafePathError(p, 'leaves the folder');
  // belt and braces: the canonical relative path must pass the same checks
  checkRelativePath(rel, opts);
  return { abs: cur, rel: rel.split(sep).join('/') };
}

const NOFOLLOW = constants.O_NOFOLLOW ?? 0;

/**
 * Open a file for reading without following a symbolic link at its last step. POSIX refuses
 * the link in the open itself (O_NOFOLLOW). Windows has no such flag and follows it, so the
 * name is checked to still be the file that was opened, and not a link: same check on every
 * system, it costs one lstat. Returns null for a link; other errors (missing...) are thrown.
 */
export function openNoFollow(abs: string): number | null {
  let fd: number;
  try {
    fd = openSync(abs, constants.O_RDONLY | NOFOLLOW);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ELOOP') return null;
    throw err;
  }
  try {
    const named = lstatSync(abs, { bigint: true });
    const opened = fstatSync(fd, { bigint: true });
    if (!named.isSymbolicLink() && named.ino === opened.ino && named.dev === opened.dev) return fd;
  } catch {
    // the name went away after the open: not the file we were asked for
  }
  closeSync(fd);
  return null;
}

/**
 * Write a file at a path already checked with `resolveInside`. Missing folders are created
 * and re-checked, an existing file is replaced rather than written through (so a hard link
 * to a file elsewhere is broken, not followed), and the final open refuses symlinks.
 */
export function writeResolved(root: string, target: { abs: string; rel: string }, content: string) {
  const realRoot = realpathSync(root);
  mkdirSync(dirname(target.abs), { recursive: true });
  const parent = realpathSync(dirname(target.abs));
  if (parent !== dirname(target.abs) || (parent !== realRoot && !parent.startsWith(realRoot + sep))) {
    throw new UnsafePathError(target.rel, 'the folder moved while writing');
  }
  let mode = 0o644;
  try {
    const st = lstatSync(target.abs);
    if (st.isSymbolicLink() || st.isDirectory()) throw new UnsafePathError(target.rel, 'changed while writing');
    mode = st.mode & 0o777;
    unlinkSync(target.abs);
  } catch (err) {
    if (err instanceof UnsafePathError) throw err;
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  const fd = openSync(target.abs, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, mode);
  try {
    writeSync(fd, content);
  } finally {
    closeSync(fd);
  }
}

/** Check every path first, then write them all: a batch with one bad path writes nothing. */
export function writeFilesInside(root: string, files: { path: string; content: string | null }[]): string[] {
  const targets = files.map((f) => ({ ...resolveInside(root, f.path), content: f.content }));
  for (const t of targets) {
    if (t.content === null) {
      try {
        unlinkSync(t.abs);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    } else {
      writeResolved(root, t, t.content);
    }
  }
  return targets.map((t) => t.rel);
}
