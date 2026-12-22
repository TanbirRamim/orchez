import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { basename, delimiter, dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import type { HandBack, ProjectEnv, ProjectRef, Run, Task } from './types.ts';
import { GitError, canonicalPath, git } from './git.ts';

/**
 * Working in the person's own project. A run never works in their checkout: Orchez clones the
 * repository's last commit into the run's `main/`, the team works there as in any run, and the
 * result goes back as a new branch in their repository (`orchez/<name>`). Their checked-out
 * branch, working tree and index are never touched, so throwing the work away is one
 * `git branch -D`.
 */

/** A project Orchez can't (or won't) open, with what to do about it in plain words. */
export class ProjectError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProjectError';
  }
}

/** What Orchez found in a folder the person picked. */
export interface ProjectInfo {
  root: string;
  name: string;
  subdir: string | null;
  head: string;
  branch: string | null;
  /** Files git tracks. */
  files: number;
  /** Untracked files, which the run won't have (it starts from the last commit). */
  untracked: number;
  submodules: string[];
  envs: ProjectEnv[];
  testCommand: string | null;
  /** Things the person should know before starting; none of them stop the run. */
  warnings: string[];
}

export interface InspectOptions {
  /** Folders a project may be in. Default: the home folder. */
  roots?: string[];
  /** Folders a project may never be in (the Orchez home). */
  forbidden?: string[];
  /** Above this many tracked files the project is refused. */
  maxFiles?: number;
  /** Above this many a warning says copies take a while. */
  bigFiles?: number;
}

export const MAX_PROJECT_FILES = 100_000;
/** How long git status may take on the person's project. */
const STATUS_TIMEOUT_MS = 120_000;

/**
 * Where projects may be: the home folder, plus any folders in ORCHEZ_PROJECT_ROOTS (separated
 * like PATH), for code kept on another disk.
 */
export function defaultProjectRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  const extra = (env.ORCHEZ_PROJECT_ROOTS ?? '').split(delimiter).filter((p) => p && isAbsolute(p));
  return [homedir(), ...extra];
}
const BIG_PROJECT_FILES = 20_000;

/*
 * Places. One folder has many spellings: through a link, in another case on Windows and macOS,
 * and on Windows as an 8.3 short name (C:\Users\TANBIR~1, which the temp folder and the home
 * folder often come as) or with forward slashes (how git prints C:/Users/tanbir-ramim). Every
 * check of where something is compares `placeKey`s; what is stored and shown keeps the folder's
 * own spelling.
 */

/**
 * The folder as the file system names it: links followed, short names expanded. A path that
 * doesn't exist is named from its nearest folder that does.
 */
function real(p: string): string {
  const abs = resolve(p);
  for (const realpath of [realpathSync.native, realpathSync]) {
    try {
      return realpath(abs);
    } catch {
      // The native call fails on some Windows volumes where the plain one works; both on a missing path.
    }
  }
  const parent = dirname(abs);
  return parent === abs ? abs : join(real(parent), basename(abs));
}

/** Where a path really is, or a throw when neither realpath can tell. */
function realpathStrict(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    return realpathSync(p);
  }
}

/**
 * One spelling per folder, for comparing (see canonicalPath). A path that doesn't exist is
 * spelled from its nearest folder that does, so it still compares with the folders around it.
 */
function placeKey(p: string): string {
  const abs = resolve(p);
  try {
    return canonicalPath(abs);
  } catch {
    // Missing, or the native realpath doesn't work on this volume.
  }
  const fold = (s: string) => (process.platform === 'win32' ? s.toLowerCase() : s);
  try {
    return fold(realpathSync(abs));
  } catch {
    const parent = dirname(abs);
    return parent === abs ? fold(abs) : join(placeKey(parent), fold(basename(abs)));
  }
}

/** Whether `child` is `parent` or inside it, as spelled (no file system access). */
const within = (child: string, parent: string) => {
  const rel = relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};

/** Whether the folder at `child` is the one at `parent` or inside it, however each is spelled. */
const inside = (child: string, parent: string) => within(placeKey(child), placeKey(parent));

const samePlace = (a: string, b: string) => placeKey(a) === placeKey(b);

/**
 * `~/…` for a path in the home folder, for messages. The path keeps its own spelling when it
 * starts with the home folder as written; otherwise (a short name, a link) the real one is shown.
 */
function tilde(p: string, home = homedir()): string {
  const shown = (rel: string) => (rel ? join('~', rel) : '~');
  if (within(resolve(p), resolve(home))) return shown(relative(resolve(home), resolve(p)));
  if (inside(p, home)) return shown(relative(real(home), real(p)));
  return p;
}

const listOf = (items: string[], max = 3) => items.slice(0, max).join(', ') + (items.length > max ? ` and ${items.length - max} more` : '');

/**
 * Whether a project may be at `p`: inside one of the allowed places but not one of them itself,
 * not in Orchez's own data, and not holding that data either. `shown` is how the message names it.
 */
function checkPlace(p: string, shown: string, roots: string[], forbidden: string[], home: string): void {
  if (!roots.some((r) => inside(p, r))) {
    throw new ProjectError(
      roots.length === 1 && samePlace(roots[0], home)
        ? `Orchez only opens projects inside your home folder, and ${shown} is outside it.`
        : `Orchez only opens projects inside ${roots.map((r) => tilde(r)).join(' or ')}, and ${shown} is outside.`,
    );
  }
  if (roots.some((r) => samePlace(r, p))) throw new ProjectError(`Pick the project's own folder, not ${samePlace(p, home) ? 'your whole home folder' : tilde(p)}.`);
  if (forbidden.some((f) => inside(p, f))) throw new ProjectError(`${shown} is part of Orchez's own data. Pick your project's folder.`);
  const held = forbidden.find((f) => inside(f, p));
  if (held) throw new ProjectError(`Orchez's own data is inside ${shown} (${tilde(held)}). Pick a project that doesn't hold it, or move Orchez's data elsewhere with ORCHEZ_HOME.`);
}

