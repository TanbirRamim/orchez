import { execFile, spawn } from 'node:child_process';
import { closeSync, existsSync, fstatSync, lstatSync, mkdirSync, readFileSync, readSync, readdirSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, posix, relative, sep } from 'node:path';
import { READ_CHECK, UnsafePathError, openNoFollow, resolveInside, writeFilesInside } from './safe-path.ts';
import { findExecutable, gitPlatformConfig, killTree, looksLikePath } from './platform/index.ts';

export class GitError extends Error {
  constructor(
    message: string,
    readonly stderr: string,
    readonly code: number | null,
  ) {
    super(message);
    this.name = 'GitError';
  }
}

const gitPaths = new Map<string, string>();

/**
 * The git to run. On Windows it is always a full path: given a bare name, Windows looks in
 * the working folder (an agent's worktree) before PATH, so a git.exe an agent wrote there
 * would run with Orchez's rights. Not found on PATH means a path that doesn't exist, which
 * fails with ENOENT like a missing git does elsewhere.
 */
export function gitCommand(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string {
  const name = env.ORCHEZ_GIT || 'git';
  // A relative ORCHEZ_GIT means a file under Orchez's own folder, never one in the agent's.
  if (platform !== 'win32') return looksLikePath(name, platform) && !posix.isAbsolute(name) ? posix.resolve(name) : name;
  const key = `${name}\0${env.PATH ?? env.Path ?? ''}`;
  let found: string | null | undefined = gitPaths.get(key);
  if (found === undefined) {
    // Only .exe and .com, as Windows' own lookup for a program does: a git.cmd or git.bat
    // wrapper earlier on PATH can't be started without a shell (EINVAL).
    found = findExecutable(name, { platform, env: { ...env, PATHEXT: '.COM;.EXE' } });
    // only a hit is remembered, so installing git while Orchez runs is picked up
    if (found) gitPaths.set(key, found);
  }
  return found ?? `${env.SystemRoot || 'C:\\Windows'}\\orchez-git-not-found\\git.exe`;
}
const GIT = () => gitCommand();

/**
 * The environment git runs with. Every GIT_* variable is dropped: GIT_DIR, GIT_WORK_TREE,
 * GIT_INDEX_FILE and friends would point our commands at some other repository (for
 * example when Orchez is started from inside a git hook).
 */
function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('GIT_')) env[k] = v;
  return { ...env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' };
}

/**
 * Git that can't run at all says so in plain words, with what to run. On a Mac, /usr/bin/git
 * is a stub that needs Apple's Command Line Tools and an accepted Xcode licence; without
 * them every git command fails before it starts. Null for any other failure.
 */
export function explainGitFailure(output: string): string | null {
  if (/xcodebuild -license|agreed? to the Xcode (and Apple SDKs )?license/i.test(output)) {
    return 'Git needs the Xcode licence accepted. Run "sudo xcodebuild -license" in Terminal, agree to it, then try again.';
  }
  if (/invalid active developer path|missing xcrun|No developer tools were found|requires the command line developer tools|xcode-select --install/i.test(output)) {
    return 'Git needs Apple\'s Command Line Tools. Run "xcode-select --install" in Terminal, finish the install, then try again.';
  }
  return null;
}

const GIT_MISSING =
  process.platform === 'darwin'
    ? 'Git isn\'t installed. Run "xcode-select --install" in Terminal to get it with Apple\'s Command Line Tools, then try again.'
    : 'Git isn\'t installed, or it isn\'t on the PATH. Install it from https://git-scm.com/downloads, then try again.';

/** Can Orchez run git here? `detail` is git's version, or what to do about it. */
export function checkGit(): Promise<{ ok: boolean; detail: string }> {
  return new Promise((res) => {
    execFile(GIT(), ['--version'], { env: gitEnv(), timeout: 15_000, windowsHide: true }, (err, stdout, stderr) => {
      if (!err) return res({ ok: true, detail: String(stdout).trim() });
      const missing = (err as NodeJS.ErrnoException).code === 'ENOENT';
      const why = String(stderr).trim() || err.message;
      res({ ok: false, detail: missing ? GIT_MISSING : (explainGitFailure(why) ?? `Git doesn't work here: ${why.split('\n')[0].slice(0, 300)}`) });
    });
  });
}

