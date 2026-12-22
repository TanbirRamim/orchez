import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runProcess } from './providers/util.ts';
import { SENSITIVE_HOME_PATHS, secretEnvNames, toolchainReadPaths } from './sandbox.ts';
import { tempRootCandidates } from './temp.ts';

/**
 * Test-suite evidence: what a run of the project's test command showed, on exactly which code.
 *
 * Two sources, never mixed up:
 * - Orchez runs the suite once on the commit the run started from (the baseline), in its own
 *   sandbox, so failures that were there before the run are known and never blamed on it.
 * - When a maker (or a check) runs the project's exact test command as its last change-free step,
 *   Orchez records that run against the tree of the commit the turn produced. A later review of
 *   the same tree reuses it instead of running the whole suite again. Any change to the code makes
 *   a new tree, so the evidence never carries over.
 */

export interface SuiteCounts {
  passed: number | null;
  failed: number;
  errors: number;
  skipped: number;
}

/** Which test runner printed the results ('mixed': more than one did). */
export type TestRunner = 'pytest' | 'vitest' | 'jest' | 'node-test' | 'cargo' | 'go' | 'mixed';

/**
 * The runners whose output Orchez reads in full: every failing test by its whole id (file and
 * name), and counts of what passed, failed and was skipped. Only their results are ever compared
 * test by test with the starting commit ("only old failures") or stand for the whole suite (a
 * skipped final check). Every other runner's output is read for display only: go prints no pass
 * count, node's TAP and cargo name a failure without its folder or test target, and one runner's
 * names can't stand for another's. Their green runs are shown as passing, nothing more.
 */
export const READ_IN_FULL: ReadonlySet<TestRunner> = new Set(['pytest', 'vitest', 'jest']);

/** A record from a runner Orchez reads in full (older records, without a runner, are not). */
export const readInFull = (r: Pick<SuiteRecord, 'runner'>) => !!r.runner && READ_IN_FULL.has(r.runner);

export interface ParsedSuite {
  runner: TestRunner;
  counts: SuiteCounts;
  /** Ids of the failing tests, as the runner names them. */
  failing: string[];
  /** True when every failing test is named (so sets can be compared). */
  complete: boolean;
}

/** One run of the test command, on one tree. Stored as a `suite.run` or `suite.baseline` event. */
export interface SuiteRecord {
  command: string;
  /** The git tree the command ran on (the content, whatever commit it sits in). */
  tree: string;
  commit: string;
  /** 'orchez' for the baseline, otherwise the agent whose turn ran it. */
  by: string;
  taskId: string | null;
  /** passed: exit 0 and no failures. failed: tests failed. error: it didn't run (or we can't tell). */
  outcome: 'passed' | 'failed' | 'error';
  counts: SuiteCounts | null;
  failing: string[];
  complete: boolean;
  /** Why it didn't run, for outcome "error" (or a baseline that was skipped). */
  why?: string;
  /** A baseline cut short by a stop or a shutdown: it runs again when the run goes on. */
  stopped?: boolean;
  /**
   * Files that decide what the test command runs (package.json, pytest's settings, a jest config…)
   * that the code changed since the starting commit: "the whole suite" may not be what it was, so
   * the run is never evidence that the work passes.
   */
  settingsChanged?: string[];
  /** The runner whose summary the output showed; none when it showed none. */
  runner?: TestRunner;
  ms?: number;
  at: number;
}

// ---------------------------------------------------------------------------
// Reading what a test runner printed

const n = (s: string | undefined) => (s ? Number(s) : 0);
// eslint-disable-next-line no-control-regex
const stripAnsi = (s: string) => s.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '');

/**
 * Counts and failing tests from the output of pytest, vitest, jest, node --test, cargo test or go
 * test. Null when it shows no summary. When more than one runner's summary shows (a `make test` that
 * runs pytest and vitest, `pnpm -r test` across packages), they are added up, but the failures
 * aren't complete: one runner's names can't stand for another's.
 */
export function parseTestOutput(raw: string): ParsedSuite | null {
  let lines = stripAnsi(raw).split('\n');
  // pnpm -r puts "<package folder> <script>: " in front of every line a package's script prints.
  if (lines.some((l) => /^Scope: (?:\d+ of \d+|all \d+) workspace projects/.test(l))) lines = lines.map((l) => l.replace(/^\S+ [\w:.-]+: /, ''));
  const found = [pytest(lines), vitest(lines), jest(lines), nodeTest(lines), cargo(lines), goTest(lines)].filter((x): x is ParsedSuite & { sections: number } => !!x);
  if (!found.length) return null;
  // A runner that stopped at the first failure (pytest -x, jest --bail, cargo's fail-fast across
  // test targets, pnpm -r, a make recipe) never ran the tests after it: an old failure there hides
  // anything new behind it.
  const stoppedEarly = lines.some(
    (l) =>
      /^!+ stopping after \d+ failures? !+$/.test(l.trim()) ||
      /^Test Suites:.*\b\d+ of \d+ total/.test(l) ||
      // cargo says this for each failing target; with --no-fail-fast it then lists them all.
      (/^error: test failed, to rerun pass /.test(l) && !lines.some((x) => /^error: \d+ targets? failed/.test(x))) ||
      /ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL/.test(l) ||
      /^make(?:\[\d+\])?: \*\*\* .*Error \d+/.test(l),
  );
  if (found.length === 1) {
    const { sections, ...one } = found[0];
    return { ...one, complete: one.complete && sections === 1 && !stoppedEarly };
  }
  const sum = (k: 'failed' | 'errors' | 'skipped') => found.reduce((a, f) => a + f.counts[k], 0);
  const passed = found.some((f) => f.counts.passed !== null) ? found.reduce((a, f) => a + (f.counts.passed ?? 0), 0) : null;
  return { runner: 'mixed', counts: { passed, failed: sum('failed'), errors: sum('errors'), skipped: sum('skipped') }, failing: [...new Set(found.flatMap((f) => f.failing))], complete: false };
}