/** Expand `~`, then make the path absolute. A relative path needs a base (the CLI's working folder). */
export function expandPath(input: string, base?: string): string {
  const p = input.trim();
  if (!p) throw new ProjectError('Type the path of your project folder.');
  if (p.includes('\0')) throw new ProjectError('That is not a folder path.');
  const home = homedir();
  const tildeSlash = p.startsWith('~/') || (sep === '\\' && p.startsWith('~\\'));
  const expanded = p === '~' ? home : tildeSlash ? join(home, p.slice(2)) : p;
  if (isAbsolute(expanded)) return resolve(expanded);
  if (!base) throw new ProjectError(`Give the full path of the folder, starting with ${process.platform === 'win32' ? 'a drive (C:\\) or ~\\' : '/ or ~/'}.`);
  return resolve(base, expanded);
}

/**
 * Look at a folder the person picked and say whether a run can work in it. It has to be a
 * git repository inside the home folder, with at least one commit and no uncommitted changes
 * to tracked files (the run starts from the last commit, and changes nobody committed would
 * silently be left out). Throws a ProjectError that says what to do otherwise.
 */
export async function inspectProject(input: string, opts: InspectOptions & { cwd?: string } = {}): Promise<ProjectInfo> {
  const home = real(homedir());
  const roots = (opts.roots ?? defaultProjectRoots()).map(real);
  const forbidden = (opts.forbidden ?? []).map(real);
  const picked = expandPath(input, opts.cwd);
  if (!existsSync(picked)) throw new ProjectError(`There's no folder at ${tilde(picked)}.`);
  // Links are followed once, here: from now on everything uses the real folder.
  const dir = real(picked);
  if (!statSync(dir).isDirectory()) throw new ProjectError(`${tilde(picked)} is a file. Pick the project's folder.`);
  const allowedPlace = (p: string, shown: string) => checkPlace(p, shown, roots, forbidden, home);
  allowedPlace(dir, tilde(picked));

  const top = await git(dir, ['rev-parse', '--show-toplevel'], { allowFail: true });
  if (top.code !== 0) {
    if (/bare repository|must be run in a work tree/i.test(top.stderr)) {
      throw new ProjectError(`${tilde(picked)} is a bare repository, with no files checked out. Pick a folder with a normal checkout.`);
    }
    throw new ProjectError(
      `${tilde(picked)} isn't a git repository. Orchez hands its work back as a branch you can review and undo, so it needs git. To start one: ${andThen(inFolder(dir, ['init', 'add -A', 'commit -m "Start"']))}`,
    );
  }
  const root = real(top.stdout.trim());
  // A folder inside a repository means that repository; a repository above the home folder isn't one we open.
  allowedPlace(root, `the repository around it (${tilde(root)})`);
  const subdir = samePlace(root, dir) ? null : relative(root, dir).split(sep).join('/');

  const head = await git(root, ['rev-parse', '-q', '--verify', 'HEAD^{commit}'], { allowFail: true });
  if (head.code !== 0) throw new ProjectError(`${tilde(root)} has no commits yet. Commit your files first, then pick it again.`);
  for (const [path, what] of [
    ['rebase-merge', 'a rebase'],
    ['rebase-apply', 'a rebase'],
    ['MERGE_HEAD', 'a merge'],
    ['CHERRY_PICK_HEAD', 'a cherry-pick'],
    ['REVERT_HEAD', 'a revert'],
    ['BISECT_LOG', 'a bisect'],
    ['sequencer', 'a cherry-pick or revert'],
  ]) {
    const p = (await git(root, ['rev-parse', '--git-path', path])).stdout.trim();
    if (existsSync(isAbsolute(p) ? p : join(root, p))) throw new ProjectError(`${tilde(root)} is in the middle of ${what}. Finish it or abort it first.`);
  }
  const branchOut = await git(root, ['symbolic-ref', '-q', '--short', 'HEAD'], { allowFail: true });
  const branch = branchOut.code === 0 ? branchOut.stdout.trim() || null : null;

  // Counted first: on a huge project, git status would take long before the answer is no anyway.
  const tracked = (await git(root, ['ls-files', '-z'])).stdout.split('\0').filter(Boolean);
  const maxFiles = opts.maxFiles ?? MAX_PROJECT_FILES;
  if (tracked.length > maxFiles) {
    throw new ProjectError(
      `${tilde(root)} is too big for Orchez: ${tracked.length.toLocaleString('en')} files, and the limit is ${maxFiles.toLocaleString('en')}. Every agent gets its own copy of the project, so big ones take too long and too much disk.`,
    );
  }

  // --no-optional-locks: looking must not rewrite their index or take its lock.
  const status = await git(root, ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=normal'], { allowFail: true, timeoutMs: STATUS_TIMEOUT_MS });
  if (status.code !== 0) {
    throw new ProjectError(`Couldn't read the state of ${tilde(root)}: git status ${status.stderr.trim() ? `said "${status.stderr.trim().split('\n').pop()}"` : 'took too long'}. Try again, or pick a smaller project.`);
  }
  const changed: string[] = [];
  let untracked = 0;
  const entries = status.stdout.split('\0');
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (e.length < 4) continue;
    if (e.startsWith('??')) {
      untracked++;
      continue;
    }
    if (e[0] === 'R' || e[0] === 'C') i++;
    changed.push(e.slice(3));
  }
  if (changed.length) {
    throw new ProjectError(
      `${tilde(root)} has uncommitted changes (${listOf(changed)}). Orchez starts from your last commit, so commit them or put them aside with "git stash", then try again.`,
    );
  }
  // Git LFS keeps big files outside git: the team's copy would have pointer files, and a change
  // to one would go back as a plain file where LFS expects a pointer. Not supported yet.
  const localAttributes = (await git(root, ['rev-parse', '--git-path', 'info/attributes'])).stdout.trim();
  const attributeFiles: [string, string][] = [
    ...tracked.filter((f) => f === '.gitattributes' || f.endsWith('/.gitattributes')).map((f): [string, string] => [f, join(root, f)]),
    ['.git/info/attributes', isAbsolute(localAttributes) ? localAttributes : join(root, localAttributes)],
  ];
  const lfs = attributeFiles.find(([, p]) => /(^|\s)filter=lfs(\s|$)/m.test(readText(p) ?? ''));
  if (lfs) {
    throw new ProjectError(
      `${tilde(root)} uses Git LFS (filter=lfs in ${lfs[0]}). Orchez can't work with LFS files yet: the team would only see their pointers, and could hand back broken ones. Pick a project without LFS.`,
    );
  }

  const warnings: string[] = [];
  if (tracked.length > (opts.bigFiles ?? BIG_PROJECT_FILES)) {
    warnings.push(`A big project (${tracked.length.toLocaleString('en')} files): every agent gets its own copy, so setting up takes a while.`);
  }
  if (untracked) {
    warnings.push(`${untracked} untracked file${untracked === 1 ? ' isn’t' : 's aren’t'} included: the team starts from your last commit.`);
  }
  const submodules = await submodulesOf(root);
  if (submodules.length) {
    warnings.push(`Submodules (${listOf(submodules)}) stay empty in the team's copy, so agents can't read or change them.`);
  }
  const trackedSet = new Set(tracked.map((f) => f.split('/')[0]));
  const skipped: string[] = [];
  const envs = findEnvs(root, trackedSet, { forbidden, skipped });
  for (const name of skipped) warnings.push(`${name} isn’t linked into the team’s folders: it leads somewhere that holds more than the project’s dependencies.`);
  const testCommand = detectTestCommand(root, envs);
  if (subdir) warnings.push(`That folder is inside the repository ${tilde(root)}; the team works on the whole repository and is told to focus on ${subdir}.`);
  return {
    root,
    name: basename(root),
    subdir,
    head: head.stdout.trim(),
    branch,
    files: tracked.length,
    untracked,
    submodules,
    envs,
    testCommand,
    warnings,
  };
}