export function git(
  cwd: string,
  args: string[],
  opts: { allowFail?: boolean; env?: Record<string, string>; timeoutMs?: number } = {},
): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((res, rej) => {
    const child = spawn(
      GIT(),
      // No hooks, no file-system monitor, no transports: nothing in a repository's config or
      // folders gets to start a program. Orchez never fetches or pushes. No background upkeep
      // either: a commit or merge would otherwise leave a detached `git maintenance` running,
      // whose lock in .git/objects can break deleting a run or copying a project. gitPlatformConfig
      // adds the empty hooks folder, no line-ending conversion and long paths on Windows.
      ['-c', 'commit.gpgsign=false', '-c', 'core.fsmonitor=false', '-c', 'protocol.allow=never', '-c', 'maintenance.auto=false', '-c', 'gc.auto=0', ...gitPlatformConfig(), ...args],
      {
        cwd,
        // Our own variables (a temporary index for the hand-back) go on after the GIT_* sweep.
        env: { ...gitEnv(), ...opts.env },
        windowsHide: true,
        // Its own process group, so stopping it reaches what it started (see stop).
        detached: process.platform !== 'win32',
      },
    );
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let read = 0;
    // Output past MAX_OUTPUT, or a timeout, stops git with everything it started, and git()
    // answers only once it has exited. Ending just the first process isn't enough: on Windows
    // that is Git for Windows' git.exe, which starts the real git, and the real one kept running
    // in the folder, so the folder couldn't be deleted.
    let stopped = false;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      if (child.pid) killTree(child.pid, 'SIGTERM');
      // One that ignores that, or something still holding its output, doesn't keep git() waiting.
      setTimeout(() => {
        if (child.pid && child.exitCode === null && child.signalCode === null) killTree(child.pid, 'SIGKILL');
        child.stdout?.destroy();
        child.stderr?.destroy();
      }, 5000).unref();
    };
    const timer = opts.timeoutMs ? setTimeout(stop, opts.timeoutMs) : null;
    child.stdout?.on('data', (chunk: Buffer) => {
      if (stopped) return;
      read += chunk.length;
      if (read > MAX_OUTPUT) stop();
      else out.push(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stopped) return;
      read += chunk.length;
      if (read > MAX_OUTPUT) stop();
      else err.push(chunk);
    });
    let settled = false;
    const finish = (failure: (Error & { code?: number | string }) | null, exitCode: number | null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      const stdout = Buffer.concat(out).toString('utf8');
      const stderr = Buffer.concat(err).toString('utf8');
      // Stopped is failed, even if git managed to exit 0 first: its output was cut short.
      const failed = failure ?? (stopped || exitCode !== 0 ? new Error(stopped ? 'its output was too large, or it took too long' : `exit code ${exitCode}`) : null);
      const code = failure ? 1 : stopped || exitCode === null ? (failed ? 1 : 0) : exitCode;
      // Git that can't start (not installed, or a Mac without the tools or the licence) fails
      // the same way every time, even with allowFail: say what to do instead.
      // ENOENT is also what a missing working folder gives; that one is not about git.
      const setup = failed ? (failure?.code === 'ENOENT' ? (existsSync(cwd) ? GIT_MISSING : null) : explainGitFailure(stderr)) : null;
      if (setup) rej(new GitError(setup, stderr, code));
      else if (failed && !opts.allowFail) rej(new GitError(`git ${args.join(' ')} failed: ${stderr || failed.message}`, stderr, code));
      else res({ stdout, stderr, code });
    };
    child.on('error', (e) => {
      child.stdout?.destroy();
      child.stderr?.destroy();
      finish(e, null);
    });
    child.on('close', (exitCode) => finish(null, exitCode));
  });
}

/** The most output git() reads from one git command. */
const MAX_OUTPUT = 32 * 1024 * 1024;

const MAX_SCAN = 4 * 1024 * 1024;

export interface Integration {
  merged: boolean;
  /** Files git could not merge (main moved during the turn). */
  conflicts: string[];
  /** Files on the branch that still contain conflict hunks; nothing was merged. */
  markers: string[];
  /** The user's unsaved changes in main/ that block the merge; nothing was merged. */
  dirty: string[];
  files: string[];
}

