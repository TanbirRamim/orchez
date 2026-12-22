import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { git } from './git.ts';
import { linkEnvs, shellQuote } from './project.ts';
import { scrubSecrets } from './providers/api/common.ts';
import { parseTestOutput, type SuiteCounts, type SuiteRunner } from './suite.ts';
import type { ProjectRef } from './types.ts';

/**
 * Do the team's new tests prove anything? Orchez runs the test files a change added or changed
 * against the starting code, in its sandbox. A test that fails there catches the problem the change
 * fixes; one that passes there too can't tell the fix from no fix. Recorded as `tests.proof`.
 * Only for pytest for now: it takes test files as arguments and names each failing test.
 */
export interface TestProof {
  /** The test files the change added or changed, relative to the project. */
  files: string[];
  /** The commit whose tests were tried. */
  commit: string;
  /** How they did on the starting code. Null counts: they couldn't run at all. */
  counts: SuiteCounts | null;
  /** Tests that fail on the starting code: these are the ones that prove the change. */
  failing: string[];
  /** Nothing ran (with why): no proof either way. */
  why?: string;
  /** The Python they failed on, when it wasn't the project's own but an older one Orchez prepared. */
  python?: string;
  ms: number;
  at: number;
}

/** Test files in a list of changed paths: pytest's own naming rules. */
export function testFiles(paths: string[]): string[] {
  return paths.filter((p) => /\.py$/.test(p) && /(^|\/)(test_[^/]*|[^/]*_test)\.py$/.test(p));
}

export function provesWithPytest(command: string | null | undefined): boolean {
  return !!command && /(^|[\s/])(py\.test|pytest)(\s|$)/.test(command);
}

/**
 * Run `commit`'s versions of the test files it changed since `project.base` on the code at
 * `project.base`, in a throwaway worktree of `repo`. Null when there is nothing to try.
 */
export async function proveTests(opts: {
  repo: string;
  project: ProjectRef;
  commit: string;
  runner: SuiteRunner;
  /** Where the throwaway worktree and its temp folder go. */
  scratch: string;
  denyRead: string[];
  denyPorts: number[];
  timeoutMs: number;
  signal?: AbortSignal;
  /** Serialises git work on the run's repository. */
  lock: <T>(fn: () => Promise<T>) => Promise<T>;
  /**
   * An older Python to try them on too, when they pass on the project's own: a change for old
   * versions is only shown there (Orchez's prepared launcher, and the folders it needs to read).
   */
  older?: { version: string; python: string; readPaths: string[] } | null;
}): Promise<TestProof | null> {
  const { repo, project, commit } = opts;
  if (!provesWithPytest(project.testCommand)) return null;
  const changed = await git(repo, ['diff', '--no-renames', '--name-only', '--diff-filter=AM', '-z', project.base, commit], { allowFail: true });
  const files = testFiles(changed.stdout.split('\0').filter(Boolean));
  if (!files.length) return null;
  const dir = join(opts.scratch, 'proof');
  const tmp = join(opts.scratch, 'proof-tmp');
  const started = Date.now();
  try {
    await opts.lock(async () => {
      await git(repo, ['worktree', 'prune'], { allowFail: true });
      if (existsSync(dir)) await git(repo, ['worktree', 'remove', '--force', dir], { allowFail: true });
      rmSync(dir, { recursive: true, force: true });
      await git(repo, ['worktree', 'add', '-q', '--detach', dir, project.base]);
      // The starting code, with the change's versions of its test files (and any conftest they need stays as it was).
      await git(dir, ['checkout', '-q', commit, '--', ...files]);
    });
    linkEnvs(dir, project.envs);
    // One file that can't even be collected there must not hide what the others show.
    // sh runs it (the suite sandbox is macOS only), so the quoting is POSIX's on every host.
    const args = `-p no:cacheprovider --continue-on-collection-errors ${files.map((f) => shellQuote(f, 'linux')).join(' ')}`;
    const attempt = async (command: string, readPaths: string[]): Promise<TestProof> => {
      const res = await opts.runner.run({
        command,
        cwd: dir,
        tmp,
        allowRead: [...new Set([...project.envs.flatMap((e) => e.readPaths), ...readPaths])],
        denyRead: opts.denyRead,
        denyWrite: [join(dir, '.git'), repo],
        denyPorts: opts.denyPorts,
        timeoutMs: opts.timeoutMs,
        signal: opts.signal,
      });
      const parsed = parseTestOutput(res.output);
      if (!parsed) return { files, commit, counts: null, failing: [], why: res.timedOut ? 'it took too long' : 'pytest printed no summary', ms: Date.now() - started, at: Date.now() };
      return { files, commit, counts: parsed.counts, failing: parsed.failing, ms: Date.now() - started, at: Date.now() };
    };
    const own = await attempt(`${project.testCommand} ${args}`, []);
    if (opts.signal?.aborted) return null;
    if (proofState(own) !== 'proven' && opts.older) {
      const old = await attempt(`${shellQuote(opts.older.python, 'linux')} -m pytest ${args}`, opts.older.readPaths);
      if (opts.signal?.aborted) return null;
      if (proofState(old) === 'proven') return { ...old, python: opts.older.version };
    }
    return own;
  } catch (err) {
    return { files, commit, counts: null, failing: [], why: `it could not start: ${scrubSecrets((err as Error).message).split('\n')[0].slice(0, 200)}`, ms: Date.now() - started, at: Date.now() };
  } finally {
    await opts.lock(() => git(repo, ['worktree', 'remove', '--force', dir], { allowFail: true })).catch(() => undefined);
    rmSync(dir, { recursive: true, force: true });
    rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * Did the new tests show anything? 'proven': some fail on the starting code. 'unproven': they all
 * pass there. Errors (a test file that can't even be collected there, because it needs code an
 * earlier task added or a changed conftest) say nothing either way.
 */
export function proofState(p: TestProof): 'proven' | 'unproven' | 'unknown' {
  if (!p.counts) return 'unknown';
  if (p.counts.failed > 0) return 'proven';
  return p.counts.errors === 0 && (p.counts.passed ?? 0) > 0 ? 'unproven' : 'unknown';
}

/** What a review or check is told about it. */
export function proofBriefing(p: TestProof): string {
  const lines = ['## Do the new tests prove the change?', `Orchez ran the test files this work added or changed (${p.files.join(', ')}) on the starting code, without the change:`];
  const state = proofState(p);
  if (state === 'proven') {
    const n = p.counts!.failed;
    lines.push(`- ${n} test${n === 1 ? '' : 's'} failed there${p.python ? ` on Python ${p.python} (they pass on the project's own Python, so they guard what the change does for older versions)` : ''}${p.failing.length ? `: ${p.failing.slice(0, 8).join(', ')}${p.failing.length > 8 ? '…' : ''}` : ''}. Those catch what the change fixes.`);
    if (p.counts!.errors) lines.push(`- ${p.counts!.errors} couldn't run there at all (an import or a fixture the change adds): that shows nothing either way.`);
    if ((p.counts!.passed ?? 0) > 0) lines.push(`- ${p.counts!.passed} passed there too. That's fine for tests that guard what already worked; a test meant to show the fix that passes without it proves nothing.`);
  } else if (state === 'unproven') {
    lines.push(`- All ${p.counts!.passed} passed there too, so none of them can tell the change from no change. Ask for a test that fails without the change (or say why none can).`);
  } else {
    lines.push(`- They didn't give a result there (${p.why ?? (p.counts?.errors ? `${p.counts.errors} couldn't run without the change's other code` : 'no tests ran')}), so this says nothing either way.`);
  }
  return lines.join('\n');
}