async function submodulesOf(root: string): Promise<string[]> {
  if (!existsSync(join(root, '.gitmodules'))) return [];
  const r = await git(root, ['config', '-f', '.gitmodules', '--get-regexp', '^submodule\\..*\\.path$'], { allowFail: true });
  return r.stdout
    .split('\n')
    .map((l) => l.split(' ').slice(1).join(' ').trim())
    .filter(Boolean);
}

const PY_ENVS = ['.venv', 'venv', 'env'];

/**
 * The interpreter a venv was made from, from its pyvenv.cfg (`home = /path/to/bin`). Outside the
 * home folder a sandboxed command can read it anyway; inside it (pyenv, uv, mise), its install
 * folder has to be opened too. Never the home folder itself or a shallow folder such as ~/.local.
 */
function venvBase(venv: string): string[] {
  let cfg = '';
  try {
    cfg = readFileSync(join(venv, 'pyvenv.cfg'), 'utf8');
  } catch {
    return [];
  }
  const m = /^\s*home\s*=\s*(.+?)\s*$/m.exec(cfg);
  if (!m || !isAbsolute(m[1])) return [];
  const home = real(homedir());
  const bin = real(m[1]);
  const depth = (p: string) => (inside(p, home) ? relative(placeKey(home), placeKey(p)).split(sep).filter(Boolean).length : 0);
  return [bin, dirname(bin)].filter((p) => depth(p) >= 3);
}

/**
 * The project's installed dependencies: a Python virtual environment or node_modules at its
 * top. They are never committed, so the team's copy doesn't have them; Orchez links them into
 * each agent's folder instead. Folders git tracks are part of the copy already and left alone.
 */
export function findEnvs(root: string, tracked: Set<string> = new Set(), opts: { forbidden?: string[]; skipped?: string[] } = {}): ProjectEnv[] {
  const out: ProjectEnv[] = [];
  const home = real(homedir());
  const top = real(root);
  const forbidden = (opts.forbidden ?? []).map(real);
  // A folder the sandbox opens for reading must hold only dependencies: never a whole drive, the
  // home folder or anything around it, the project itself, or Orchez's own data (either way).
  const tooWide = (p: string) => dirname(p) === p || inside(home, p) || inside(top, p) || forbidden.some((f) => inside(f, p) || inside(p, f));
  const dirAt = (name: string): string | null => {
    if (tracked.has(name)) return null;
    const p = join(root, name);
    try {
      lstatSync(p);
      // Strict: a link no realpath can follow is skipped. real() would fall back to the link's own
      // place, which passes every check below while the sandbox would read where it leads.
      const r = realpathStrict(p);
      if (!statSync(r).isDirectory()) return null;
      if (tooWide(r)) {
        opts.skipped?.push(name);
        return null;
      }
      return r;
    } catch {
      return null;
    }
  };
  for (const name of PY_ENVS) {
    const p = dirAt(name);
    if (p && existsSync(join(p, 'pyvenv.cfg'))) out.push({ name, kind: 'python', path: p, readPaths: [...new Set([p, ...venvBase(p).filter((b) => !tooWide(b))])] });
  }
  const nm = dirAt('node_modules');
  if (nm) out.push({ name: 'node_modules', kind: 'node', path: nm, readPaths: [nm] });
  return out;
}

const readText = (p: string, max = 200_000): string | null => {
  try {
    const st = lstatSync(p);
    if (!st.isFile() || st.size > max) return null;
    return readFileSync(p, 'utf8');
  } catch {
    return null;
  }
};