/** The note shown when the user's own edits in main/ stop the team. */
export function dirtyMainNote(files: string[]): string {
  const list = files.slice(0, 4).join(', ') + (files.length > 4 ? ` and ${files.length - 4} more` : '');
  return `You have unsaved changes in main/ (${list}). The team merges its work there, so commit or undo them, then resume.`;
}

/**
 * A real conflict hunk: a `<<<<<<<` line, then a `=======` line, then a `>>>>>>>` line.
 * A Markdown heading underlined with equals signs on its own is not one.
 */
export function hasConflictHunk(text: string): boolean {
  return /^<{7}(?: .*)?\r?$[\s\S]*?^={7}\r?$[\s\S]*?^>{7}(?: .*)?\r?$/m.test(text);
}

const IGNORED_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', '.next', '.venv', '__pycache__', '.orchez']);

/** Where Orchez puts things for one turn inside a worktree (the page check's screenshots). Never committed. */
export const TURN_FOLDER = '.orchez';

/**
 * One run = one git repository. `main/` holds the integrated result. Each agent works
 * in its own worktree on branch `agents/<id>`, so two agents can never overwrite each
 * other's half-finished files. After every turn the coordinator commits the agent's
 * worktree and merges it into main.
 */
export class Workspace {
  readonly repo: string;
  constructor(readonly root: string) {
    this.repo = join(root, 'main');
  }

  worktree(agentId: string) {
    return join(this.root, 'worktrees', agentId);
  }

  branch(agentId: string) {
    return `agents/${agentId}`;
  }

  /**
   * Start the run's repository from a copy of the person's project instead of an empty folder
   * (see project.ts). `clone` makes the copy; this sets up the rest like `init` does.
   */
  async initFrom(clone: (repo: string) => Promise<void>, excludes: string[] = []) {
    // Done only once the copy has its main branch; a copy cut short is made again by `clone`.
    if (existsSync(join(this.repo, '.git')) && (await git(this.repo, ['rev-parse', '-q', '--verify', 'refs/heads/main'], { allowFail: true })).code === 0) return;
    mkdirSync(this.root, { recursive: true });
    await clone(this.repo);
    await git(this.repo, ['config', 'user.name', 'Coordinator']);
    await git(this.repo, ['config', 'user.email', 'coordinator@orchez.local']);
    this.ensureExcludes(excludes);
  }

  async init(goal: string) {
    if (existsSync(join(this.repo, '.git'))) return;
    mkdirSync(this.repo, { recursive: true });
    await git(this.repo, ['init', '-q', '-b', 'main']);
    await git(this.repo, ['config', 'user.name', 'Coordinator']);
    await git(this.repo, ['config', 'user.email', 'coordinator@orchez.local']);
    // Also for the user's own git commands in main/: Git for Windows converts to CRLF by default.
    await git(this.repo, ['config', 'core.autocrlf', 'false']);
    this.ensureExcludes();
    writeFileSync(join(this.repo, 'GOAL.md'), `# Goal\n\n${goal.trim()}\n`);
    await git(this.repo, ['add', '-A']);
    await git(this.repo, ['commit', '-q', '-m', 'Start run']);
  }

  /**
   * The private git directory of an agent's worktree, as registered in main's repository
   * (`main/.git/worktrees/<name>`). This comes from our own repository, never from the
   * `.git` file inside the worktree, which the agent can overwrite.
   */
  private worktreeGitDir(agentId: string): string | null {
    const wt = this.worktree(agentId);
    if (!existsSync(wt)) return null;
    const realWt = canonicalPath(wt);
    const base = join(this.repo, '.git', 'worktrees');
    if (!existsSync(base)) return null;
    const names = readdirSync(base);
    // git names the entry after the folder, so try that first
    names.sort((a, b) => (a === basename(wt) ? -1 : b === basename(wt) ? 1 : 0));
    for (const name of names) {
      try {
        const pointer = readFileSync(join(base, name, 'gitdir'), 'utf8').trim();
        if (canonicalPath(dirname(pointer)) === realWt) return join(base, name);
      } catch {
        // a stale entry whose folder is gone
      }
    }
    return null;
  }

