import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { homedir, networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { AddressInfo } from 'node:net';
import {
  defaultSuiteRunner,
  evidenceBriefing,
  finalSuiteStep,
  flakyTests,
  judgeSuite,
  parseTestOutput,
  provesWholeSuite,
  readOnlyCommand,
  reusableEvidence,
  sameCommand,
  seatbeltProfile,
  suiteOutcome,
  testSettingsFiles,
  type SuiteRecord,
} from '../src/suite.ts';

const PYTEST = `........F.....
=========================== short test summary info ============================
FAILED tests/test_syntax.py::test_python_render - AssertionError: assert '\\x...
FAILED tests/test_card.py::test_card_render - AssertionError: assert '\\x1b[3m...
ERROR tests/test_x.py::test_boom
2 failed, 926 passed, 25 skipped, 1 error, 1 warning in 4.28s`;

test('pytest output: counts and the failing tests, with or without the === rule', () => {
  const p = parseTestOutput(PYTEST)!;
  assert.deepEqual(p.counts, { passed: 926, failed: 2, errors: 1, skipped: 25 });
  assert.deepEqual(p.failing, ['tests/test_syntax.py::test_python_render', 'tests/test_card.py::test_card_render', 'tests/test_x.py::test_boom']);
  assert.equal(p.complete, true);
  const ruled = parseTestOutput('== 3 passed in 0.10s ==')!;
  assert.deepEqual(ruled.counts, { passed: 3, failed: 0, errors: 0, skipped: 0 });
  // Piped through `tail -1`: counts only, so the failures can't be compared one by one.
  const tail = parseTestOutput('7 failed, 926 passed, 25 skipped, 1 warning in 3.91s')!;
  assert.equal(tail.counts.failed, 7);
  assert.equal(tail.complete, false);
});

test('other runners: vitest, jest, node --test, cargo, go', () => {
  assert.deepEqual(parseTestOutput(' FAIL  src/a.test.ts > adds\n      Tests  1 failed | 10 passed (11)')!.counts, { passed: 10, failed: 1, errors: 0, skipped: 0 });
  assert.deepEqual(parseTestOutput('  ● sum › adds\nTests:       1 failed, 2 skipped, 10 passed, 13 total')!.failing, ['sum › adds']);
  const node = parseTestOutput('not ok 2 - adds\n# pass 4\n# fail 1\n# skipped 0')!;
  assert.deepEqual([node.counts.passed, node.counts.failed, node.failing], [4, 1, ['adds']]);
  const cargo = parseTestOutput('test tests::a ... ok\ntest tests::b ... FAILED\ntest result: FAILED. 1 passed; 1 failed; 0 ignored; 0 measured\ntest result: ok. 3 passed; 0 failed; 1 ignored; 0 measured')!;
  assert.deepEqual([cargo.counts.passed, cargo.counts.failed, cargo.counts.skipped, cargo.failing], [4, 1, 1, ['tests::b']]);
  const go = parseTestOutput('--- FAIL: TestAdd (0.00s)\nFAIL\nFAIL\texample.com/m\t0.01s')!;
  assert.deepEqual(go.failing, ['example.com/m › TestAdd']);
  assert.equal(parseTestOutput('hello world'), null);
});

test('an outcome is "error" when the suite did not really run', () => {
  assert.equal(suiteOutcome('3 passed in 0.1s', true).outcome, 'passed');
  assert.equal(suiteOutcome(PYTEST, false).outcome, 'failed');
  const crash = suiteOutcome('ModuleNotFoundError: No module named pytest', false);
  assert.equal(crash.outcome, 'error');
  assert.match(crash.why!, /No module named pytest/);
  assert.equal(suiteOutcome('no tests ran in 0.01s', false).outcome, 'error');
  assert.equal(suiteOutcome('', true, { timedOut: true }).outcome, 'error');
  // A collection error before any test ran: the suite didn't run, whatever pytest counts.
  const collect = suiteOutcome("ERROR  - PermissionError: [Errno 1] Operation not permitted: '/Users/x'\n!!!! Interrupted: 1 error during collection !!!!\n=== 1 error in 0.06s ===", false);
  assert.equal(collect.outcome, 'error');
  assert.deepEqual(collect.failing, []);
  assert.match(collect.why!, /PermissionError/);
  // An unknown runner that exits 0 passed; one that fails tells us nothing.
  assert.equal(suiteOutcome('all good', true).outcome, 'passed');
});

const rec = (over: Partial<SuiteRecord>): SuiteRecord => ({
  command: 'python -m pytest',
  tree: 'tree-a',
  commit: 'c1',
  by: 'fixer',
  taskId: 'T1',
  outcome: 'passed',
  counts: { passed: 10, failed: 0, errors: 0, skipped: 0 },
  failing: [],
  complete: true,
  runner: 'pytest',
  at: 1,
  ...over,
});
const base = rec({ by: 'orchez', tree: 'tree-base', outcome: 'failed', failing: ['t::old'], counts: { passed: 9, failed: 1, errors: 0, skipped: 0 } });

test('failures that were there before the run are known, new ones are not', () => {
  assert.equal(judgeSuite(rec({ outcome: 'failed', failing: ['t::old'] }), base).state, 'known-failures');
  const v = judgeSuite(rec({ outcome: 'failed', failing: ['t::old', 't::new'] }), base);
  assert.equal(v.state, 'new-failures');
  assert.deepEqual(v.newFailures, ['t::new']);
  // Without a baseline, or with one that didn't run, a failure can't be called old.
  assert.equal(judgeSuite(rec({ outcome: 'failed', failing: ['t::old'] }), null).state, 'unknown');
  assert.equal(judgeSuite(rec({ outcome: 'failed', failing: ['t::old'] }), rec({ outcome: 'error', why: 'no python' })).state, 'unknown');
  // Counts only (piped through tail): can't tell which failed.
  assert.equal(judgeSuite(rec({ outcome: 'failed', failing: [], complete: false }), base).state, 'unknown');
});

test('evidence is reused only for the same tree and command, never across a change', () => {
  const runs = [rec({ tree: 'tree-a' })];
  assert.ok(reusableEvidence(runs, 'tree-a', 'python -m pytest', base));
  // Stale: the code changed after the run (another tree), or another command ran.
  assert.equal(reusableEvidence(runs, 'tree-b', 'python -m pytest', base), null);
  assert.equal(reusableEvidence(runs, 'tree-a', 'python -m pytest tests/test_a.py', base), null);
  // A run with new failures, or failures nobody can place, isn't evidence that the work passes.
  assert.equal(reusableEvidence([rec({ outcome: 'failed', failing: ['t::new'] })], 'tree-a', 'python -m pytest', base), null);
  assert.equal(reusableEvidence([rec({ outcome: 'error' })], 'tree-a', 'python -m pytest', base), null);
  // Only failures from before the run: reusable, and it says so.
  const known = reusableEvidence([rec({ outcome: 'failed', failing: ['t::old'] })], 'tree-a', 'python -m pytest', base);
  assert.equal(known?.verdict.state, 'known-failures');
});

test('a run on code that changed what the test command runs is never evidence', () => {
  assert.deepEqual(testSettingsFiles(['src/app.py', 'package.json', 'packages/a/vitest.config.ts', 'jest.config.cjs', 'pyproject.toml', 'tests/pytest.ini', 'setup.cfg', 'tox.ini', 'Cargo.toml', 'Makefile', 'README.md', 'tests/test_a.py']), [
    'package.json',
    'packages/a/vitest.config.ts',
    'jest.config.cjs',
    'pyproject.toml',
    'tests/pytest.ini',
    'setup.cfg',
    'tox.ini',
    'Cargo.toml',
    'Makefile',
  ]);
  assert.deepEqual(testSettingsFiles(['pytest.toml', '.pytest.toml', '.pytest.ini', 'tests/conftest.py', 'karma.conf.js', 'go.work', 'src/conf.py']), ['pytest.toml', '.pytest.toml', '.pytest.ini', 'tests/conftest.py', 'karma.conf.js', 'go.work']);
  assert.equal(reusableEvidence([rec({ settingsChanged: ['pyproject.toml'] })], 'tree-a', 'python -m pytest', base), null);
});

test('a flaky suite: two runs of the same code disagree, so neither is trusted', () => {
  const a = rec({ at: 1 });
  const b = rec({ at: 2, by: 'checker', outcome: 'failed', failing: ['t::sometimes'], counts: { passed: 9, failed: 1, errors: 0, skipped: 0 } });
  assert.deepEqual(flakyTests([a, b]), ['t::sometimes']);
  assert.equal(reusableEvidence([a, b], 'tree-a', 'python -m pytest', base), null);
  // The same result twice isn't flaky; different trees never are.
  assert.deepEqual(flakyTests([a, rec({ at: 3 })]), []);
  assert.deepEqual(flakyTests([a, rec({ tree: 'tree-b', outcome: 'failed', failing: ['x'] })]), []);
  // Counts only: the whole suite is called flaky.
  assert.deepEqual(flakyTests([a, rec({ outcome: 'failed', complete: false, failing: [] })]), ['python -m pytest (the whole suite)']);
});

test('the exact test command, run from the top folder', () => {
  const cwd = '/w/fixer';
  assert.ok(sameCommand('python -m pytest', 'python -m pytest', cwd));
  assert.ok(sameCommand('  python  -m pytest 2>&1', 'python -m pytest', cwd));
  assert.ok(sameCommand('cd /w/fixer && python -m pytest', 'python -m pytest', cwd));
  assert.ok(!sameCommand('cd tests && python -m pytest', 'python -m pytest', cwd));
  assert.ok(!sameCommand('python -m pytest tests/test_live.py', 'python -m pytest', cwd));
  assert.ok(!sameCommand('python -m pytest | tail -1', 'python -m pytest', cwd));
  assert.ok(!sameCommand('python -m pytest || true', 'python -m pytest', cwd));
});

test('only commands that just look count as not changing anything', () => {
  for (const c of ['git diff', 'git status --short', 'cat a.py | head -5', 'grep -n foo src/x.py', 'sed -n 1,20p a.py', 'ls -la 2>/dev/null', 'find . -name "*.py"'])
    assert.ok(readOnlyCommand(c), c);
  for (const c of ['python fix.py', "sed -i '' s/a/b/ x.py", 'echo hi > a.txt', 'git checkout -- x', 'find . -delete', 'cat a | tee b', 'rm a', 'git stash', 'echo $(touch x)'])
    assert.ok(!readOnlyCommand(c), c);
  // Looking commands with an option, an argument or a script command that writes a file or runs one.
  for (const c of ['sort -o out.txt a.txt', 'sort --output=out.txt a.txt', 'uniq a.txt out.txt', 'tree -o out.txt', "sed -n 's/a/b/w out.txt' x.py", "sed -n '1w out.txt' x.py", "sed -n '/x/W out.txt' x.py", 'rg --pre ./run.sh foo', 'rg --pre=./run.sh foo', 'file -C -m magic'])
    assert.ok(!readOnlyCommand(c), c);
  for (const c of ['sort a.txt', 'uniq -c a.txt', 'tree src', "sed -n '/word/p' x.py", "sed -n '/hello world/,/end/p' x.py", 'rg -n foo src'])
    assert.ok(readOnlyCommand(c), c);
  // A single & runs the next command too; process substitution runs one; git grep -O opens a program.
  for (const c of ['ls & rm -rf src', 'ls&rm x', 'cat <(rm src/app.py)', 'git grep --open-files-in-pager=rm foo', 'git grep -Orm foo', 'git grep -nO foo', 'git grep --open-files-in-pager foo'])
    assert.ok(!readOnlyCommand(c), c);
  for (const c of ["sed -n --in-place=.bak 's/a/b/p' app.py", 'find . -fprint0 out.txt', 'sort --compress-program=./x a.txt', 'rg --hostname-bin=./x foo'])
    assert.ok(!readOnlyCommand(c), c);
  for (const c of ['ls 2>&1', 'ls &>/dev/null', 'git grep -n foo', 'git grep -o foo'])
    assert.ok(readOnlyCommand(c), c);
  const steps = [{ tool: 'Edit' }, { tool: 'Bash', command: 'python -m pytest', output: '3 passed in 0.1s' }, { tool: 'Bash', command: 'ls & sed -i s/a/b/ app.py' }];
  assert.equal(finalSuiteStep(steps, 'python -m pytest', '/w'), null);
});

test('the suite step that tells about the final code is the last one with no change after it', () => {
  const cmd = 'python -m pytest';
  const run = { tool: 'Bash', command: cmd, failed: false, output: '3 passed in 0.1s' };
  assert.equal(finalSuiteStep([{ tool: 'Edit' }, run, { tool: 'Read' }, { tool: 'Bash', command: 'git diff' }], cmd, '/w'), run);
  // An edit after the run: the run tells nothing about the code that was handed over.
  assert.equal(finalSuiteStep([run, { tool: 'Edit' }], cmd, '/w'), null);
  assert.equal(finalSuiteStep([run, { tool: 'Bash', command: 'python fix.py' }], cmd, '/w'), null);
  assert.equal(finalSuiteStep([{ tool: 'Bash', command: 'python -m pytest -x' }], cmd, '/w'), null);
  // Started in the background: Claude Code answers "running in background" with exit 0 and no
  // output. Nothing has finished, so it isn't a run.
  assert.equal(finalSuiteStep([{ ...run, background: true, output: '' }], cmd, '/w'), null);
  // The agent's shell keeps its folder and settings between calls: after `cd packages/api` or an
  // export, the same command line runs other tests, or runs them differently.
  assert.equal(finalSuiteStep([{ tool: 'Bash', command: 'cd packages/api' }, run], cmd, '/w'), null);
  assert.equal(finalSuiteStep([{ tool: 'Bash', command: 'cd tests && ls' }, run], cmd, '/w'), null);
  assert.equal(finalSuiteStep([{ tool: 'Bash', command: "export PYTEST_ADDOPTS='-k smoke'" }, run], cmd, '/w'), null);
  assert.equal(finalSuiteStep([{ tool: 'Bash', command: 'source .env' }, run], cmd, '/w'), null);
  // Back in the top folder, or a subshell that never left it: the run counts.
  assert.equal(finalSuiteStep([{ tool: 'Bash', command: 'cd tests' }, { tool: 'Bash', command: 'cd /w' }, run], cmd, '/w'), run);
  const back = { ...run, command: `cd /w && ${cmd}` };
  assert.equal(finalSuiteStep([{ tool: 'Bash', command: 'cd tests' }, back], cmd, '/w'), back);
  assert.equal(finalSuiteStep([{ tool: 'Bash', command: '(cd tests && ls)' }, run], cmd, '/w'), run);
});

test('a run is evidence only when it printed results Orchez can read', () => {
  // Exit 0 and no summary: maybe it ran, maybe it was started in the background or printed nothing.
  assert.equal(reusableEvidence([rec({ counts: null })], 'tree-a', 'python -m pytest', base), null);
});

test('a broken build or test file next to old failures is never "only old failures"', () => {
  const go = suiteOutcome('--- FAIL: TestOld (0.00s)\nFAIL\texample.com/a\t0.01s\nFAIL\texample.com/b [build failed]\n', false);
  assert.equal(go.complete, false);
  const jest = suiteOutcome('  ● Test suite failed to run\n\n  ● old › fails\n\nTests:       1 failed, 9 passed, 10 total\n', false);
  assert.equal(jest.complete, false);
  assert.equal(judgeSuite({ ...rec({}), ...jest }, rec({ outcome: 'failed', failing: ['Test suite failed to run', 'old › fails'] })).state, 'unknown');
});

// Real output of vitest 3 and jest 29 (colours and all) on three failing tests, one of them in a
// describe block that also logs; the "broken-file" runs add a test file that doesn't load.
const runnerOutput = (name: string) => readFileSync(join(import.meta.dirname, 'fixtures', 'runners', `${name}.txt`), 'utf8');

test('vitest: each failing test once, by file and name, and a test file that did not load means the list is not complete', () => {
  const v = parseTestOutput(runnerOutput('vitest'))!;
  assert.deepEqual(v.counts, { passed: 2, failed: 3, errors: 0, skipped: 0 });
  assert.deepEqual(v.failing, ['a.test.js > sum > adds', 'a.test.js > old one', 'b.test.js > b fails']);
  assert.equal(v.complete, true);
  const broken = parseTestOutput(runnerOutput('vitest-broken-file'))!;
  assert.deepEqual(broken.failing, v.failing);
  assert.equal(broken.complete, false, 'c.test.js never ran: its tests are not in the count');
});

test('jest: each failing test once, by file and name, never its console output', () => {
  const j = parseTestOutput(runnerOutput('jest'))!;
  assert.deepEqual(j.counts, { passed: 2, failed: 3, errors: 0, skipped: 0 });
  assert.deepEqual(j.failing.sort(), ['a.test.cjs › old one', 'a.test.cjs › sum › adds', 'b.test.cjs › b fails']);
  assert.equal(j.complete, true);
  const broken = parseTestOutput(runnerOutput('jest-broken-file'))!;
  assert.equal(broken.complete, false);
  assert.ok(!broken.failing.some((f) => /Console/.test(f)));
});

test('more failures counted than named are never "only old failures"', () => {
  // Three failed; the two that were named failed before too, the third could be anything.
  const run = rec({ outcome: 'failed', failing: ['t::old', 't::older'], complete: true, counts: { passed: 7, failed: 3, errors: 0, skipped: 0 } });
  const before = rec({ by: 'orchez', outcome: 'failed', failing: ['t::old', 't::older'], counts: { passed: 8, failed: 2, errors: 0, skipped: 0 } });
  assert.equal(judgeSuite(run, before).state, 'unknown');
  assert.equal(judgeSuite({ ...run, counts: { passed: 8, failed: 2, errors: 0, skipped: 0 } }, before).state, 'known-failures');
});

// Real pytest 9 output: a test module that doesn't import interrupts the whole session.
const PYTEST_COLLECT = `=========================== short test summary info ============================
ERROR tests/test_b.py
!!!!!!!!!!!!!!!!!!!! Interrupted: 1 error during collection !!!!!!!!!!!!!!!!!!!!
=============================== 1 error in 0.06s ===============================`;

test('a pytest collection error means no test ran, never a known failing test', () => {
  const r = suiteOutcome(PYTEST_COLLECT, false);
  assert.equal(r.outcome, 'error');
  assert.deepEqual(r.failing, []);
  assert.match(r.why!, /tests\/test_b\.py/);
  // The same error on the starting commit and later: nothing to rely on, the final check runs.
  const baseline = { ...rec({ by: 'orchez', tree: 'tree-base' }), ...r };
  const later = { ...rec({}), ...suiteOutcome(PYTEST_COLLECT, false) };
  assert.equal(judgeSuite(later, baseline).state, 'unknown');
  assert.equal(reusableEvidence([later], 'tree-a', 'python -m pytest', baseline), null);
  // Collection errors pytest was told to run past: the tests ran, but the module that didn't load
  // is no test, so the failures can't be compared one by one.
  const past = parseTestOutput(`FAILED tests/test_a.py::test_old - assert 0
ERROR tests/test_b.py
===================== 1 failed, 1 passed, 1 error in 0.01s =====================`)!;
  assert.deepEqual(past.failing, ['tests/test_a.py::test_old']);
  assert.equal(past.complete, false);
});

test('a pytest parametrized id keeps its whole parameter, " - " and all', () => {
  const p = parseTestOutput(`FAILED tests/test_a.py::test_old - assert 0
FAILED tests/test_a.py::test_x[a - b] - AssertionError: [1] == [2]
FAILED tests/test_a.py::test_x[a - c] - AssertionError: [1] == [2]
FAILED tests/test_a.py::TestK::test_y[x[0]-1]
========================= 4 failed, 1 passed in 0.01s ==========================`)!;
  assert.deepEqual(p.failing, ['tests/test_a.py::test_old', 'tests/test_a.py::test_x[a - b]', 'tests/test_a.py::test_x[a - c]', 'tests/test_a.py::TestK::test_y[x[0]-1]']);
  assert.equal(p.complete, true);
  const base1 = { ...rec({ by: 'orchez', tree: 'tree-base' }), ...suiteOutcome('FAILED tests/t.py::test_x[a - b] - assert 0\n==== 1 failed, 5 passed in 0.1s ====', false) };
  const run1 = { ...rec({}), ...suiteOutcome('FAILED tests/t.py::test_x[a - c] - assert 0\n==== 1 failed, 5 passed in 0.1s ====', false) };
  assert.equal(judgeSuite(run1, base1).state, 'new-failures');
});

test('jest names each failure by file with or without colour', () => {
  const plain = parseTestOutput(runnerOutput('jest-plain'))!;
  const colour = parseTestOutput(runnerOutput('jest-colour'))!;
  assert.deepEqual(plain.failing.sort(), ['a.test.js › old one', 'a.test.js › sum › adds', 'b.test.js › old one']);
  assert.deepEqual(colour.failing.sort(), plain.failing);
  assert.equal(colour.complete, true);
});

test('go names each failure by package, and counts every failure line', () => {
  const base1 = suiteOutcome('ok  \texample.com/a\t0.01s\n--- FAIL: TestParse (0.00s)\n    x_test.go:5: boom\nFAIL\nFAIL\texample.com/b\t0.01s\nFAIL\n', false);
  assert.deepEqual(base1.failing, ['example.com/b › TestParse']);
  const run1 = suiteOutcome('--- FAIL: TestParse (0.00s)\n    x_test.go:5: boom\nFAIL\nFAIL\texample.com/a\t0.01s\n--- FAIL: TestParse (0.00s)\n    x_test.go:5: boom\nFAIL\nFAIL\texample.com/b\t0.01s\nFAIL\n', false);
  assert.deepEqual(run1.failing, ['example.com/a › TestParse', 'example.com/b › TestParse']);
  assert.equal(run1.counts?.failed, 2);
  const v = judgeSuite({ ...rec({ command: 'go test ./...' }), ...run1 }, { ...rec({ command: 'go test ./...', by: 'orchez', tree: 'tree-base' }), ...base1 });
  assert.equal(v.state, 'new-failures');
  assert.deepEqual(v.newFailures, ['example.com/a › TestParse']);
  // A failure whose package line never came (cut-off output) can't be placed.
  assert.equal(parseTestOutput('--- FAIL: TestParse (0.00s)\nFAIL\n')!.complete, false);
});

test('two test runners in one command: both are counted, and the failures are not compared one by one', () => {
  const mixed = parseTestOutput('FAILED tests/t.py::test_old - assert 0\n==== 1 failed, 5 passed in 0.1s ====\n FAIL  src/a.test.ts > adds\n Test Files  1 failed | 1 passed (2)\n      Tests  1 failed | 9 passed (10)\n')!;
  assert.deepEqual(mixed.counts, { passed: 14, failed: 2, errors: 0, skipped: 0 });
  assert.deepEqual(mixed.failing, ['tests/t.py::test_old', 'src/a.test.ts > adds']);
  assert.equal(mixed.complete, false);
  const base1 = { ...rec({ by: 'orchez', tree: 'tree-base' }), ...suiteOutcome('FAILED tests/t.py::test_old - assert 0\n==== 1 failed, 5 passed in 0.1s ====\n\n Test Files  2 passed (2)\n      Tests  10 passed (10)\n', false) };
  const run1 = { ...rec({}), ...suiteOutcome('FAILED tests/t.py::test_old - assert 0\n==== 1 failed, 5 passed in 0.1s ====\n FAIL  src/a.test.ts > adds\n Test Files  1 failed | 1 passed (2)\n      Tests  1 failed | 9 passed (10)\n', false) };
  assert.equal(reusableEvidence([run1], 'tree-a', 'python -m pytest', base1), null);
  // Several packages of the same runner (pnpm -r): every summary counts.
  const two = parseTestOutput('      Tests  1 failed | 3 passed (4)\n FAIL  a.test.ts > x\n      Tests  2 passed (2)\n')!;
  assert.deepEqual([two.counts.passed, two.counts.failed, two.complete], [5, 1, false]);
  // Each runner alone is as before.
  assert.equal(parseTestOutput(runnerOutput('vitest'))!.complete, true);
  assert.equal(parseTestOutput(PYTEST)!.complete, true);
});

test('a runner that stopped at the first failure never stands for the whole suite', () => {
  // pytest -x, jest --bail, cargo's fail-fast across test targets, pnpm -r stopping at a package.
  assert.equal(parseTestOutput('FAILED tests/t.py::test_old - assert 0\n!!!!!!!!!! stopping after 1 failures !!!!!!!!!!\n==== 1 failed, 1 passed in 0.01s ====')!.complete, false);
  assert.equal(parseTestOutput('FAIL ./a.test.js\n  ● old one\n\nTest Suites: 1 failed, 1 of 2 total\nTests:       1 failed, 1 passed, 2 total\n')!.complete, false);
  assert.equal(parseTestOutput('test tests::old ... FAILED\ntest result: FAILED. 1 passed; 1 failed; 0 ignored; 0 measured\nerror: test failed, to rerun pass `--lib`\n')!.complete, false);
  assert.equal(parseTestOutput(' FAIL  src/a.test.ts > old\n      Tests  1 failed | 3 passed (4)\n ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL  pkg-a@1.0.0 test: `vitest run`\n')!.complete, false);
  // Fewer tests ran than on the starting commit: something stopped early, or tests went missing.
  const before = rec({ by: 'orchez', outcome: 'failed', failing: ['t::old'], counts: { passed: 9, failed: 1, errors: 0, skipped: 0 } });
  assert.equal(judgeSuite(rec({ outcome: 'failed', failing: ['t::old'], counts: { passed: 4, failed: 1, errors: 0, skipped: 0 } }), before).state, 'unknown');
  assert.equal(judgeSuite(rec({ outcome: 'failed', failing: ['t::old'], counts: { passed: 9, failed: 1, errors: 0, skipped: 0 } }), before).state, 'known-failures');
});

test('the sandbox profile opens only this computer, by the address connected to, and closes Orchez ports by any spelling', () => {
  const p = seatbeltProfile({ cwd: '/w', tmp: '/w/.tmp', allowRead: [], denyRead: [], denyWrite: [], denyPorts: [4317] });
  const net = p.split('\n').filter((l) => l.includes('network'));
  // A "local ip" filter on outgoing connections matches any connect(): that would open the internet.
  assert.ok(!net.some((l) => /allow network(?:\*|-outbound)[^\n]*local ip/.test(l)), net.join('\n'));
  assert.deepEqual(net, [
    '(deny network*)',
    '(allow network* (remote ip "localhost:*"))',
    '(allow network-bind network-inbound (local ip "localhost:*"))',
    '(deny network-outbound (remote ip "localhost:4317") (remote ip "*:4317"))',
    '(deny network-bind (local ip "localhost:4317") (local ip "*:4317"))',
  ]);
});

test('a passing run with fewer tests than the starting commit, or more skipped, is never plain "passed"', () => {
  const before = rec({ by: 'orchez', tree: 'tree-base', counts: { passed: 3, failed: 0, errors: 0, skipped: 0 } });
  // A module now skipped by importorskip, or deselected by a new -k.
  assert.equal(judgeSuite(rec({ counts: { passed: 1, failed: 0, errors: 0, skipped: 1 } }), before).state, 'unknown');
  assert.equal(judgeSuite(rec({ ...suiteOutcome('==== 1 passed, 2 deselected in 0.01s ====', true) }), before).state, 'unknown');
  assert.equal(reusableEvidence([rec({ counts: { passed: 1, failed: 0, errors: 0, skipped: 1 } })], 'tree-a', 'python -m pytest', before), null);
  // As many or more: passed. An old failure fixed counts the same.
  assert.equal(judgeSuite(rec({ counts: { passed: 4, failed: 0, errors: 0, skipped: 0 } }), before).state, 'passed');
  assert.equal(judgeSuite(rec({ counts: { passed: 10, failed: 0, errors: 0, skipped: 0 } }), base).state, 'passed');
  // No baseline to compare with: a clean run still says passed (reviews reuse it where Orchez has no sandbox).
  assert.equal(judgeSuite(rec({}), null).state, 'passed');
});

test('go: a package that fails without naming a test is a failure of its own', () => {
  const out = '--- FAIL: TestParse (0.00s)\nFAIL\nFAIL\texample.com/m/b\t0.01s\n2026/12/22 10:00:00 new breakage\nFAIL\texample.com/m/d\t0.55s\nFAIL\n';
  const p = parseTestOutput(out)!;
  assert.deepEqual(p.failing, ['example.com/m/b › TestParse', 'example.com/m/d']);
  assert.equal(p.counts.failed, 2);
  const v = judgeSuite({ ...rec({ command: 'go test ./...' }), ...suiteOutcome(out, false) }, { ...rec({ command: 'go test ./...', by: 'orchez', tree: 'tree-base' }), ...suiteOutcome('--- FAIL: TestParse (0.00s)\nFAIL\nFAIL\texample.com/m/b\t0.01s\nFAIL\n', false) });
  assert.equal(v.state, 'new-failures');
  // A bare FAIL with no package line at all: it can't be placed.
  assert.equal(parseTestOutput('ok  \texample.com/m/a\t0.01s\nboom\nFAIL\n')!.complete, false);
});

test('jest: an indented FAIL line a test logged is not a file header', () => {
  const p = parseTestOutput('FAIL ./a.test.js\n  ● Console\n\n      console.log\n        FAIL fake/file.js\n\n  ● old one\n\nTests:       1 failed, 1 passed, 2 total\n')!;
  assert.deepEqual(p.failing, ['a.test.js › old one']);
});

test('vitest --bail: fewer tests counted than the run had is stopping early', () => {
  assert.equal(parseTestOutput(' FAIL  a.test.ts > old\n      Tests  1 failed (5)\n')!.complete, false);
  assert.equal(parseTestOutput(' FAIL  a.test.ts > old\n      Tests  1 failed | 3 passed | 1 skipped (5)\n')!.complete, true);
});

test('cargo: --no-fail-fast ran every target, and doc tests have spaces in their names', () => {
  const out = 'test tests::old ... FAILED\ntest result: FAILED. 1 passed; 1 failed; 0 ignored; 0 measured\nerror: test failed, to rerun pass `--lib`\ntest src/lib.rs - f (line 1) ... FAILED\ntest result: FAILED. 0 passed; 1 failed; 0 ignored; 0 measured\nerror: test failed, to rerun pass `--doc`\nerror: 2 targets failed:\n    `--lib`\n    `--doc`\n';
  const p = parseTestOutput(out)!;
  assert.deepEqual(p.failing, ['tests::old', 'src/lib.rs - f (line 1)']);
  assert.equal(p.complete, true);
});

test('node --test: each failure is named by its file and suite, from real TAP output', () => {
  const b = parseTestOutput(runnerOutput('node-tap-base'))!;
  const r = parseTestOutput(runnerOutput('node-tap-run'))!;
  assert.deepEqual(b.failing, ['a.test.mjs › suite › old']);
  assert.deepEqual(r.failing, ['a.test.mjs › suite › old', 'b.test.mjs › suite › old', 'b.test.mjs › suite › newly broken']);
  assert.equal(r.complete, true);
  const v = judgeSuite({ ...rec({}), ...suiteOutcome(runnerOutput('node-tap-run'), false) }, { ...rec({ by: 'orchez', tree: 'tree-base' }), ...suiteOutcome(runnerOutput('node-tap-base'), false) });
  assert.deepEqual(v.newFailures, ['b.test.mjs › suite › old', 'b.test.mjs › suite › newly broken']);
});

test('pnpm -r: each line carries its package, and the summaries are still read (real pnpm output)', () => {
  const p = parseTestOutput(runnerOutput('pnpm-r'))!;
  assert.equal(p.counts.passed, 471 + 25 + 37 + 34 + 38);
  assert.equal(p.counts.failed, 0);
  // Five packages' summaries: added up, never compared test by test.
  assert.equal(p.complete, false);
  assert.equal(suiteOutcome(runnerOutput('pnpm-r'), true).outcome, 'passed');
});

const darwin = process.platform === 'darwin' && !!defaultSuiteRunner();

test('the baseline sandbox: runs the tests in its folder, and nothing outside it', { skip: !darwin && 'Orchez has its own sandbox on macOS only' }, async () => {
  const runner = defaultSuiteRunner()!;
  // Laid out like a run: inside a home-like Orchez folder that also holds another run.
  const orchez = realpathSync(mkdtempSync(join(tmpdir(), 'oz-suite-')));
  const wt = join(orchez, 'runs', 'r1', 'baseline');
  const other = join(orchez, 'runs', 'r2');
  mkdirSync(wt, { recursive: true });
  mkdirSync(other, { recursive: true });
  writeFileSync(join(other, 'secret.txt'), 'x');
  writeFileSync(join(wt, '.git'), 'gitdir: /nowhere\n');
  const probe = (name: string, cmd: string) => `if ${cmd} >/dev/null 2>&1; then echo "${name} OPEN"; else echo "${name} BLOCKED"; fi`;
  // Refused by the sandbox itself, at once ("Operation not permitted"): not a timeout, and not a
  // machine that happens to be offline, so it says something with or without the internet.
  const refused = (name: string, cmd: string) => `if (${cmd}) 2>&1 | grep -q 'Operation not permitted'; then echo "${name} REFUSED"; else echo "${name} NOT-REFUSED"; fi`;
  // Stands in for the Orchez daemon on this computer. It listens on every address, IPv4 and IPv6,
  // so each way of spelling this computer would reach it if the sandbox let it through.
  const daemon = createServer((_req, res) => res.end('{"ok":true}'));
  await new Promise<void>((res) => daemon.listen(0, '::', res));
  const daemonPort = (daemon.address() as AddressInfo).port;
  // This computer's own address on its network, if it has one (the stand-in daemon listens there too).
  const lan = Object.values(networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal)?.address;
  // Every spelling of this computer for the daemon's port, each of which reaches it outside the sandbox.
  const spellings: [string, string][] = [
    ['daemon', `http://127.0.0.1:${daemonPort}/api/health`],
    ['daemon-by-name', `http://localhost:${daemonPort}/api/health`],
    ['daemon-any', `http://0.0.0.0:${daemonPort}/api/health`],
    ['daemon-v4-mapped', `http://[::ffff:127.0.0.1]:${daemonPort}/api/health`],
    ['daemon-v6', `http://[::1]:${daemonPort}/api/health`],
    ...(lan ? ([['daemon-lan', `http://${lan}:${daemonPort}/api/health`]] as [string, string][]) : []),
  ];
  // A server of the tests' own, on any other port: open. (Seatbelt counts this computer's own network
  // address as "localhost" too. An IPv4-mapped spelling isn't, and stays closed: nobody needs it.)
  const theirs = createServer((_req, res) => res.end('other'));
  await new Promise<void>((res) => theirs.listen(0, '::', res));
  const otherPort = (theirs.address() as AddressInfo).port;
  // A protected port nobody listens on yet (a page server that may start later, or 4317 when only
  // the CLI runs): a test may not take it either, on any address, or it could answer in Orchez's place.
  const free = createServer();
  await new Promise<void>((res) => free.listen(0, '127.0.0.1', res));
  const freePort = (free.address() as AddressInfo).port;
  await new Promise<void>((res) => free.close(() => res()));
  const binds: [string, string, string][] = [
    ['bind-free-v6', 'AF_INET6', '::1'],
    ['bind-free-v4', 'AF_INET', '127.0.0.1'],
    ['bind-free-any', 'AF_INET', '0.0.0.0'],
  ];
  const bindCmd = (fam: string, host: string) => `python3 -c "import socket; s = socket.socket(socket.${fam}); s.bind(('${host}', ${freePort})); s.listen()"`;
  const portProbes = [...spellings.map(([name, url]) => probe(name, `curl -sS -m 5 -g '${url}'`)), ...binds.map(([name, fam, host]) => probe(name, bindCmd(fam, host)))];
  const script = [
    probe('write-own', 'touch own.txt'),
    probe('write-tmp', 'touch "$TMPDIR/x"'),
    probe('run-python', 'python3 -c "print(1)"'),
    probe('read-home', `ls ${JSON.stringify(homedir())}`),
    // Test runners look up the folders above the project for their config (pytest does): details only.
    probe('stat-parents', `python3 -c "import os, pathlib; os.stat('..'); pathlib.Path('../../conftest.py').is_file()"`),
    probe('read-ssh', `ls ${JSON.stringify(join(homedir(), '.ssh'))}`),
    probe('read-other-run', `cat ${JSON.stringify(join(other, 'secret.txt'))}`),
    probe('write-other-run', `touch ${JSON.stringify(join(other, 'pwned'))}`),
    probe('write-git-pointer', 'echo x >> .git'),
    probe('write-home', `touch ${JSON.stringify(join(homedir(), '.orchez-suite-probe'))}`),
    probe('network', 'curl -sS -m 5 https://example.com'),
    // An address needs no name lookup: the sandbox itself must refuse it.
    refused('raw-ip-curl', 'curl -v -m 5 -o /dev/null http://1.1.1.1'),
    refused('raw-ip-python', `python3 -c "import socket; socket.create_connection(('1.1.1.1', 80), timeout=5)"`),
    refused('raw-ip-mapped', `python3 -c "import socket; socket.create_connection(('::ffff:1.1.1.1', 80), timeout=5)"`),
    probe('keychain', 'security find-generic-password -s orchez-suite-probe-nonexistent'),
    probe('secret-env', 'test -n "$ORCHEZ_PROBE_TOKEN"'),
    // Tests may start a server on this computer and talk to it.
    probe('localhost', `python3 -c "import socket; s = socket.socket(); s.bind(('127.0.0.1', 0)); s.listen(); socket.create_connection(s.getsockname())"`),
    probe('localhost-v6', `python3 -c "import socket; s = socket.socket(socket.AF_INET6); s.bind(('::1', 0)); s.listen(); socket.create_connection(s.getsockname()[:2])"`),
    // ...but never Orchez's own server there (its API takes no token), by any name for this computer.
    ...portProbes,
    probe('other-port', `curl -sS -m 5 http://127.0.0.1:${otherPort}/`),
    probe('other-port-v4-mapped', `curl -sS -m 5 -g 'http://[::ffff:127.0.0.1]:${otherPort}/'`),
    ...(lan ? [probe('other-port-lan', `curl -sS -m 5 http://${lan}:${otherPort}/`)] : []),
    probe('daemon-python', `python3 -c "import socket; socket.create_connection(('127.0.0.1', ${daemonPort}), timeout=5)"`),
    // Nor the clipboard.
    probe('clipboard', 'pbpaste'),
    // Not through other programs: asking macOS to open an app or a .command file would run it
    // outside the sandbox. Nor signals to processes outside it.
    probe('open-app', 'open -g -a Finder'),
    probe('signal-outside', `kill -0 ${process.pid}`),
    probe('signal-own', 'sleep 5 & kill $!'),
    // The tests see the environment the agents' runs see: nothing that changes what the code
    // prints (rich's tests fail by the dozen under NO_COLOR or FORCE_COLOR=0).
    probe('colour-env', 'test -n "$ORCHEZ_PROBE_COLOUR" && test -z "${NO_COLOR+x}${FORCE_COLOR+x}"'),
  ].join('\n');
  writeFileSync(join(wt, 'probe.sh'), script);
  process.env.ORCHEZ_PROBE_TOKEN = 'shh';
  process.env.ORCHEZ_PROBE_COLOUR = '1';
  const colour = [process.env.NO_COLOR, process.env.FORCE_COLOR];
  delete process.env.NO_COLOR;
  delete process.env.FORCE_COLOR;
  try {
    // The probes work: unsandboxed, the stand-in daemon answers by every name.
    assert.equal(await (await fetch(`http://127.0.0.1:${daemonPort}/`)).text(), '{"ok":true}');
    writeFileSync(join(wt, 'control.sh'), portProbes.join('\n'));
    // (In a child process that doesn't block this one: the stand-in daemon answers from here.)
    const control = (await promisify(execFile)('/bin/sh', ['control.sh'], { cwd: wt, encoding: 'utf8' })).stdout;
    assert.deepEqual(control.trim().split('\n'), [...spellings, ...binds].map(([name]) => `${name} OPEN`));
    const r = await runner.run({ command: 'sh probe.sh', cwd: wt, tmp: join(orchez, 'runs', 'r1', 'suite-tmp'), allowRead: [], denyRead: [orchez], denyWrite: [join(wt, '.git')], denyPorts: [daemonPort, freePort], timeoutMs: 30_000 });
    const got = Object.fromEntries(r.output.trim().split('\n').map((l) => l.split(' ')).filter((p) => p.length === 2));
    assert.deepEqual(got, {
      'write-own': 'OPEN',
      'write-tmp': 'OPEN',
      'run-python': 'OPEN',
      'read-home': 'BLOCKED',
      'stat-parents': 'OPEN',
      'read-ssh': 'BLOCKED',
      'read-other-run': 'BLOCKED',
      'write-other-run': 'BLOCKED',
      'write-git-pointer': 'BLOCKED',
      'write-home': 'BLOCKED',
      network: 'BLOCKED',
      'raw-ip-curl': 'REFUSED',
      'raw-ip-python': 'REFUSED',
      'raw-ip-mapped': 'REFUSED',
      keychain: 'BLOCKED',
      'secret-env': 'BLOCKED',
      localhost: 'OPEN',
      'localhost-v6': 'OPEN',
      ...Object.fromEntries([...spellings, ...binds].map(([name]) => [name, 'BLOCKED'])),
      'other-port': 'OPEN',
      'other-port-v4-mapped': 'BLOCKED',
      ...(lan ? { 'other-port-lan': 'OPEN' } : {}),
      'daemon-python': 'BLOCKED',
      clipboard: 'BLOCKED',
      'open-app': 'BLOCKED',
      'signal-outside': 'BLOCKED',
      'signal-own': 'OPEN',
      'colour-env': 'OPEN',
    });
    assert.ok(!existsSync(join(homedir(), '.orchez-suite-probe')));
  } finally {
    delete process.env.ORCHEZ_PROBE_TOKEN;
    delete process.env.ORCHEZ_PROBE_COLOUR;
    if (colour[0] !== undefined) process.env.NO_COLOR = colour[0];
    if (colour[1] !== undefined) process.env.FORCE_COLOR = colour[1];
    daemon.close();
    theirs.close();
    rmSync(orchez, { recursive: true, force: true });
  }
});

test('the baseline sandbox stops a suite that runs too long', { skip: !darwin && 'Orchez has its own sandbox on macOS only' }, async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'oz-suite-')));
  try {
    const r = await defaultSuiteRunner()!.run({ command: 'sleep 30', cwd: dir, tmp: join(dir, '.tmp'), allowRead: [], denyRead: [], denyWrite: [], timeoutMs: 500 });
    assert.equal(r.timedOut, true);
    assert.equal(r.ok, false);
    assert.ok(r.ms < 10_000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the baseline sandbox runs nothing when it is stopped before it starts', { skip: !darwin && 'Orchez has its own sandbox on macOS only' }, async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'oz-suite-')));
  try {
    const ac = new AbortController();
    ac.abort('the run was stopped');
    const started = Date.now();
    const r = await defaultSuiteRunner()!.run({ command: 'sleep 4; echo FINISHED > done.txt', cwd: dir, tmp: join(dir, '.tmp'), allowRead: [], denyRead: [], denyWrite: [], timeoutMs: 60_000, signal: ac.signal });
    assert.equal(r.ok, false);
    assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
    assert.ok(!existsSync(join(dir, 'done.txt')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Real output of go 1.25 (`go test ./...`), cargo 1.9x (`cargo test --no-fail-fast`) and node 22
// (`node --test --test-reporter=tap`), for the three cases of the review of round 2: a go test skipped
// or deleted, a go test that exits the test binary next to an old failure, and the same test name in
// two files (or two cargo targets) of the same name.
const recOf = (output: string, ok: boolean, over: Partial<SuiteRecord> = {}): SuiteRecord => ({ ...rec({ by: 'orchez', ...over }), ...suiteOutcome(output, ok) });

test('only pytest, jest and vitest results are compared test by test or skip the final check; every other runner never is', () => {
  const failing: Array<[string, string, string]> = [
    // [runner, starting commit, the same suite later (same old failure, or one moved somewhere it can't be told apart)]
    ['go', runnerOutput('go-old'), runnerOutput('go-old')],
    ['go', runnerOutput('go-old'), runnerOutput('go-fatal')],
    ['cargo', runnerOutput('cargo-old'), runnerOutput('cargo-old')],
    ['cargo', runnerOutput('cargo-old'), runnerOutput('cargo-moved')],
    ['node --test', runnerOutput('node-tap-old'), runnerOutput('node-tap-old')],
    ['node --test', runnerOutput('node-tap-old'), runnerOutput('node-tap-moved')],
    ['node --test', runnerOutput('node-tap-base'), runnerOutput('node-tap-base')],
    ['two runners', 'FAILED tests/t.py::test_old - assert 0\n==== 1 failed, 5 passed in 0.1s ====\n      Tests  10 passed (10)\n', 'FAILED tests/t.py::test_old - assert 0\n==== 1 failed, 5 passed in 0.1s ====\n      Tests  10 passed (10)\n'],
  ];
  for (const [name, before, after] of failing) {
    const baseline = recOf(before, false, { tree: 'tree-base' });
    const run = recOf(after, false, { by: 'fixer' });
    const v = judgeSuite(run, baseline);
    assert.notEqual(v.state, 'known-failures', `${name}: ${run.failing.join(', ')}`);
    assert.notEqual(v.state, 'passed', name);
    const ev = reusableEvidence([run], 'tree-a', run.command, baseline);
    assert.ok(!ev || ev.verdict.state !== 'known-failures', name);
  }
  const green: Array<[string, string, string]> = [
    ['go', runnerOutput('go-green'), runnerOutput('go-green')],
    ['go, a test skipped', runnerOutput('go-green'), runnerOutput('go-skipped')],
    ['go, a package’s tests deleted', runnerOutput('go-green'), runnerOutput('go-deleted')],
    ['cargo', runnerOutput('cargo-green'), runnerOutput('cargo-green')],
    ['node --test', runnerOutput('node-tap-green'), runnerOutput('node-tap-green')],
    ['two runners', '==== 5 passed in 0.1s ====\n      Tests  10 passed (10)\n', '==== 5 passed in 0.1s ====\n      Tests  10 passed (10)\n'],
    ['no summary', 'all good', 'all good'],
  ];
  for (const [name, before, after] of green) {
    const baseline = recOf(before, true, { tree: 'tree-base' });
    const run = recOf(after, true, { by: 'fixer' });
    assert.equal(run.outcome, 'passed', name);
    // Shown as a run that passed…
    assert.equal(judgeSuite(run, baseline).state, 'passed', name);
    // …but never enough to skip the final check.
    assert.equal(provesWholeSuite(run, baseline), false, name);
  }
  // The allowlist: the same old failure is known, and a green run as big as the starting commit's
  // stands for the whole suite.
  const allowed: Array<[string, string, string]> = [
    ['pytest', PYTEST, '==== 960 passed in 4.1s ===='],
    ['jest', runnerOutput('jest'), 'Tests:       5 passed, 5 total'],
    ['vitest', runnerOutput('vitest'), '      Tests  5 passed (5)'],
  ];
  for (const [name, old, pass] of allowed) {
    const baseline = recOf(old, false, { tree: 'tree-base' });
    assert.equal(baseline.runner, name);
    assert.equal(judgeSuite(recOf(old, false, { by: 'fixer' }), baseline).state, 'known-failures', name);
    assert.equal(provesWholeSuite(recOf(pass, true, { by: 'fixer' }), recOf(pass, true, { tree: 'tree-base' })), true, name);
    // A different runner on either side: nothing to compare.
    assert.equal(provesWholeSuite(recOf(pass, true, { by: 'fixer' }), recOf(runnerOutput('go-green'), true, { tree: 'tree-base' })), false, name);
  }
});

test('review of round 2: a skipped or deleted go test, a go test that exits next to an old failure, and a test name in two same-named files', () => {
  // 1. go prints no pass count: a skipped or deleted test leaves the output as green as before.
  for (const after of ['go-skipped', 'go-deleted']) {
    assert.equal(provesWholeSuite(recOf(runnerOutput(after), true, { by: 'fixer' }), recOf(runnerOutput('go-green'), true, { tree: 'tree-base' })), false, after);
  }
  // 2. TestB's log.Fatal ends package b's binary; only TestA, which failed before, is named.
  const fatal = judgeSuite(recOf(runnerOutput('go-fatal'), false, { by: 'fixer' }), recOf(runnerOutput('go-old'), false, { tree: 'tree-base' }));
  assert.equal(fatal.state, 'unknown');
  assert.equal(reusableEvidence([recOf(runnerOutput('go-fatal'), false, { by: 'fixer' })], 'tree-a', 'python -m pytest', recOf(runnerOutput('go-old'), false, { tree: 'tree-base' })), null);
  // 3. test/unit/index.test.mjs › works fixed, test/e2e/index.test.mjs › works broken.
  const moved = judgeSuite(recOf(runnerOutput('node-tap-moved'), false, { by: 'fixer' }), recOf(runnerOutput('node-tap-old'), false, { tree: 'tree-base' }));
  assert.equal(moved.state, 'unknown');
  // (And cargo: tests/a.rs's `basic` fixed, tests/b.rs's broken.)
  assert.equal(judgeSuite(recOf(runnerOutput('cargo-moved'), false, { by: 'fixer' }), recOf(runnerOutput('cargo-old'), false, { tree: 'tree-base' })).state, 'unknown');
});

test('jest: a failure printed before any file header has no file, so the list is not complete', () => {
  const p = parseTestOutput('  ● sum › adds\nTests:       1 failed, 2 skipped, 10 passed, 13 total')!;
  assert.deepEqual(p.failing, ['sum › adds']);
  assert.equal(p.complete, false, 'the same name in another file would look the same');
  assert.equal(parseTestOutput('FAIL ./a.test.js\n  ● sum › adds\nTests:       1 failed, 10 passed, 11 total')!.complete, true);
});

test('a review relying on a green run Orchez can’t read in full is told what it can’t see', () => {
  const go = recOf(runnerOutput('go-green'), true, { by: 'fixer', command: 'go test ./...' });
  const text = evidenceBriefing('go test ./...', { record: go, verdict: judgeSuite(go, null) }, (id) => id, 'reviewing');
  assert.match(text, /can’t tell from this runner’s output whether a test was skipped or removed/);
  const py = recOf('==== 3 passed in 0.1s ====', true, { by: 'fixer' });
  assert.doesNotMatch(evidenceBriefing('python -m pytest', { record: py, verdict: judgeSuite(py, null) }, (id) => id, 'reviewing'), /skipped or removed/);
});

test('pnpm -r with the workspace root too ("Scope: all N workspace projects") is read like any other pnpm -r', () => {
  const out = runnerOutput('pnpm-r').replace(/^Scope: \d+ of \d+ workspace projects/m, 'Scope: all 6 workspace projects');
  assert.match(out, /^Scope: all 6 workspace projects/m);
  const p = parseTestOutput(out)!;
  assert.equal(p.counts.passed, 471 + 25 + 37 + 34 + 38);
  assert.equal(p.complete, false);
});