/** How the project runs its tests, from the files at its top. Null when nothing says. */
export function detectTestCommand(root: string, envs: ProjectEnv[] = []): string | null {
  const has = (f: string) => existsSync(join(root, f));
  const pkg = readText(join(root, 'package.json'));
  if (pkg) {
    try {
      const test = (JSON.parse(pkg) as { scripts?: Record<string, unknown> }).scripts?.test;
      if (typeof test === 'string' && test.trim() && !/no test specified/.test(test)) {
        const pm = has('pnpm-lock.yaml') ? 'pnpm' : has('yarn.lock') ? 'yarn' : has('bun.lockb') || has('bun.lock') ? 'bun' : 'npm';
        return `${pm} test`;
      }
    } catch {
      // not JSON: try the others
    }
  }
  const py = envs.find((e) => e.kind === 'python');
  // A venv made on Windows has Scripts\python.exe instead of bin/python.
  const windowsVenv = !!py && existsSync(join(py.path, 'Scripts', 'python.exe')) && !existsSync(join(py.path, 'bin', 'python'));
  const python = py ? (windowsVenv ? `${py.name}\\Scripts\\python.exe` : `${py.name}/bin/python`) : 'python3';
  const pyproject = readText(join(root, 'pyproject.toml')) ?? '';
  const setupCfg = readText(join(root, 'setup.cfg')) ?? '';
  const tox = readText(join(root, 'tox.ini')) ?? '';
  const testsDir = ['tests', 'test'].some((d) => {
    try {
      return readdirSync(join(root, d)).some((f) => /^test_.*\.py$|_test\.py$/.test(f));
    } catch {
      return false;
    }
  });
  if (/\[tool\.pytest|pytest/.test(pyproject) || /\[tool:pytest\]/.test(setupCfg) || /\[pytest\]/.test(tox) || has('pytest.ini') || has('conftest.py') || testsDir) {
    return `${python} -m pytest`;
  }
  if (has('Cargo.toml')) return 'cargo test';
  if (has('go.mod')) return 'go test ./...';
  const make = readText(join(root, 'Makefile'));
  if (make && /^test\s*:/m.test(make)) return 'make test';
  return null;
}

/*
 * Commands the person pastes into a terminal: a POSIX shell on macOS and Linux, PowerShell on
 * Windows (the terminal Windows opens; Git Bash takes the same `cd` lines). cmd.exe has no `~`
 * and no single quotes, so its users get the folder from the message instead.
 */

/** For a command line shown to the person: quote a path that needs it. */
export function shellQuote(s: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') {
    // PowerShell: a comma, @ or $ means something in a bare word; in single quotes only the
    // quote itself does (any of its four forms), written twice.
    // A backslash is always quoted: Git Bash, which takes these lines too, would eat it.
    if (/^[\w./:~-]+$/.test(s)) return s;
    return `'${s.replace(/['\u2018\u2019\u201a\u201b]/g, (q) => q + q)}'`;
  }
  if (/^[\w@%+=:,./~-]+$/.test(s)) return s;
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * Like shellQuote, but a leading ~ stays outside the quotes, so the shell still expands it. On
 * Windows the rest is written with forward slashes, which PowerShell and Git Bash both take.
 */
export function shellPath(p: string, platform: NodeJS.Platform = process.platform): string {
  const home = platform === 'win32' ? /^~[\\/]/ : /^~\//;
  if (!home.test(p)) return shellQuote(p, platform);
  const rest = p.slice(2);
  return `~/${shellQuote(platform === 'win32' ? rest.replace(/\\/g, '/') : rest, platform)}`;
}

/** Commands to run one after another. Windows PowerShell 5 has no `&&`. */
const andThen = (commands: string[], platform: NodeJS.Platform = process.platform) => commands.join(platform === 'win32' ? '; ' : ' && ');

/**
 * git commands for one folder. Elsewhere that's `cd <folder>` first, chained with `&&`. On Windows
 * each command names the folder with `git -C`, by its full path: PowerShell 5 chains with `;`,
 * which carries on after a failed `cd` (its `cd` reads `[` and `]` as wildcards even in quotes),
 * and then git would run in whatever folder the person is in. PowerShell 5 doesn't expand a `~`
 * it passes to git either. A `git -C` that can't find the folder fails on its own.
 */
export function inFolder(abs: string, gitArgs: string[], platform: NodeJS.Platform = process.platform): string[] {
  if (platform === 'win32') return gitArgs.map((a) => `git -C ${shellQuote(abs, platform)} ${a}`);
  return [`cd ${shellPath(tilde(abs), platform)}`, ...gitArgs.map((a) => `git ${a}`)];
}

/** Store form of what was inspected. */
export function projectRef(info: ProjectInfo): ProjectRef {
  return {
    root: info.root,
    name: info.name,
    subdir: info.subdir,
    base: info.head,
    branch: info.branch,
    testCommand: info.testCommand,
    envs: info.envs,
    submodules: info.submodules,
    handback: null,
  };
}

// ---------------------------------------------------------------------------
// The team's copy

/**
 * Black writes its grammar and file caches into the folder it runs in when its cache folder is
 * set from an empty variable (S0b-Q4-r3 handed back three). Narrow names, so a project's own
 * pickles aren't hidden.
 */
const BLACK_CACHES = ['Grammar[0-9]*.pickle', 'PatternGrammar[0-9]*.pickle', '/cache.*.pickle'];

/**
 * Caches and build output that running a project's tests or tools leaves behind. A project
 * usually ignores these itself, but when it doesn't, the team's test runs must not end up in
 * the hand-back branch. Ignoring only affects untracked files: anything the project tracks
 * under these names is still committed when it changes.
 */
export const CACHE_EXCLUDES = [
  '__pycache__/',
  '*.py[cod]',
  '.pytest_cache/',
  '.mypy_cache/',
  '.ruff_cache/',
  '.hypothesis/',
  ...BLACK_CACHES,
  '.tox/',
  '.nox/',
  '*.egg-info/',
  '.coverage',
  '.coverage.*',
  '/node_modules/',
  '.next/',
  '.turbo/',
  '.parcel-cache/',
  '.eslintcache',
  '*.tsbuildinfo',
  '.DS_Store',
];

/**
 * What test runs and tools leave that can't decide what the next run shows: bytecode and tools'
 * own caches (each checks its sources again), never build output (.next/, .turbo/, *.tsbuildinfo)
 * a test could be reading. A maker's run in a folder that holds anything else ignored isn't
 * evidence for its commit.
 */
export function passiveLeftovers(project: ProjectRef): string[] {
  return [
    ...project.envs.map((e) => `/${e.name}`),
    '__pycache__/',
    '*.py[cod]',
    '.pytest_cache/',
    '.mypy_cache/',
    '.ruff_cache/',
    '.hypothesis/',
    ...BLACK_CACHES,
    '.coverage',
    '.coverage.*',
    '.eslintcache',
    '.DS_Store',
    // cargo rebuilds whatever changed before it tests, by its own fingerprints.
    ...(project.testCommand === 'cargo test' ? ['/target/'] : []),
  ];
}

/** Names the team's copy must never commit: the linked environments and test caches. Added to the clone's info/exclude. */
export function envExcludes(project: ProjectRef): string[] {
  return [...project.envs.map((e) => `/${e.name}`), ...CACHE_EXCLUDES, ...(project.testCommand === 'cargo test' ? ['/target/'] : [])];
}

/**
 * Make the run's `main/` a copy of the project's last commit, on a branch called `main`. It is
 * a clone, not a worktree of the person's repository: nothing the team does (branches,
 * worktrees, commits) is written into their `.git`. The clone keeps no remote, so nothing in it
 * points back at their repository.
 */
export async function cloneProject(project: ProjectRef, repo: string, opts: { run?: typeof git; retryMs?: number } = {}): Promise<void> {
  const run = opts.run ?? git;
  if (existsSync(join(repo, '.git'))) {
    // A copy that got as far as its main branch is done; one cut short is made again.
    if ((await run(repo, ['rev-parse', '-q', '--verify', 'refs/heads/main'], { allowFail: true })).code === 0) return;
    rmSync(repo, { recursive: true, force: true });
  }
  const parent = dirname(repo);
  // Local clones are the "file" protocol, which Orchez's git otherwise never allows.
  // Only the branch checked out there, and no tags: the team has no use for the rest.
  const clone = (extra: string[]) => run(parent, ['-c', 'protocol.file.allow=always', 'clone', '-q', '--no-checkout', '--single-branch', '--no-tags', ...extra, '--', project.root, basename(repo)], { allowFail: true });
  let r = await clone([]);
  // A local clone copies the object files one by one. Right after a commit, git's background
  // `gc --auto` may pack and delete them mid-copy ("failed to copy file … No such file or
  // directory"). Try again a moment later through git's own transport, which reads packs safely.
  for (let attempt = 1; r.code !== 0 && attempt <= 2 && cloneRaced(r.stderr); attempt++) {
    rmSync(repo, { recursive: true, force: true });
    await new Promise((res) => setTimeout(res, (opts.retryMs ?? 1500) * attempt));
    r = await clone(['--no-local']);
  }
  if (r.code !== 0) {
    rmSync(repo, { recursive: true, force: true });
    throw new ProjectError(`Couldn't copy ${tilde(project.root)}: ${r.stderr.trim().split('\n').pop() ?? 'git clone failed'}`);
  }
  // The person may have switched branch since picking the project: fetch the run's commit itself.
  if (!(await refAt(repo, project.base))) {
    const f = await git(repo, ['-c', 'protocol.file.allow=always', 'fetch', '-q', '--no-tags', '--no-write-fetch-head', '--recurse-submodules=no', '--', project.root, project.base], { allowFail: true });
    if (f.code !== 0 || !(await refAt(repo, project.base))) {
      throw new ProjectError(`Couldn't copy ${tilde(project.root)}: it no longer has the commit the run starts from (${project.base.slice(0, 7)}).`);
    }
  }
  await run(repo, ['checkout', '-q', '-B', 'main', project.base]);
  await run(repo, ['remote', 'remove', 'origin'], { allowFail: true });
  // Only `main` and the agents' branches belong here; the clone's other local branch goes.
  const heads = (await git(repo, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/'])).stdout.split('\n').filter((b) => b && b !== 'main');
  for (const b of heads) await git(repo, ['branch', '-q', '-D', b], { allowFail: true });
}

/** A clone that failed because objects moved while it copied them (a repack running at the same time). */
export function cloneRaced(stderr: string): boolean {
  return /failed to copy file|unable to (?:read|open) .*objects|packfile .* cannot be accessed|did not send all necessary objects|objects\/\S*: No such file or directory/i.test(stderr);
}

/** Take out the links linkEnvs made; anything else at those names stays. */
export function unlinkEnvs(dir: string, envs: ProjectEnv[]): void {
  for (const e of envs) {
    const at = join(dir, e.name);
    try {
      if (linksTo(at, e.path)) rmSync(at);
    } catch {
      // not there
    }
  }
}

/**
 * Whether `at` is a link to the folder `target`. Compared as places: on Windows the link is a
 * junction, and what it reads back as may be spelled differently from what it was made with.
 */
function linksTo(at: string, target: string): boolean {
  try {
    return lstatSync(at).isSymbolicLink() && samePlace(resolve(dirname(at), readlinkSync(at)), target);
  } catch {
    return false;
  }
}

/**
 * Link the project's environments into an agent's folder, so its tests can import what the
 * person installed. Links that are already right stay; anything else at that name (the agent
 * made its own folder there) is left alone. Returns the names it linked.
 */
export function linkEnvs(dir: string, envs: ProjectEnv[]): string[] {
  const made: string[] = [];
  for (const e of envs) {
    if (!existsSync(e.path)) continue;
    const at = join(dir, e.name);
    let st;
    try {
      st = lstatSync(at);
    } catch {
      st = null;
    }
    // Already linked, or something else of the agent's own is there: left as it is.
    if (st) continue;
    // A junction on Windows: unlike a folder link, making one needs no special rights.
    symlinkSync(e.path, at, process.platform === 'win32' ? 'junction' : 'dir');
    made.push(e.name);
  }
  return made;
}

// ---------------------------------------------------------------------------
// What the planner and the agents are told

const OVERVIEW_FILES = 220;
const README_CHARS = 3_000;
const KEY_FILE_CHARS = 1_500;
const KEY_FILES = ['package.json', 'pyproject.toml', 'setup.cfg', 'Cargo.toml', 'go.mod', 'Makefile', 'CONTRIBUTING.md'];

/** A file list for a prompt: every file of a small project, folders with counts for a big one. */
export function fileTree(files: string[], max = OVERVIEW_FILES): string {
  if (files.length <= max) return files.map((f) => `- ${f}`).join('\n');
  const counts = new Map<string, number>();
  const top: string[] = [];
  for (const f of files) {
    const parts = f.split('/');
    if (parts.length === 1) {
      top.push(f);
      continue;
    }
    // Two levels deep: src/, src/components/
    for (const depth of [1, 2]) {
      if (parts.length > depth) {
        const d = `${parts.slice(0, depth).join('/')}/`;
        counts.set(d, (counts.get(d) ?? 0) + 1);
      }
    }
  }
  const dirs = [...counts].sort((a, b) => a[0].localeCompare(b[0]));
  const lines = [...top.slice(0, 60).map((f) => `- ${f}`), ...(top.length > 60 ? [`- (and ${top.length - 60} more files at the top)`] : [])];
  for (let i = 0; i < dirs.length; i++) {
    if (lines.length >= max) {
      lines.push(`- (and ${dirs.length - i} more folders)`);
      break;
    }
    const [d, n] = dirs[i];
    lines.push(`- ${d} (${n} file${n === 1 ? '' : 's'})`);
  }
  return lines.join('\n');
}

/**
 * What Orchez tells the planner about the project: the file tree, the README and the files that
 * say how it's built and tested. The planner can't open files, so this is all it sees; the
 * agents read the rest themselves.
 */
export async function projectOverview(project: ProjectRef, repo: string): Promise<string> {
  const files = (await git(repo, ['ls-files', '-z'])).stdout.split('\0').filter(Boolean);
  const lines = [
    `The project is ${project.name}, a git repository with ${files.length} files. The team works on a copy of its last commit (${project.base.slice(0, 7)}${project.branch ? ` on ${project.branch}` : ''}); the person merges the result themselves.`,
  ];
  if (project.subdir) lines.push(`The person picked the folder ${project.subdir}/, so the job is most likely about that part.`);
  lines.push(
    project.testCommand
      ? `Tests run with \`${project.testCommand}\` from the project's top folder.`
      : 'Orchez found no test command. The README or the build files may say how tests run.',
  );
  if (project.envs.length) {
    lines.push(`Installed dependencies are linked, read-only, into the folder of every agent that runs code in the sandbox: ${project.envs.map((e) => `${e.name} (${e.kind === 'python' ? 'Python' : 'Node'})`).join(', ')}.`);
  }
  if (project.submodules.length) lines.push(`Submodules are empty in the copy: ${listOf(project.submodules, 6)}.`);
  lines.push('', '### Files', fileTree(files));
  const readme = files.find((f) => /^readme(\.(md|rst|txt))?$/i.test(f));
  if (readme) {
    const text = readText(join(repo, readme));
    if (text) lines.push('', `### ${readme}${text.length > README_CHARS ? ` (the first ${README_CHARS.toLocaleString('en')} characters)` : ''}`, text.slice(0, README_CHARS).trim());
  }
  for (const f of KEY_FILES) {
    if (!files.includes(f)) continue;
    const text = readText(join(repo, f));
    if (!text) continue;
    lines.push('', `### ${f}${text.length > KEY_FILE_CHARS ? ' (start)' : ''}`, text.slice(0, KEY_FILE_CHARS).trim());
  }
  return lines.join('\n');
}

/** The part of every agent's system prompt that is about working in someone's project. */
export function projectRules(project: ProjectRef, opts: { linked?: boolean; orchezRunsSuite?: boolean } = { linked: true }): string {
  const lines = [
    '## Working in an existing project',
    `Your folder is a copy of the person's project ${project.name}. Read the code around a change before you make it, and follow the project's own style.`,
    '- Change only what your task needs. Don’t reformat files, rename things or tidy up code you aren’t asked to touch: the person reviews every changed line.',
    '- Add or update a test for every change in behaviour, next to the project’s existing tests.',
    project.testCommand
      ? opts.orchezRunsSuite
        ? `- The project's tests run with \`${project.testCommand}\`. When you can run code, run the tests that cover your change while you work. Orchez runs the whole suite (\`${project.testCommand}\`) on the code you hand over and shows the result to the reviewer, so you don't need to run all of it yourself.`
        : `- The project's tests run with \`${project.testCommand}\`. When you can run code, run the tests that cover your change while you work. Then, after your last change and before you report, run the whole suite once with exactly \`${project.testCommand}\` (nothing added, no pipe). Orchez records that run for the code you hand over, and the reviewer uses it instead of running everything again.`
      : '- Find out how the project runs its tests (README, build files) and use that.',
    '- Don’t commit build output, caches or installed dependencies.',
  ];
  if (project.subdir) lines.push(`- The person pointed at ${project.subdir}/; stay there unless the task needs more.`);
  if (project.envs.length && opts.linked) lines.push(`- ${project.envs.map((e) => e.name).join(' and ')} ${project.envs.length === 1 ? 'is' : 'are'} the person's installed dependencies, linked in read-only. Don’t change or reinstall them.`);
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Changes and the hand-back

/** Paths Orchez itself writes into the team's copy; never part of what goes back. */
const OWN_PATHS = ['.team'];

export interface ChangedFile {
  path: string;
  /** A added, M modified, D deleted, T type changed (a file became a link, say). */
  status: 'A' | 'M' | 'D' | 'T';
  additions: number | null;
  deletions: number | null;
  /** When the result is a symbolic link: where it points, as written in the link. */
  link?: string;
}

const exclude = OWN_PATHS.map((p) => `:(exclude)${p}`);

/**
 * Diff options for anything Orchez shows or counts: no text conversion and no outside diff
 * program, which a .gitattributes file in the team's copy could otherwise pick from the
 * person's git config and so make run.
 */
const DIFF = ['diff', '--no-renames', '--no-textconv', '--no-ext-diff'];

/** What the team changed since the run started: the files, with lines added and removed. `ref` may be a commit or a tree. */
export async function projectChanges(repo: string, base: string, ref = 'main'): Promise<ChangedFile[]> {
  const raw = (await git(repo, [...DIFF, '--raw', '--no-abbrev', '-z', base, ref, '--', '.', ...exclude])).stdout.split('\0');
  const stats = (await git(repo, [...DIFF, '--numstat', '-z', base, ref, '--', '.', ...exclude])).stdout.split('\0');
  const counts = new Map<string, [number | null, number | null]>();
  for (const s of stats) {
    const m = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(s);
    if (m) counts.set(m[3], [m[1] === '-' ? null : Number(m[1]), m[2] === '-' ? null : Number(m[2])]);
  }
  const out: ChangedFile[] = [];
  for (let i = 0; i + 1 < raw.length; i += 2) {
    // :<old mode> <new mode> <old object> <new object> <status>
    const m = /^:(\d+) (\d+) ([0-9a-f]+) ([0-9a-f]+) ([A-Z])/.exec(raw[i]);
    const path = raw[i + 1];
    if (!m || !path) continue;
    const status = m[5];
    const [additions, deletions] = counts.get(path) ?? [null, null];
    const file: ChangedFile = { path, status: (['A', 'M', 'D', 'T'] as const).includes(status as never) ? (status as ChangedFile['status']) : 'M', additions, deletions };
    if (m[2] === '120000' && status !== 'D') file.link = (await git(repo, ['cat-file', 'blob', m[4]])).stdout;
    out.push(file);
  }
  return out;
}

/** Whether a link at `path` (in the repository) points outside it: an absolute target, or one that climbs above the top. */
export function linkLeavesProject(path: string, target: string): boolean {
  const t = target.replace(/\\/g, '/');
  if (!t || t.startsWith('/') || /^[A-Za-z]:/.test(t)) return true;
  const resolved = posix.normalize(posix.join(posix.dirname(path), t));
  return resolved === '..' || resolved.startsWith('../');
}

/** The diff of one changed file, as text. Only files in the change list can be asked for. */
export async function projectFileDiff(repo: string, base: string, path: string, maxBytes = 512 * 1024): Promise<{ path: string; diff: string | null; reason?: string }> {
  const changes = await projectChanges(repo, base);
  if (!changes.some((c) => c.path === path)) throw new ProjectError(`${path} has no changes.`);
  const d = (await git(repo, [...DIFF, '--no-color', base, 'main', '--', `:(literal)${path}`])).stdout;
  if (d.length > maxBytes) return { path, diff: null, reason: 'too large to show here' };
  return { path, diff: d };
}

/** The steps the person follows to look at, take or throw away the work, as shell commands. */
export function handBackSteps(project: ProjectRef, platform: NodeJS.Platform = process.platform): string[] {
  const hb = project.handback;
  if (!hb) return [];
  const [diff, merge, drop] = [`diff ${project.base.slice(0, 7)} ${hb.branch}`, `merge ${hb.branch}`, `branch -D ${hb.branch}`];
  const lines = inFolder(project.root, [diff, merge, drop], platform);
  const notes = ['   # see every change', "   # take it into the branch you're on", '   # or throw it away'];
  const first = lines.length - 3;
  return lines.map((l, i) => (i >= first ? l + notes[i - first] : l));
}

/** The branch name for a run's hand-back: orchez/<title>, cut at a whole word. */
export function handBackName(run: Pick<Run, 'id' | 'title'>): string {
  const words = run.title
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/[\s-]+/)
    .filter(Boolean);
  let slug = '';
  for (const w of words) {
    const next = slug ? `${slug}-${w}` : w;
    if (next.length > 48) break;
    slug = next;
  }
  return slug || words[0]?.slice(0, 48) || run.id;
}

async function refAt(root: string, ref: string): Promise<string | null> {
  const r = await git(root, ['rev-parse', '-q', '--verify', `${ref}^{commit}`], { allowFail: true });
  return r.code === 0 ? r.stdout.trim() : null;
}

/** Branches checked out in the person's repository or any of its worktrees: never written. */
async function checkedOut(root: string): Promise<Set<string>> {
  const out = (await git(root, ['worktree', 'list', '--porcelain'], { allowFail: true })).stdout;
  return new Set([...out.matchAll(/^branch (.+)$/gm)].map((m) => m[1].trim()));
}

export interface HandBackResult {
  /** Null when the team changed nothing, so there was nothing to hand back. */
  handback: HandBack | null;
  steps: string[];
}

/**
 * Give the team's work back to the person: one commit on top of the commit the run started
 * from, with every change except Orchez's own `.team/` folder, as a new branch in their
 * repository. Only `refs/heads/<branch>` is written there; the branch they have checked out,
 * their files and their index stay as they were. A later hand-back of the same run moves the
 * same branch, unless the person moved it, checked it out or deleted it, in which case it
 * gets a new name (or the same name again, if it was deleted). Links that lead out of the
 * project are never handed back.
 */
export async function handBackProject(run: Run, opts: { tasks?: Task[]; roots?: string[]; forbidden?: string[] } = {}): Promise<HandBackResult> {
  const project = run.project;
  if (!project) throw new ProjectError('This run doesn’t work in a project of yours.');
  const repo = join(run.workspace, 'main');
  if (!existsSync(join(repo, '.git'))) throw new ProjectError('The team hasn’t started on a copy of your project yet.');
  if (!(await refAt(repo, project.base))) throw new ProjectError('The run’s copy doesn’t have the commit it started from any more.');
  const still = `The work is still in ${tilde(repo)}.`;

  // The result's tree, minus Orchez's own folder (put back the way the project had it, if it had one).
  // Scratch names are new each time, so two hand-backs can't share them.
  const scratch = randomBytes(6).toString('hex');
  const index = join(run.workspace, `handback-${scratch}.index`);
  const env = { GIT_INDEX_FILE: index };
  let tree: string;
  try {
    await git(repo, ['read-tree', 'main'], { env });
    await git(repo, ['rm', '-r', '-q', '--cached', '--ignore-unmatch', '--', ...OWN_PATHS], { env });
    const theirs = (await git(repo, ['ls-tree', '-r', '-z', project.base, '--', ...OWN_PATHS])).stdout.split('\0').filter(Boolean);
    for (const line of theirs) {
      const m = /^(\d+) \w+ ([0-9a-f]+)\t([\s\S]+)$/.exec(line);
      if (m) await git(repo, ['update-index', '--add', '--cacheinfo', `${m[1]},${m[2]},${m[3]}`], { env });
    }
    tree = (await git(repo, ['write-tree'], { env })).stdout.trim();
  } finally {
    rmSync(index, { force: true });
  }
  const baseTree = (await git(repo, ['rev-parse', `${project.base}^{tree}`])).stdout.trim();
  if (tree === baseTree) return { handback: null, steps: [] };

  // A link the team made that leads out of the project (to ~/.aws/credentials, say) would be
  // there, pointing at the person's files, once they check the branch out.
  const changes = await projectChanges(repo, project.base, tree);
  const outward = changes.filter((c) => c.link !== undefined && linkLeavesProject(c.path, c.link));
  if (outward.length) {
    const [first] = outward;
    throw new ProjectError(
      `Couldn't hand the work back: ${first.path} is a link to ${first.link}, outside the project${outward.length > 1 ? ` (and ${outward.length - 1} more like it)` : ''}. Orchez never hands back links that lead out of your project. ${still}`,
    );
  }

  // The project must still be its own repository, in a place Orchez may write to. Without its
  // .git, git would find a repository around it (a dotfiles repository in the home folder).
  const root = project.root;
  const top = existsSync(root) ? await git(root, ['rev-parse', '--show-toplevel'], { allowFail: true }) : null;
  if (!top || top.code !== 0 || !samePlace(top.stdout.trim(), root)) {
    throw new ProjectError(`Couldn't hand the work back: ${tilde(root)} is gone or isn't a git repository any more. ${still}`);
  }
  checkPlace(real(root), tilde(root), (opts.roots ?? defaultProjectRoots()).map(real), (opts.forbidden ?? []).map(real), real(homedir()));
  if ((await git(root, ['rev-parse', '--is-shallow-repository'], { allowFail: true })).stdout.trim() === 'true' && !(await refAt(root, project.base))) {
    throw new ProjectError(`Couldn't hand the work back: ${tilde(root)} no longer has the commit the run started from. ${still}`);
  }

  // The person's own name on the commit, as for anything they make with a tool on their computer.
  const who = async (key: string) => (await git(root, ['config', '--get', key], { allowFail: true })).stdout.trim();
  const name = (await who('user.name')) || 'Orchez';
  const email = (await who('user.email')) || 'orchez@localhost';
  const tasks = (opts.tasks ?? []).filter((t) => t.status === 'done' && t.kind === 'work');
  const message = [
    run.title,
    '',
    `Made by an Orchez team (run ${run.id}) on top of ${project.base.slice(0, 7)}.`,
    ...(tasks.length ? ['', ...tasks.map((t) => `- ${t.title}`)] : []),
    '',
  ].join('\n');
  // Pick the branch: the one this run made before if the person left it alone, else a new name.
  const busy = await checkedOut(root);
  const prefix = (await refAt(root, 'refs/heads/orchez')) ? 'orchez-' : 'orchez/';
  const free = async (candidate: string) => {
    if ((await git(root, ['check-ref-format', '--branch', candidate], { allowFail: true })).code !== 0) return false;
    if (busy.has(`refs/heads/${candidate}`) || (await refAt(root, `refs/heads/${candidate}`))) return false;
    // A branch named like a folder of this one (orchez/fix/x vs orchez/fix), or the other way round, can't be made.
    if ((await git(root, ['for-each-ref', '--count=1', '--format=%(refname)', `refs/heads/${candidate}/`])).stdout.trim()) return false;
    const parts = candidate.split('/');
    for (let i = 1; i < parts.length; i++) if (await refAt(root, `refs/heads/${parts.slice(0, i).join('/')}`)) return false;
    return true;
  };
  const prev = project.handback;
  let branch: string | null = null;
  // What the branch must still point at when it is written: nothing for a new one.
  let expected = '';
  // A branch still where this run left it grows by one commit on top, so a person who already
  // merged the earlier hand-back gets only what's new, and the branch only moves forward.
  let parent = project.base;
  if (prev && !busy.has(`refs/heads/${prev.branch}`)) {
    const at = await refAt(root, `refs/heads/${prev.branch}`);
    if (at === prev.sha && (await refAt(repo, prev.sha))) {
      branch = prev.branch;
      parent = prev.sha;
      expected = prev.sha;
      if ((await git(repo, ['rev-parse', `${prev.sha}^{tree}`])).stdout.trim() === tree) {
        return { handback: prev, steps: handBackSteps(project) };
      }
    } else if (at === null && (await free(prev.branch))) {
      branch = prev.branch;
    }
  }
  if (!branch) {
    const stem = `${prefix}${handBackName(run)}`;
    for (let i = 1; i < 100 && !branch; i++) {
      const candidate = i === 1 ? stem : `${stem}-${i}`;
      if (await free(candidate)) branch = candidate;
    }
    if (!branch) throw new ProjectError('Couldn’t find a free branch name in your repository.');
  }

  const commit = (
    await git(repo, ['-c', `user.name=${name}`, '-c', `user.email=${email}`, 'commit-tree', tree, '-p', parent, '-m', message])
  ).stdout.trim();
  const scratchRef = `refs/orchez/handback-${scratch}`;
  await git(repo, ['update-ref', scratchRef, commit]);
  try {
    // Only the objects: no ref is written by the fetch, no upkeep, no submodules, and every
    // object checked on the way in.
    const f = await git(
      root,
      [
        '-c',
        'protocol.file.allow=always',
        '-c',
        'fetch.fsckObjects=true',
        '-c',
        'gc.auto=0',
        '-c',
        'maintenance.auto=false',
        'fetch',
        '-q',
        '--no-tags',
        '--no-write-fetch-head',
        '--recurse-submodules=no',
        '--',
        repo,
        scratchRef,
      ],
      { allowFail: true },
    );
    if (f.code !== 0 || (await git(root, ['cat-file', '-e', `${commit}^{commit}`], { allowFail: true })).code !== 0) {
      throw new ProjectError(`Couldn't copy the work into ${tilde(root)}: ${f.stderr.trim().split('\n').pop() || 'git fetch failed'}. ${still}`);
    }
  } finally {
    await git(repo, ['update-ref', '-d', scratchRef], { allowFail: true });
  }
  // Then the branch, in one step that fails if anyone made or moved it meanwhile. Checked out
  // since the name was picked: left alone, the next try picks another name.
  if ((await checkedOut(root)).has(`refs/heads/${branch}`)) {
    throw new ProjectError(`Couldn't hand the work back: ${branch} was checked out meanwhile. Try again. ${still}`);
  }
  const u = await git(root, ['update-ref', '-m', `orchez: hand back run ${run.id}`, `refs/heads/${branch}`, commit, expected], { allowFail: true });
  if (u.code !== 0) {
    throw new ProjectError(`Couldn't create the branch ${branch} in ${tilde(root)}: it changed while Orchez was writing it. Try again. ${still}`);
  }
  if ((await refAt(root, `refs/heads/${branch}`)) !== commit) throw new GitError(`the branch ${branch} doesn't point at the work after the hand-back`, '', null);
  const handback: HandBack = { branch, sha: commit, files: changes.length, at: Date.now() };
  return { handback, steps: handBackSteps({ ...project, handback }) };
}