  /**
   * Run git in an agent's worktree with an explicit --git-dir and --work-tree, so a `.git`
   * file rewritten by the agent cannot send our commits to another repository. If the
   * pointer file was changed, it is put back.
   */
  private async wtGit(agentId: string, args: string[], opts: { allowFail?: boolean } = {}) {
    const wt = this.worktree(agentId);
    const gitDir = this.worktreeGitDir(agentId);
    if (!gitDir) throw new GitError(`the worktree for ${agentId} is not registered with the run's repository`, '', null);
    this.repairPointer(wt, gitDir);
    return git(wt, ['--git-dir', gitDir, '--work-tree', wt, ...args], opts);
  }

  /** Agents whose `.git` pointer had to be put back since the last call. */
  readonly repaired = new Set<string>();

  private repairPointer(wt: string, gitDir: string) {
    const p = join(wt, '.git');
    let st;
    try {
      st = lstatSync(p);
    } catch {
      st = null;
    }
    if (st?.isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(p, 'utf8'));
      try {
        if (m && canonicalPath(m[1].trim()) === canonicalPath(gitDir)) return;
      } catch {
        // points at something that doesn't exist: rewrite it
      }
    }
    if (st?.isDirectory()) throw new GitError(`${p} was replaced by a folder; refusing to continue`, '', null);
    if (st) unlinkSync(p); // a link or a rewritten file: never write through it
    writeFileSync(p, `gitdir: ${gitDir}\n`, { flag: 'wx' });
    this.repaired.add(basename(wt));
  }

  async ensureWorktree(agentId: string): Promise<string> {
    const wt = this.worktree(agentId);
    if (existsSync(wt) && this.worktreeGitDir(agentId)) return wt;
    mkdirSync(dirname(wt), { recursive: true });
    const hasBranch = (await git(this.repo, ['rev-parse', '--verify', '--quiet', this.branch(agentId)], { allowFail: true })).code === 0;
    // Clean up a stale registration (e.g. the folder was deleted by hand).
    await git(this.repo, ['worktree', 'prune'], { allowFail: true });
    if (hasBranch) await git(this.repo, ['worktree', 'add', '-q', wt, this.branch(agentId)]);
    else await git(this.repo, ['worktree', 'add', '-q', '-b', this.branch(agentId), wt, 'main']);
    return wt;
  }

  /**
   * Remove an agent's worktree. On Windows a file still held open (an editor, an antivirus
   * scan, a process that outlived its turn) makes `git worktree remove` fail, so it is tried
   * again, then the folder is deleted directly and the registration pruned.
   */
  async removeWorktree(agentId: string) {
    await this.removeCheckout(this.worktree(agentId));
  }

  /** The commit an agent's worktree last took in from main: what it started its turn from, without its own changes. */
  async baseOf(agentId: string): Promise<string> {
    return (await git(this.repo, ['merge-base', 'main', this.branch(agentId)])).stdout.trim();
  }

  /**
   * A checkout of `commit`, detached, in the run's tries/<agent> folder: the page as it was at a
   * fixed point, which merges into main/ can't change while Orchez tries it. One per agent; one
   * left by an earlier try goes first. Take it away with `removeCheckout`.
   */
  async checkoutCopy(agentId: string, commit: string): Promise<string> {
    const dir = join(this.root, 'tries', basename(this.worktree(agentId)));
    await this.removeCheckout(dir);
    mkdirSync(dirname(dir), { recursive: true });
    await git(this.repo, ['worktree', 'add', '--detach', '-q', dir, commit]);
    return dir;
  }

  /** Every copy left in tries/ (a crash during a try, or an agent removed since). */
  async removeCopies() {
    const dir = join(this.root, 'tries');
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir)) await this.removeCheckout(join(dir, name));
  }

  /** Take away a worktree or a copy, and its registration (see removeWorktree). */
  async removeCheckout(wt: string) {
    for (let attempt = 0; attempt < 3 && existsSync(wt); attempt++) {
      if (attempt) await new Promise((r) => setTimeout(r, 200 * attempt));
      await git(this.repo, ['worktree', 'remove', '--force', wt], { allowFail: true });
    }
    if (existsSync(wt)) rmSync(wt, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    await git(this.repo, ['worktree', 'prune'], { allowFail: true });
  }

  /**
   * A throwaway checkout of `rev` at `dir`, detached, so something can run on exactly that commit
   * and nothing else: no ignored files, no leftovers. One left by a crash is replaced.
   */
  async addDetached(dir: string, rev: string) {
    await git(this.repo, ['worktree', 'prune'], { allowFail: true });
    if (existsSync(dir)) await git(this.repo, ['worktree', 'remove', '--force', dir], { allowFail: true });
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dirname(dir), { recursive: true });
    await git(this.repo, ['worktree', 'add', '-q', '--detach', dir, rev]);
  }

  /** Forget checkouts whose folder is gone. */
  async pruneWorktrees() {
    if (existsSync(this.repo)) await git(this.repo, ['worktree', 'prune'], { allowFail: true });
  }

    async removeDetached(dir: string) {
    if (existsSync(this.repo)) await git(this.repo, ['worktree', 'remove', '--force', dir], { allowFail: true });
    rmSync(dir, { recursive: true, force: true });
  }

  /**
   * What is in an agent's folder besides its commit: files git ignores there, other than `fine`
   * (patterns, as in .gitignore). A folder is listed once (`build/`). Call it right after
   * `commitAll`, when every file that isn't ignored is committed.
   */
  async ignoredExtras(agentId: string, fine: string[] = []): Promise<string[]> {
    const r = await this.wtGit(agentId, ['ls-files', '--others', '--directory', '--no-empty-directory', ...fine.map((p) => `--exclude=${p}`)]);
    return r.stdout.split('\n').filter(Boolean);
  }

  /** Files that differ between two commits (or trees). */
  async changedBetween(from: string, to: string): Promise<string[]> {
    return (await git(this.repo, ['diff', '--name-only', '-z', from, to])).stdout.split('\0').filter(Boolean);
  }

  /**
   * Which of these tasks changed `file` last (any file, without one) in the history of `ref`, or
   * null if none of them touched it. Deleting or renaming a file counts as changing it. Every
   * turn commits as "<task id>: <summary>", so the subject says.
   */
  async lastTaskToChange(ids: string[], file?: string | string[] | null, ref = 'main'): Promise<string | null> {
    const files = file == null ? [] : Array.isArray(file) ? file : [file];
    // File names are names, not patterns: "[id].js" is that file, not i.js or d.js.
    const out = await git(this.repo, ['--literal-pathspecs', 'log', '--no-merges', '-n', '200', '--format=%s', ref, ...(files.length ? ['--', ...files] : [])], { allowFail: true });
    for (const line of out.stdout.split('\n')) {
      const id = /^(T\d+):/.exec(line)?.[1];
      if (id && ids.includes(id)) return id;
    }
    return null;
  }

  /**
   * Files an agent changed in its worktree since it last took in main: committed on its branch,
   * changed, or new. Work merged into main since then by others is not counted.
   */
  async worktreeChanges(agentId: string): Promise<string[]> {
    const lists = await Promise.all([
      this.wtGit(agentId, ['diff', '--name-only', '-z', 'main...HEAD'], { allowFail: true }),
      this.wtGit(agentId, ['diff', '--name-only', '-z', 'HEAD'], { allowFail: true }),
      this.wtGit(agentId, ['ls-files', '--others', '--exclude-standard', '-z'], { allowFail: true }),
    ]);
    return [...new Set(lists.flatMap((r) => (r.code === 0 ? r.stdout.split('\0').filter(Boolean) : [])))].sort();
  }

  async head(ref = 'main'): Promise<string> {
    return (await git(this.repo, ['rev-parse', ref])).stdout.trim();
  }

  private async conflictedFiles(agentId: string | null): Promise<string[]> {
    const args = ['diff', '--name-only', '--diff-filter=U'];
    const out = agentId ? await this.wtGit(agentId, args, { allowFail: true }) : await git(this.repo, args, { allowFail: true });
    return out.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
  }

  /**
   * Bring the latest integrated work into an agent's worktree before its turn.
   * If that conflicts, the conflict markers are committed so the agent can resolve them
   * during its turn. The returned list is every file in the worktree that still has
   * markers, found by reading the files, not just the ones from this merge: a turn that
   * was interrupted before resolving them must not make them invisible to the next one.
   */
  async syncFromMain(agentId: string): Promise<{ conflicts: string[] }> {
    await this.ensureWorktree(agentId);
    await this.commitAll(agentId, 'Work in progress');
    const r = await this.wtGit(agentId, ['merge', '--no-edit', '-q', 'main'], { allowFail: true });
    if (r.code !== 0) {
      const conflicts = await this.conflictedFiles(agentId);
      if (!conflicts.length) throw new GitError('merge from main failed', r.stderr, r.code);
      await this.wtGit(agentId, ['add', '-A']);
      await this.wtGit(agentId, ['commit', '-q', '--no-edit', '-m', `Merge main (conflicts in ${conflicts.join(', ')})`]);
    }
    return { conflicts: await this.unresolvedConflicts(agentId) };
  }

  /** Files the agent changed relative to main that still contain a conflict hunk. */
  async unresolvedConflicts(agentId: string): Promise<string[]> {
    const wt = this.worktree(agentId);
    const changed = (await this.wtGit(agentId, ['diff', '--name-only', '-z', 'main'], { allowFail: true })).stdout.split('\0').filter(Boolean);
    const hits: string[] = [];
    for (const f of changed) {
      const p = join(wt, f);
      try {
        const st = lstatSync(p);
        if (!st.isFile() || st.size > MAX_SCAN) continue;
        if (hasConflictHunk(readFileSync(p, 'utf8'))) hits.push(f);
      } catch {
        // deleted in the worktree
      }
    }
    return hits.sort();
  }

  /** Files among `files` whose version on `ref` contains a conflict hunk. */
  private async markersOn(ref: string, files: string[]): Promise<string[]> {
    if (!files.length) return [];
    const wanted = new Set(files);
    const grep = await git(this.repo, ['grep', '-l', '-I', '-z', '-e', '^<<<<<<<', ref], { allowFail: true });
    const hits: string[] = [];
    for (const entry of grep.stdout.split('\0').filter(Boolean)) {
      const path = entry.startsWith(`${ref}:`) ? entry.slice(ref.length + 1) : entry;
      if (!wanted.has(path)) continue;
      const blob = await git(this.repo, ['cat-file', '-p', `${ref}:${path}`], { allowFail: true });
      if (blob.code === 0 && hasConflictHunk(blob.stdout)) hits.push(path);
    }
    return hits.sort();
  }

  /** Commit everything in the agent's worktree. Returns false if there was nothing to commit. */
  async commitAll(agentId: string, message: string, author?: string): Promise<boolean> {
    const wt = this.worktree(agentId);
    if (!existsSync(wt)) return false;
    await this.wtGit(agentId, ['add', '-A']);
    const staged = await this.wtGit(agentId, ['diff', '--cached', '--quiet'], { allowFail: true });
    if (staged.code === 0) return false;
    const args = ['commit', '-q', '-m', message];
    if (author) args.push('--author', author);
    await this.wtGit(agentId, args);
    return true;
  }

  /**
   * Files the desktop drops into folders it shows, and the links to a project's installed
   * dependencies and its tools' caches (`extra`): never part of the work, never "unsaved changes".
   */
  ensureExcludes(extra: string[] = []) {
    const p = join(this.repo, '.git', 'info', 'exclude');
    let text = '';
    try {
      text = readFileSync(p, 'utf8');
    } catch {
      mkdirSync(dirname(p), { recursive: true });
    }
    const missing = ['.DS_Store', '._*', 'Thumbs.db', 'desktop.ini', `/${TURN_FOLDER}/`, ...extra].filter((l, i, all) => all.indexOf(l) === i && !text.split('\n').includes(l));
    if (missing.length) writeFileSync(p, `${text}${text && !text.endsWith('\n') ? '\n' : ''}${missing.join('\n')}\n`);
  }

  /**
   * Uncommitted changes in main/ that a merge would trip over or mix with: any change to a
   * tracked file, and untracked files at paths the incoming merge brings in.
   */
  async mainChanges(incoming: string[] = []): Promise<string[]> {
    this.ensureExcludes();
    const out = await git(this.repo, ['status', '--porcelain', '-z', '--untracked-files=all']);
    const entries = out.stdout.split('\0');
    const want = new Set(incoming);
    const hits: string[] = [];
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      if (e.length < 4) continue;
      const xy = e.slice(0, 2);
      const path = e.slice(3);
      if (xy[0] === 'R' || xy[0] === 'C') i++; // the next entry is the old name
      if (xy === '??' ? want.has(path) : true) hits.push(path);
    }
    return hits.sort();
  }

  /**
   * Merge an agent's branch into main. On conflict, main is left untouched and the
   * conflicting paths are returned; the agent resolves them on its next turn. A branch
   * whose changed files still contain conflict markers is not merged at all: `main`
   * never gets markers.
   */
  async integrate(agentId: string): Promise<Integration> {
    const none = { merged: false, conflicts: [], markers: [], dirty: [], files: [] };
    const branch = this.branch(agentId);
    const ahead = await git(this.repo, ['rev-list', '--count', `main..${branch}`], { allowFail: true });
    if (ahead.code !== 0 || ahead.stdout.trim() === '0') return none;
    const files = (await git(this.repo, ['diff', '--name-only', '-z', `main...${branch}`])).stdout.split('\0').filter(Boolean);
    // The user's own unsaved edits in main/ are not a conflict the agent could fix.
    const dirty = await this.mainChanges(files);
    if (dirty.length) return { ...none, dirty, files };
    const markers = await this.markersOn(branch, files);
    if (markers.length) return { ...none, markers, files };
    const r = await git(this.repo, ['merge', '--no-ff', '--no-edit', '-q', '-m', `Merge ${branch}`, branch], { allowFail: true });
    if (r.code === 0) return { ...none, merged: true, files };
    const conflicts = await this.conflictedFiles(null);
    await git(this.repo, ['merge', '--abort'], { allowFail: true });
    if (!conflicts.length) throw new GitError(`could not merge ${branch} into main`, r.stderr, r.code);
    return { ...none, conflicts, files };
  }

  /**
   * Write files coming from a chat model. Every path is treated as hostile: `.git` in any
   * spelling, absolute paths, `..` and symbolic links are refused, and one bad path means
   * nothing in the batch is written.
   */
  writeFiles(agentId: string, files: { path: string; content: string }[]): string[] {
    return writeFilesInside(this.worktree(agentId), files);
  }

  /** Write (or delete, with content null) files straight into main and commit them. Used for `.team/`. */
  async commitToMain(files: { path: string; content: string | null }[], message: string): Promise<boolean> {
    // Agents' work is merged into main, so main's folders get the same checks as a worktree.
    writeFilesInside(this.repo, files);
    await git(this.repo, ['add', '-A', '--', ...new Set(files.map((f) => f.path.split(/[\\/]/)[0]))]);
    const staged = await git(this.repo, ['diff', '--cached', '--quiet'], { allowFail: true });
    if (staged.code === 0) return false;
    await git(this.repo, ['commit', '-q', '-m', message]);
    return true;
  }

  /** The result folder's files for the app (no .git, no .team/, no links), with size and last change, so a window can tell when one changed. */
  listResult(limit = 2000): { path: string; size: number; mtime: number }[] {
    const out: { path: string; size: number; mtime: number }[] = [];
    const walk = (d: string) => {
      for (const name of readdirSync(d).sort()) {
        if (out.length >= limit) return;
        if (name.toLowerCase() === '.git' || (d === this.repo && (name === '.team' || name === TURN_FOLDER))) continue;
        const p = join(d, name);
        const st = lstatSync(p);
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) walk(p);
        else if (st.isFile()) out.push({ path: relative(this.repo, p).split(sep).join('/'), size: st.size, mtime: Math.round(st.mtimeMs) });
      }
    };
    if (existsSync(this.repo)) walk(this.repo);
    return out;
  }

  /** One file of the result for a preview, with the same path checks as model output. */
  readResult(path: string, maxBytes = 512 * 1024): { path: string; size: number; text: string | null; reason?: string } {
    const { abs, rel } = resolveInside(this.repo, path, READ_CHECK);
    const st = lstatSync(abs); // throws ENOENT for a missing file
    if (!st.isFile()) throw new UnsafePathError(path, 'not a file');
    // Read what was checked: a link swapped in after the check is refused by the open itself.
    const read = readFileNoFollow(abs, maxBytes);
    if (!read) throw new UnsafePathError(path, 'not a file');
    if (read.size > maxBytes) return { path: rel, size: read.size, text: null, reason: 'too large to preview' };
    const text = read.text;
    if (text.includes('\u0000')) return { path: rel, size: st.size, text: null, reason: 'not a text file' };
    return { path: rel, size: st.size, text };
  }

  /** The files in a folder, as relative paths: no links, no .git, no build or dependency folders. */
  files(dir: string): string[] {
    const files: string[] = [];
    const walk = (d: string) => {
      for (const name of readdirSync(d).sort()) {
        if (IGNORED_DIRS.has(name) || name.toLowerCase() === '.git') continue;
        const p = join(d, name);
        // lstat: never follow a link, so a briefing can't include files from outside the folder
        const st = lstatSync(p);
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) walk(p);
        else if (st.isFile()) files.push(relative(dir, p).split(sep).join('/'));
      }
    };
    if (existsSync(dir)) walk(dir);
    return files;
  }

  /** A compact view of a directory for briefings: a file list, plus contents for small text files. */
  describe(dir: string, opts: { withContents: boolean; maxChars?: number; skip?: string[]; maxListed?: number }): string {
    const maxChars = opts.maxChars ?? 24_000;
    const files = this.files(dir);
    const visible = files.filter((f) => !(opts.skip ?? []).some((s) => f.startsWith(s)));
    if (!visible.length) return '';
    // A big project's file list would crowd out everything else in the briefing.
    const maxListed = opts.maxListed ?? 400;
    const lines = visible.slice(0, maxListed).map((f) => `- ${f}`);
    if (visible.length > maxListed) lines.push(`- (and ${visible.length - maxListed} more files: look for them in your folder)`);
    if (!opts.withContents) return lines.join('\n');
    let budget = maxChars;
    const blocks: string[] = [lines.join('\n')];
    for (const f of visible) {
      const p = join(dir, f);
      const size = lstatSync(p).size;
      if (size > 40_000) {
        blocks.push(`\n(${f} is too large to include: ${Math.round(size / 1000)} KB)`);
        continue;
      }
      const text = readFileSync(p, 'utf8');
      if (text.includes('\u0000')) continue;
      if (text.length > budget) {
        blocks.push(`\n(${f} and later files omitted: too long to include)`);
        break;
      }
      budget -= text.length;
      blocks.push(`\n<current path="${f}">\n${text}\n</current>`);
    }
    return blocks.join('\n');
  }
}