type Parsed = (ParsedSuite & { sections: number }) | null;
const uniq = (xs: string[]) => [...new Set(xs)];
const ids = (lines: string[], re: RegExp) => uniq(lines.map((l) => re.exec(l)?.[1]?.trim()).filter((x): x is string => !!x));
const sumOf = (rows: string[], w: string) => rows.reduce((a, l) => a + n(new RegExp(`(\\d+) ${w}\\b`).exec(l)?.[1]), 0);

/**
 * A pytest node id at the start of `rest` ("tests/x.py::test_y[a - b] - AssertionError"): the path
 * and name, and a parametrized case's whole [...] (which may hold " - " and brackets of its own).
 * Null when it can't be told where the id ends.
 */
function pytestId(rest: string): string | null {
  const head = /^[^\s[]+/.exec(rest);
  if (!head) return null;
  let i = head[0].length;
  if (rest[i] === '[') {
    let depth = 0;
    for (; i < rest.length; i++) {
      if (rest[i] === '[') depth++;
      else if (rest[i] === ']' && --depth === 0) break;
    }
    if (depth) return null;
    i++;
  }
  const after = rest.slice(i);
  return !after.trim() || after.startsWith(' - ') ? rest.slice(0, i) : null;
}

// pytest: "7 failed, 926 passed, 25 skipped, 1 warning in 4.28s", with or without the === rule.
function pytest(lines: string[]): Parsed {
  const rows = lines.filter((l) => /^=*\s*(?:\d+ (?:failed|passed|skipped|errors?|xfailed|xpassed|deselected|warnings?|rerun)(?:, )?)+ in [\d.]+s/.test(l.trim()) || /^=*\s*no tests ran in [\d.]+s/.test(l.trim()));
  if (!rows.length) return null;
  const counts = { passed: sumOf(rows, 'passed'), failed: sumOf(rows, 'failed'), errors: sumOf(rows, 'errors?'), skipped: sumOf(rows, 'skipped') };
  // "FAILED tests/x.py::test_y - AssertionError" (the message after " - " isn't part of the id).
  // Only an id with "::" is a test: "ERROR tests/x.py" is a module that didn't load, and a bare
  // "ERROR  - …" a conftest that didn't; neither names the tests it held.
  const failing: string[] = [];
  let unnamed = 0;
  for (const l of lines) {
    const m = /^(?:FAILED|ERROR) (.*)$/.exec(l);
    if (!m) continue;
    const id = pytestId(m[1]);
    if (id?.includes('::')) failing.push(id);
    else unnamed++;
  }
  const named = uniq(failing);
  return { runner: 'pytest', counts, failing: named, complete: !unnamed && named.length >= counts.failed + counts.errors, sections: rows.length };
}

// vitest: "Tests  2 failed | 10 passed (12)". Each failing test is listed twice, as "× name" under
// its file and as "FAIL  file > name" in the summary; only the summary has the file, so only it counts.
function vitest(lines: string[]): Parsed {
  const rows = lines.filter((l) => /^\s*Tests\s+(?:\d+ \w+(?: \| )?)+\s*\(\d+\)/.test(l));
  if (!rows.length) return null;
  const errRows = lines.filter((l) => /^\s*Errors\s+\d+ errors?/.test(l));
  const counts = { passed: sumOf(rows, 'passed'), failed: sumOf(rows, 'failed'), errors: errRows.reduce((a, l) => a + n(/\d+/.exec(l)?.[0]), 0), skipped: sumOf(rows, 'skipped') };
  const failing = ids(lines, /^\s*FAIL\s+(.+? > .+?)(?:\s+\d+ms)?$/);
  // "FAIL  file [ file ]": a test file that didn't load; its tests are in no count.
  const brokenFile = lines.some((l) => /^\s*FAIL\s+\S.*\[ .+ \]\s*$/.test(l));
  // --bail: "Tests  1 failed (5)", fewer tests counted than the run had; the rest never ran.
  const bailed = rows.some((l) => {
    const [counted, all] = l.split('(');
    return n(/^(\d+)/.exec(all ?? '')?.[1]) > [...counted.matchAll(/(\d+) \w+/g)].reduce((a, m) => a + Number(m[1]), 0);
  });
  return { runner: 'vitest', counts, failing, complete: !brokenFile && !bailed && !counts.errors && failing.length === counts.failed, sections: rows.length };
}

// jest: "Tests:       1 failed, 1 skipped, 10 passed, 12 total". "● name" heads each failure, under
// the "FAIL file" it is in (" FAIL " in colour: one space, never the deeper indent of what a test
// logged); "● Console" heads what a file logged, and isn't a test.
function jest(lines: string[]): Parsed {
  const rows = lines.filter((l) => /^Tests:\s+.*\d+ total/.test(l));
  if (!rows.length) return null;
  const counts = { passed: sumOf(rows, 'passed'), failed: sumOf(rows, 'failed'), errors: 0, skipped: sumOf(rows, 'skipped') };
  const found = new Set<string>();
  let file = '';
  let brokenFile = false;
  let fileless = false;
  for (const l of lines) {
    const head = /^ ?(?:FAIL|PASS)\s+(\S+)/.exec(l);
    if (head) file = head[1].replace(/^\.\//, '');
    const m = /^\s*● (.+)$/.exec(l);
    if (!m) continue;
    const name = m[1].trim();
    if (name === 'Console') continue;
    // A test file that didn't even load has no test names: its failures can't be told apart.
    if (name === 'Test suite failed to run') brokenFile = true;
    else {
      // Without its file, a name can stand for a test of the same name in another file.
      fileless ||= !file;
      found.add(file ? `${file} › ${name}` : name);
    }
  }
  const failing = [...found];
  return { runner: 'jest', counts, failing, complete: !brokenFile && !fileless && failing.length === counts.failed, sections: rows.length };
}

// node --test: "# pass 10" / "# fail 2" (TAP) or "ℹ pass 10" (spec reporter). In TAP each failing
// test is a "not ok" line, nested under the "# Subtest:" lines of its suites, with its file in the
// "location:" of the block below it. A suite's own "not ok" (its subtests failed) isn't a test.
function nodeTest(lines: string[]): Parsed {
  const pass = lines.filter((l) => /^[#ℹ] pass \d+/.test(l));
  const fail = lines.filter((l) => /^[#ℹ] fail \d+/.test(l));
  if (!pass.length || !fail.length) return null;
  const total = (rows: string[]) => rows.reduce((a, l) => a + n(/\d+/.exec(l)?.[0]), 0);
  const counts = { passed: total(pass), failed: total(fail), errors: 0, skipped: total(lines.filter((l) => /^[#ℹ] skipped \d+/.test(l))) };
  const failing: string[] = [];
  let unplaced = 0;
  const suites: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const sub = /^( *)# Subtest: (.+)$/.exec(lines[i]);
    if (sub) {
      suites.length = Math.floor(sub[1].length / 4);
      suites.push(sub[2].trim());
      continue;
    }
    const m = /^( *)not ok \d+ - (.+?)(?: # .*)?$/.exec(lines[i]);
    if (!m) continue;
    const depth = Math.floor(m[1].length / 4);
    let type = '';
    let file = '';
    for (let j = i + 1; j < lines.length && lines[j].startsWith(`${m[1]}  `) && lines[j].trim() !== '...'; j++) {
      type ||= /^\s*type: '(\w+)'/.exec(lines[j])?.[1] ?? '';
      file ||= /^\s*location: '(.+?):\d+:\d+'/.exec(lines[j])?.[1].split(/[\\/]/).at(-1) ?? '';
    }
    if (type === 'suite') continue;
    const name = [...suites.slice(0, depth), m[2].trim()].join(' › ');
    if (file) failing.push(`${file} › ${name}`);
    else {
      failing.push(name);
      unplaced++;
    }
  }
  const named = uniq(failing);
  return { runner: 'node-test', counts, failing: named, complete: !unplaced && named.length >= counts.failed, sections: Math.max(pass.length, fail.length) };
}

// cargo: one "test result:" line per test binary
function cargo(lines: string[]): Parsed {
  const rows = lines.filter((l) => /^test result: (?:ok|FAILED)\. \d+ passed; \d+ failed/.test(l));
  if (!rows.length) return null;
  const counts = { passed: sumOf(rows, 'passed'), failed: sumOf(rows, 'failed'), errors: 0, skipped: sumOf(rows, 'ignored') };
  // Doc tests have spaces in their names: "src/lib.rs - f (line 1)".
  const failing = ids(lines, /^test (.+?) \.\.\. FAILED$/);
  return { runner: 'cargo', counts, failing, complete: failing.length >= counts.failed, sections: 1 };
}

// go: "--- FAIL: TestX (0.00s)" under its package, whose "FAIL\t<package>" line follows them; without
// -v passes aren't listed. The same test name in two packages is two failures.
function goTest(lines: string[]): Parsed {
  if (!(lines.some((l) => /^(?:ok|FAIL|---)\s/.test(l) && /\t|--- (?:FAIL|PASS)/.test(l)) || lines.some((l) => /^ok\s+\S+\s+[\d.]+s/.test(l)))) return null;
  const failing: string[] = [];
  let pending: string[] = [];
  let failed = 0;
  for (const l of lines) {
    const f = /^\s*--- FAIL: (\S+)/.exec(l);
    if (f) {
      pending.push(f[1]);
      failed++;
      continue;
    }
    const pkg = /^(FAIL|ok)\s+(\S+)/.exec(l);
    if (pkg && l.includes('\t')) {
      // A package that failed with no test named (log.Fatal, os.Exit, TestMain): the package fails.
      if (pkg[1] === 'FAIL' && !pending.length) {
        failing.push(pkg[2]);
        failed++;
      }
      failing.push(...pending.map((name) => `${pkg[2]} › ${name}`));
      pending = [];
    }
  }
  // A failure whose package line never came (cut-off output) can't be placed.
  failing.push(...pending);
  // A package that didn't build, or panicked, fails without naming a test; so does a bare FAIL
  // with no package line at all.
  const broken = lines.some((l) => /\[(?:build|setup) failed\]|^panic: /.test(l)) || (lines.some((l) => l.trim() === 'FAIL') && !lines.some((l) => /^FAIL\t/.test(l)));
  return { runner: 'go', counts: { passed: null, failed, errors: 0, skipped: 0 }, failing: uniq(failing), complete: !broken && !pending.length, sections: 1 };
}

/** What one run of the command showed. `ok` is the exit status: 0, or not. */
export function suiteOutcome(output: string, ok: boolean, extra: { timedOut?: boolean } = {}): Pick<SuiteRecord, 'outcome' | 'counts' | 'failing' | 'complete' | 'why' | 'runner'> {
  if (extra.timedOut) return { outcome: 'error', counts: null, failing: [], complete: false, why: 'it did not finish in time' };
  const parsed = parseTestOutput(output);
  return parsed ? { ...outcomeOf(output, ok, parsed), runner: parsed.runner } : outcomeOf(output, ok, null);
}

function outcomeOf(output: string, ok: boolean, parsed: ParsedSuite | null): Pick<SuiteRecord, 'outcome' | 'counts' | 'failing' | 'complete' | 'why'> {
  if (!parsed) {
    return ok
      ? { outcome: 'passed', counts: null, failing: [], complete: true }
      : { outcome: 'error', counts: null, failing: [], complete: false, why: `it stopped with an error and printed no test results: ${lastLine(output)}` };
  }
  const bad = parsed.counts.failed + parsed.counts.errors;
  // pytest stops the whole session when a test module doesn't import: no test ran at all.
  const interrupted = lines(output).some((l) => /Interrupted: \d+ errors? during collection/.test(l));
  if (interrupted || (!ok && !parsed.counts.passed && !parsed.counts.failed && parsed.counts.errors && !parsed.failing.length)) {
    // Errors before any test ran (pytest's collection errors): the suite didn't run.
    const line = lines(output).find((l) => /^ERROR\b/.test(l))?.replace(/^ERROR\s+(?:-\s+)?/, '') ?? lastLine(output);
    return { outcome: 'error', counts: parsed.counts, failing: [], complete: false, why: `it stopped before any test ran: ${line.length > 200 ? `${line.slice(0, 199)}…` : line}` };
  }
  if (ok && bad === 0) {
    if (parsed.counts.passed === 0 && parsed.counts.skipped === 0) return { outcome: 'error', counts: parsed.counts, failing: [], complete: true, why: 'it found no tests' };
    return { outcome: 'passed', counts: parsed.counts, failing: [], complete: true };
  }
  if (!ok && bad === 0) {
    // Exit status says failure but no test failed: coverage limits, a crash after the summary, no tests collected...
    return { outcome: parsed.counts.passed ? 'failed' : 'error', counts: parsed.counts, failing: [], complete: false, why: `it exited with an error although no test failed: ${lastLine(output)}` };
  }
  return { outcome: 'failed', counts: parsed.counts, failing: parsed.failing, complete: parsed.complete };
}

const lines = (text: string) => stripAnsi(text).split('\n');

function lastLine(text: string): string {
  const l = stripAnsi(text).trim().split('\n').filter((x) => x.trim()).at(-1) ?? '(no output)';
  return l.length > 200 ? `${l.slice(0, 199)}…` : l;
}

// ---------------------------------------------------------------------------
// Which run counts, and against what

export interface SuiteVerdict {
  /**
   * passed: no failures. known-failures: only tests that already failed before the run.
   * new-failures: tests fail that passed before. unknown: it didn't run, or there's nothing to compare with.
   */
  state: 'passed' | 'known-failures' | 'new-failures' | 'unknown';
  newFailures: string[];
  known: string[];
}

/** Fewer tests ran in `run` than in `before`, or more were skipped (when both counted passes). */
function fewerRan(run: SuiteRecord, before: SuiteRecord): boolean {
  const a = run.counts;
  const b = before.counts;
  if (a?.passed == null || b?.passed == null) return false;
  return a.passed + a.failed + a.errors < b.passed + b.failed + b.errors || a.skipped > b.skipped;
}

/** Compare a run with the baseline. A failing test counts as known only if the baseline named it failing. */
export function judgeSuite(run: SuiteRecord, baseline: SuiteRecord | null): SuiteVerdict {
  if (run.outcome === 'passed') {
    // Green, but fewer tests ran than on the starting commit, or more were skipped: a test module
    // now skipped or deselected, tests deleted. What didn't run can't have passed.
    if (baseline && baseline.command === run.command && baseline.outcome !== 'error' && fewerRan(run, baseline)) return { state: 'unknown', newFailures: [], known: [] };
    return { state: 'passed', newFailures: [], known: [] };
  }
  if (run.outcome === 'error' || !run.complete) return { state: 'unknown', newFailures: [], known: [] };
  if (!baseline || baseline.command !== run.command || baseline.outcome === 'error' || !baseline.complete) return { state: 'unknown', newFailures: [], known: [] };
  const before = new Set(baseline.failing);
  const newFailures = run.failing.filter((f) => !before.has(f));
  const known = run.failing.filter((f) => before.has(f));
  // A failure the starting commit didn't have is new, whatever the runner. "Only old failures"
  // needs both runs read in full by the same runner: a name that can stand for two tests (a file's
  // basename, a cargo test without its target), or a test that ended its package unnamed, would
  // hide a new failure behind an old one.
  if (!newFailures.length && !(readInFull(run) && run.runner === baseline.runner)) return { state: 'unknown', newFailures: [], known: [] };
  // More failures counted than were named as old ones: one of the others could be new, whatever
  // the parsed list says (a runner printing a test twice, or a name lost in cut-off output).
  if (!newFailures.length && run.counts && run.counts.failed + run.counts.errors > known.length) return { state: 'unknown', newFailures: [], known: [] };
  // Fewer tests ran than on the starting commit: the runner stopped early, or tests went missing.
  // Either way the ones that didn't run could hide a new failure.
  if (!newFailures.length && fewerRan(run, baseline)) return { state: 'unknown', newFailures: [], known: [] };
  return { state: newFailures.length ? 'new-failures' : 'known-failures', newFailures, known };
}

/**
 * Runs of the same command on the same tree that disagree: the suite is flaky there. Returns the
 * tests that failed in one run and passed in another ("the whole suite" when the runs can't be
 * compared test by test).
 */
export function flakyTests(records: SuiteRecord[]): string[] {
  const groups = new Map<string, SuiteRecord[]>();
  for (const r of records) {
    if (r.outcome === 'error') continue;
    const k = `${r.tree}\0${r.command}`;
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  const out = new Set<string>();
  for (const runs of groups.values()) {
    if (runs.length < 2) continue;
    const sets = runs.map((r) => new Set(r.failing));
    const comparable = runs.every((r) => r.complete);
    const disagree = runs.some((r) => r.outcome !== runs[0].outcome) || (comparable && sets.some((s) => s.size !== sets[0].size || [...s].some((f) => !sets[0].has(f))));
    if (!disagree) continue;
    if (!comparable) {
      out.add(`${runs[0].command} (the whole suite)`);
      continue;
    }
    const all = new Set(sets.flatMap((s) => [...s]));
    for (const f of all) if (!sets.every((s) => s.has(f))) out.add(f);
  }
  return [...out].sort();
}

/**
 * The evidence a check on `tree` may reuse: the latest run of exactly `command` on exactly that
 * tree, if it passed (apart from tests that already failed before the run) and no other run of it
 * there disagreed. Null otherwise: then the check runs the tests itself.
 */
export function reusableEvidence(records: SuiteRecord[], tree: string, command: string, baseline: SuiteRecord | null): { record: SuiteRecord; verdict: SuiteVerdict } | null {
  const same = records.filter((r) => r.tree === tree && r.command === command);
  if (!same.length) return null;
  if (flakyTests(same).length) return null;
  const record = same[same.length - 1];
  // Exit 0 with nothing Orchez can read isn't evidence that tests ran.
  if (!record.counts) return null;
  if (record.settingsChanged?.length) return null;
  const verdict = judgeSuite(record, baseline);
  return verdict.state === 'passed' || verdict.state === 'known-failures' ? { record, verdict } : null;
}

/**
 * Files among `paths` that decide what a test command runs: the package manifest and workspace
 * files, test runners' configs, pytest's settings files, Cargo.toml, a Makefile.
 */
export function testSettingsFiles(paths: string[]): string[] {
  const settings = /^(?:package\.json|pnpm-workspace\.yaml|lerna\.json|nx\.json|turbo\.json|deno\.jsonc?|bunfig\.toml|(?:jest|vitest|vite|vitest\.workspace|ava|playwright|karma)\.config\.[\w.]+|vitest\.workspace\.\w+|\.mocharc(?:\.\w+)?|\.?pytest\.(?:ini|toml)|conftest\.py|karma\.conf\.\w+|go\.work|pyproject\.toml|setup\.cfg|tox\.ini|noxfile\.py|Cargo\.toml|config\.toml|Makefile|GNUmakefile|makefile|justfile|go\.mod)$/;
  return paths.filter((p) => {
    const name = p.split('/').at(-1) ?? '';
    return settings.test(name) && (name !== 'config.toml' || /(?:^|\/)\.cargo\/config\.toml$/.test(p));
  });
}

/** "933 passed, 7 failed" */
export function countsText(c: SuiteCounts | null): string {
  if (!c) return 'no counts printed';
  const parts = [c.passed !== null ? `${c.passed} passed` : '', c.failed ? `${c.failed} failed` : '', c.errors ? `${c.errors} error${c.errors === 1 ? '' : 's'}` : '', c.skipped ? `${c.skipped} skipped` : ''].filter(Boolean);
  return parts.join(', ') || 'no tests';
}

// ---------------------------------------------------------------------------
// Recognising the command in what an agent ran

/** One tool call of an agent's turn, in order. Providers that can tell fill these in. */
export interface ToolStep {
  tool: string;
  /** For a shell command: the command line. */
  command?: string;
  /** For a shell command: true when it exited with an error. */
  failed?: boolean;
  /** For a shell command: what it printed (the end of it, when long). */
  output?: string;
  /** For a shell command: it was cut off (timeout). */
  interrupted?: boolean;
  /** For a shell command: started in the background, so it hadn't finished when the call returned. */
  background?: boolean;
}

const squash = (s: string) => s.trim().replace(/\s+/g, ' ');

/**
 * Is `ran` exactly the project's test command, run from the project's top folder? A leading
 * `cd <that folder> &&` and a trailing `2>&1` are allowed; anything else (other flags, a pipe,
 * a subset of the tests) is a different command.
 */
export function sameCommand(ran: string, command: string, cwd: string): boolean {
  let c = squash(ran);
  const want = squash(command);
  const dirs = new Set(['.', './', cwd, `${cwd}/`]);
  try {
    dirs.add(realpathSync(cwd));
  } catch {
    // not there
  }
  for (;;) {
    const m = /^cd\s+("([^"]+)"|'([^']+)'|(\S+))\s*&&\s*/.exec(c);
    if (!m) break;
    const dir = m[2] ?? m[3] ?? m[4];
    if (!dirs.has(dir) && !dirs.has(resolve(cwd, dir))) return false;
    c = c.slice(m[0].length);
  }
  c = c.replace(/\s+2>&1$/, '');
  return c === want;
}

const READ_ONLY = new Set(['cat', 'head', 'tail', 'ls', 'grep', 'egrep', 'fgrep', 'rg', 'wc', 'pwd', 'echo', 'printf', 'sort', 'uniq', 'cut', 'tr', 'nl', 'file', 'stat', 'which', 'diff', 'cmp', 'true', 'test', '[', 'date', 'du', 'tree', 'basename', 'dirname', 'realpath', 'cd']);
const GIT_READ_ONLY = new Set(['diff', 'status', 'log', 'show', 'rev-parse', 'blame', 'ls-files', 'grep']);

/**
 * A shell command that only looks: it can't have changed a file. Deliberately strict; anything
 * it doesn't know (a script, an interpreter, a redirect into a file) counts as a change.
 */
export function readOnlyCommand(cmd: string): boolean {
  // Redirects other than into /dev/null or stderr-to-stdout could write a file.
  const noRedirects = cmd.replace(/\d?>&\d/g, '').replace(/&?\d?>\s*\/dev\/null/g, '');
  // Command or process substitution runs a command of its own.
  if (/[>`]|\$\(|<\(/.test(noRedirects)) return false;
  // A single & ends a command (running it in the background) just as ; does.
  for (const part of noRedirects.split(/&&|\|\||[|;&\n]/)) {
    const words = part.trim().split(/\s+/).filter(Boolean);
    if (!words.length) continue;
    const [w, ...rest] = words;
    if (w === 'git') {
      if (!GIT_READ_ONLY.has(rest.find((x) => !x.startsWith('-')) ?? '')) return false;
      if (rest.some((x) => /^--output/.test(x))) return false;
      // git grep -O / --open-files-in-pager runs the program it names.
      if (rest.some((x) => /^-[a-zA-Z]*O|^--open-files-in-pager/.test(x))) return false;
      continue;
    }
    if (w === 'sed') {
      if (!rest.includes('-n') || rest.some((x) => /^-[a-zA-Z]*i/.test(x) || x.startsWith('--in-place'))) return false;
      // A script's w/W command (or s///w flag) writes a file; GNU sed's e runs a command.
      if (/(?:^|['"\s;{}0-9$/])[wWe]\s+\S/.test(rest.join(' '))) return false;
      continue;
    }
    // Looking commands with an option or argument that writes a file or runs a program.
    if ((w === 'sort' && rest.some((x) => /^-[a-zA-Z]*o|^--output|^--compress-program/.test(x))) || (w === 'tree' && rest.some((x) => /^-[a-zA-Z]*o/.test(x)))) return false;
    if (w === 'uniq' && rest.filter((x) => !x.startsWith('-')).length > 1) return false;
    if (w === 'rg' && rest.some((x) => /^--pre(?:=|$)|^--hostname-bin/.test(x))) return false;
    if (w === 'file' && rest.some((x) => x === '-C' || x === '--compile')) return false;
    if (w === 'find') {
      if (rest.some((x) => /^-(delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)$/.test(x))) return false;
      continue;
    }
    if (!READ_ONLY.has(w)) return false;
  }
  return true;
}

/**
 * The test-command run that tells about the code a turn left behind: the last step that ran
 * exactly `command`, if nothing after it could have changed a file. Null when there is none.
 */
export function finalSuiteStep(steps: ToolStep[], command: string, cwd: string): ToolStep | null {
  for (let i = steps.length - 1; i >= 0; i--) {
    const s = steps[i];
    if (s.tool === 'Bash' && s.command && sameCommand(s.command, command, cwd)) {
      if (s.background || s.interrupted) return null;
      // The shell keeps its folder between calls; a leading `cd <top folder> &&` resets it.
      const fromTop = /^\s*cd\s/.test(s.command);
      return shellStateBefore(steps.slice(0, i), cwd, fromTop) ? s : null;
    }
    if (CHANGES_FILES(s)) return null;
  }
  return null;
}

/**
 * Do the shell calls before a run leave the agent's shell as it started? Claude Code's shell keeps
 * its folder (and, possibly, its variables) between calls, so `cd packages/api` in one call makes
 * the next call's test command run other tests. A `cd` back to the top folder undoes it; an
 * export, alias or `source` can't be undone that simply, so it never counts as undone.
 */
function shellStateBefore(steps: ToolStep[], cwd: string, resetsFolder: boolean): boolean {
  let away = false;
  const top = new Set(['.', './', '~-', cwd, `${cwd}/`, real(cwd)]);
  for (const st of steps) {
    if (st.tool !== 'Bash' || !st.command) continue;
    // A subshell's folder and variables end with it.
    let c = st.command;
    for (let prev = ''; prev !== c; ) {
      prev = c;
      c = c.replace(/\([^()]*\)/g, ' ');
    }
    for (const part of c.split(/&&|\|\||[;\n]/)) {
      if (part.includes('|')) continue; // each side of a pipe is a subshell
      const [w, arg] = part.trim().split(/\s+/);
      if (w === 'cd' || w === 'pushd' || w === 'popd') {
        const dir = (arg ?? '').replace(/^["']|["']$/g, '');
        away = !(w === 'cd' && dir && (top.has(dir) || top.has(resolve(cwd, dir))));
      } else if (['export', 'alias', 'source', '.', 'set', 'unset', 'shopt', 'umask', 'declare', 'typeset', 'eval'].includes(w ?? '') || /^[A-Za-z_]\w*=\S*$/.test(part.trim())) {
        return false;
      }
    }
  }
  return resetsFolder || !away;
}

const LOOKS = new Set(['Read', 'Glob', 'Grep', 'TodoWrite', 'LS', 'WebFetch', 'WebSearch']);
const CHANGES_FILES = (s: ToolStep) => (s.tool === 'Bash' ? !s.command || !readOnlyCommand(s.command) : !LOOKS.has(s.tool));

// ---------------------------------------------------------------------------
// Running the suite in Orchez's own sandbox (the baseline)

export interface SuiteRunRequest {
  command: string;
  /** The folder it runs in; the only place it may write, with `tmp`. */
  cwd: string;
  /** A private temp folder for the command. */
  tmp: string;
  /** Folders outside `cwd` it may read (a project's installed dependencies). */
  allowRead: string[];
  /** Folders it may never read (the Orchez home). `cwd` may be inside one. */
  denyRead: string[];
  /** Folders it may never write even inside `cwd` (its `.git` pointer). */
  denyWrite: string[];
  /**
   * Ports on this computer the tests must never connect to: Orchez's own server, its page
   * servers and the DevTools port of a Chrome it drives. Every other localhost port stays open.
   */
  denyPorts?: number[];
  timeoutMs: number;
  signal?: AbortSignal;
  /** Reports the sandboxed process's pid, so it can be recorded and stopped after a crash. */
  onSpawn?: (pid: number) => void;
}

export interface SuiteRunResult {
  ok: boolean;
  output: string;
  timedOut: boolean;
  ms: number;
}

/** Runs a test command in a sandbox. Null where Orchez has no sandbox of its own. */
export interface SuiteRunner {
  run(req: SuiteRunRequest): Promise<SuiteRunResult>;
}

const real = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};
const q = (p: string) => JSON.stringify(p);

/**
 * A Seatbelt profile (macOS) with the same rules as a sandboxed check turn: reads everywhere
 * except the home folder, the Orchez home, other temp folders and credentials; writes only in the
 * folder and its temp folder; no network beyond this computer, and not Orchez's own ports on it;
 * no keychain or clipboard; no opening apps or sending Apple Events; no signals to processes
 * outside it. In Seatbelt the last matching rule wins, so the order below is the policy.
 */
export function seatbeltProfile(req: Pick<SuiteRunRequest, 'cwd' | 'tmp' | 'allowRead' | 'denyRead' | 'denyWrite' | 'denyPorts'>, opts: { home?: string; pathVar?: string } = {}): string {
  const home = real(opts.home ?? homedir());
  const cwd = real(req.cwd);
  const tmp = real(req.tmp);
  const sensitive = [...SENSITIVE_HOME_PATHS.map((p) => join(home, p)), '/Library/Keychains'];
  const sharedTemp = real(tmpdir());
  const closedReads = [home, ...req.denyRead.map(real), ...(sharedTemp === '/private/tmp' || sharedTemp === '/tmp' ? [] : [sharedTemp]), ...tempRootCandidates().map(real)];
  const openReads = [cwd, tmp, ...toolchainReadPaths(opts.pathVar ?? process.env.PATH ?? '', home), ...req.allowRead.map(real)];
  const sub = (paths: string[]) => [...new Set(paths)].map((p) => `(subpath ${q(p)})`).join(' ');
  const ports = [...new Set(req.denyPorts ?? [])].filter((p) => Number.isInteger(p) && p > 0 && p < 65536);
  return [
    '(version 1)',
    '(allow default)',
    '(deny network*)',
    // Except this computer: tests start servers and talk to them. Only by the remote address: a
    // `(local ip "localhost:*")` filter also matches an ordinary outgoing connection, which would
    // open every address on the internet again. Listening needs the local one, for bind and accept.
    '(allow network* (remote ip "localhost:*"))',
    '(allow network-bind network-inbound (local ip "localhost:*"))',
    // But not Orchez's own servers there: its API takes no token, so a test that reached it could
    // message agents or start runs; Chrome's DevTools port would drive a browser outside the sandbox.
    // "localhost" covers 127.0.0.1 and ::1; "*" also covers 0.0.0.0 and ::ffff:127.0.0.1, in case
    // a later rule ever opens more. Tests can still listen on and reach any other local port.
    ...(ports.length ? [`(deny network-outbound ${ports.map((p) => `(remote ip "localhost:${p}") (remote ip "*:${p}")`).join(' ')})`] : []),
    // Nor take one of those ports on another address (Orchez listens on 127.0.0.1; [::1]:port is
    // free) and answer whoever reaches Orchez by "localhost" in its place.
    ...(ports.length ? [`(deny network-bind ${ports.map((p) => `(local ip "localhost:${p}") (local ip "*:${p}")`).join(' ')})`] : []),
    // Nothing through other programs: asking macOS to open an app or a .command file, or to send
    // one an Apple Event, would run code outside the sandbox. No signals outside it either.
    '(deny mach-lookup (global-name "com.apple.coreservices.launchservicesd") (global-name "com.apple.coreservices.appleevents") (global-name-prefix "com.apple.lsd."))',
    '(deny signal)',
    '(allow signal (target same-sandbox))',
    // The keychain is reached through a system service, not a file.
    '(deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd.xpc") (global-name "com.apple.security.agent") (global-name "com.apple.secd"))',
    // Nor the clipboard: it can hold a password the person just copied.
    '(deny mach-lookup (global-name-prefix "com.apple.pasteboard"))',
    `(deny file-read* ${sub(closedReads)})`,
    `(allow file-read* ${sub(openReads)})`,
    // Looking up a path's details (not its contents or a folder's list) stays possible everywhere:
    // test runners stat the folders above the project, looking for their config files.
    '(allow file-read-metadata)',
    `(deny file-read* ${sub(sensitive)})`,
    '(deny file-write*)',
    `(allow file-write* ${sub([cwd, tmp])} (literal "/dev/null") (literal "/dev/tty") (literal "/dev/dtracehelper") (subpath "/dev/fd"))`,
    ...(req.denyWrite.length ? [`(deny file-write* ${req.denyWrite.map((p) => `(subpath ${q(real(p))}) (literal ${q(p)})`).join(' ')})`] : []),
    '',
  ].join('\n');
}

const SANDBOX_EXEC = '/usr/bin/sandbox-exec';

/** Orchez's own sandbox for test runs: Seatbelt on macOS. Elsewhere there is none yet (null). */
export function defaultSuiteRunner(platform: NodeJS.Platform = process.platform): SuiteRunner | null {
  if (platform !== 'darwin' || !existsSync(SANDBOX_EXEC)) return null;
  return {
    async run(req) {
      // Stopped already (while it waited for the git lock, say): an abort event won't come again.
      if (req.signal?.aborted) return { ok: false, output: '', timedOut: false, ms: 0 };
      mkdirSync(req.tmp, { recursive: true, mode: 0o700 });
      // The environment the agents' own runs see, less secrets: nothing that changes what the code
      // under test prints (NO_COLOR or FORCE_COLOR fail dozens of a terminal library's tests).
      const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: `${real(req.tmp)}/`, PYTHONDONTWRITEBYTECODE: '1' };
      for (const name of secretEnvNames(env)) delete env[name];
      const started = Date.now();
      let timedOut = false;
      const ac = new AbortController();
      const timer = setTimeout(() => {
        timedOut = true;
        ac.abort();
      }, req.timeoutMs);
      const onAbort = () => ac.abort();
      req.signal?.addEventListener('abort', onAbort, { once: true });
      try {
        const r = await runProcess({ cmd: SANDBOX_EXEC, args: ['-p', seatbeltProfile(req), '/bin/sh', '-c', req.command], cwd: req.cwd, env, signal: ac.signal, killGraceMs: 2000, onSpawn: req.onSpawn });
        const output = `${r.stdout}${r.stderr ? `\n${r.stderr}` : ''}`;
        return { ok: r.code === 0 && !r.aborted, output: output.length > 400_000 ? output.slice(-400_000) : output, timedOut, ms: Date.now() - started };
      } finally {
        clearTimeout(timer);
        req.signal?.removeEventListener('abort', onAbort);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// What agents are told

const short = (sha: string) => sha.slice(0, 7);

/** For every turn in a project run: how the suite stood before the run started. */
export function baselineBriefing(command: string, baseline: SuiteRecord | null, pending: boolean): string | null {
  const head = '## Tests before this run';
  if (!baseline) return pending ? `${head}\nOrchez is still running \`${command}\` on the starting commit; the result isn't in yet.` : null;
  if (baseline.outcome === 'error') {
    return `${head}\nOrchez could not run \`${command}\` on the starting commit (${baseline.why ?? 'it did not run'}). So nobody can tell which failures were there before this run; say so if you see failures you can't explain.`;
  }
  if (baseline.outcome === 'passed') return `${head}\nOrchez ran \`${command}\` on the starting commit, before any change: ${countsText(baseline.counts)}, nothing failing.`;
  const list = baseline.failing.slice(0, 30).map((f) => `- ${f}`);
  return [
    `${head}\nOrchez ran \`${command}\` on the starting commit, before any change: ${countsText(baseline.counts)}.`,
    baseline.failing.length
      ? `Already failing before this run (not caused by this run; leave them alone unless your task is about them):\n${list.join('\n')}${baseline.failing.length > 30 ? `\n- …and ${baseline.failing.length - 30} more` : ''}`
      : 'Some tests already failed then, but the output did not name them.',
  ].join('\n');
}

/** For a review or a check: the recorded run it may rely on, or why there is none. */
export function evidenceBriefing(
  command: string,
  evidence: { record: SuiteRecord; verdict: SuiteVerdict } | null,
  byName: (id: string) => string,
  verb: 'reviewing' | 'checking',
  latest: { record: SuiteRecord; verdict: SuiteVerdict } | null = null,
): string {
  const head = '## Test results Orchez recorded';
  if (!evidence) {
    const lines = [head];
    const settings = latest?.record.settingsChanged;
    if (settings?.length) lines.push(`This change changes what \`${command}\` runs (${settings.slice(0, 5).join(', ')}${settings.length > 5 ? ' and more' : ''}), so no recorded run counts for the whole suite. Check that the change keeps every test running.`);
    if (latest?.verdict.state === 'new-failures') {
      const f = latest.verdict.newFailures;
      lines.push(`${byName(latest.record.by)} ran \`${command}\` on this exact code: ${f.length} test${f.length === 1 ? '' : 's'} failed that passed before this run: ${f.slice(0, 10).join(', ')}${f.length > 10 ? ` and ${f.length - 10} more` : ''}. Find out whether the change caused ${f.length === 1 ? 'it' : 'them'}.`);
    }
    lines.push(`No run of the whole suite is recorded for exactly this code${latest?.verdict.state === 'new-failures' ? ' that you can rely on' : ''}. Run \`${command}\` yourself, exactly that, from the top folder, before you approve.`);
    return lines.join('\n');
  }
  const { record, verdict } = evidence;
  const known = verdict.state === 'known-failures' ? `; the ${verdict.known.length} failure${verdict.known.length === 1 ? '' : 's'} already failed before this run` : '';
  const when = record.by === 'orchez' ? 'after the last change' : 'after its last change';
  return [
    `${head}\n${byName(record.by)} ran \`${command}\` on commit ${short(record.commit)}, the exact code you are ${verb}, ${when}: ${countsText(record.counts)}${known}.`,
    'Orchez recorded that run itself, so you don’t need to run the whole suite again: spend your turn on the change. Run the new or changed tests, or a quick reproduction, if you have a doubt.',
    ...(verdict.state === 'known-failures' ? ['Some test runners stop at the first failure (cargo, `pnpm -r`, a bail setting): if this one does, tests after the old failures never ran. Then run the tests your change touches.'] : []),
    ...(readInFull(record) ? [] : ['Orchez can’t tell from this runner’s output whether a test was skipped or removed (it doesn’t print every test, or names them without their folder). Check that the change keeps every test running.']),
    'If you rely on this run, report "verified" as "executed" and say so in "how".',
  ].join('\n');
}

/**
 * Whether `ran`, a passing run, stands for the whole suite: what a separate final check would run
 * anyway. Only for a runner Orchez reads in full, against a fully known run of the same command,
 * by the same runner, on the starting commit, with at least as many tests run and no more skipped.
 */
export function provesWholeSuite(ran: SuiteRecord, baseline: SuiteRecord | null): boolean {
  if (!baseline || !readInFull(ran) || ran.runner !== baseline.runner) return false;
  if (baseline.command !== ran.command || baseline.outcome === 'error' || !baseline.complete) return false;
  if (ran.counts?.passed == null || baseline.counts?.passed == null) return false;
  return judgeSuite(ran, baseline).state === 'passed';
}