/**
 * Read a file without following a symbolic link at its last step (O_NOFOLLOW), checking
 * what was opened rather than what the path pointed to a moment earlier. Null if it is not
 * a regular file; the text is left out when the file is larger than `maxBytes`.
 * Exported for tests.
 */
/**
 * A path in one spelling, for comparing two paths to the same folder. Git writes worktree
 * pointers with forward slashes and long names (C:/Users/runneradmin/...), while the temp
 * folder can come as an 8.3 short name (C:\\Users\\RUNNER~1\\...). The native realpath
 * expands both, and Windows compares names without case.
 */
export function canonicalPath(p: string, platform: NodeJS.Platform = process.platform, native: (p: string) => string = realpathSync.native): string {
  let real: string;
  try {
    real = native(p);
  } catch {
    // The native call fails on some Windows volumes (RAM disks, some virtual and synced
    // drives) where walking the path still works; it just won't expand 8.3 short names there.
    real = realpathSync(p);
  }
  return platform === 'win32' ? real.replace(/\//g, '\\').toLowerCase() : real;
}

export function readFileNoFollow(abs: string, maxBytes: number): { size: number; text: string } | null {
  const fd = openNoFollow(abs);
  if (fd === null) return null;
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return null;
    if (st.size > maxBytes) return { size: st.size, text: '' };
    const buf = Buffer.alloc(st.size);
    let off = 0;
    while (off < st.size) {
      const n = readSync(fd, buf, off, st.size - off, off);
      if (n === 0) break;
      off += n;
    }
    return { size: st.size, text: buf.subarray(0, off).toString('utf8') };
  } finally {
    closeSync(fd);
  }
}
