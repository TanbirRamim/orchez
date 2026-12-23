import { test } from 'node:test';
import assert from 'node:assert/strict';
import { amberNotes, doneNote, parseConcerns, runReport } from '../src/index.ts';
import { setup } from './helpers.ts';
import { Team, project } from './s0b-helpers.ts';

// Notes by level: only blocking and worth-a-look ones make a run amber. All 9 S0 benchmark runs
// ended amber, mostly on checks' honest context (no Sphinx, an old mypy error, a pytest warning).


test('parseConcerns: plain strings are worth a look; levels are read leniently; a serious "info" is not folded away', () => {
  assert.deepEqual(
    parseConcerns([
      'Arguments subclasses now show under Arguments.',
      { text: 'I did not build the docs (no Sphinx here).', level: 'info' },
      { text: 'A deprecated argument without help shows no (DEPRECATED).', level: 'Blocking' },
      { concern: 'mypy has one error outside the change.', severity: 'FYI' },
      { text: 'get_type_hints(Progress.__enter__) now raises NameError.', level: 'info' },
      { text: 'Something odd.', level: 'medium' },
      { level: 'info' },
    ]),
    [
      { text: 'Arguments subclasses now show under Arguments.', level: 'worth-a-look' },
      { text: 'I did not build the docs (no Sphinx here).', level: 'info' },
      { text: 'A deprecated argument without help shows no (DEPRECATED).', level: 'blocking' },
      { text: 'mypy has one error outside the change.', level: 'info' },
      { text: 'get_type_hints(Progress.__enter__) now raises NameError.', level: 'worth-a-look' },
      { text: 'Something odd.', level: 'worth-a-look' },
    ],
  );
  // Real failures in other words are not folded away either (review findings); context stays info.
  const said = (text: string, level = 'info') => parseConcerns([{ text, level }])[0].level;
  for (const text of ['The new tests fail on Python 3.8.', 'KeyError on empty input.', 'The label is missing without help.', 'Edge case X does not work.', 'mypy reports 3 new errors.', 'ValueError when count is 0.']) {
    assert.equal(said(text, 'low'), 'worth-a-look', text);
  }
  for (const text of ['mypy has one error outside the change.', 'Sphinx is not installed, so the docs were not built.', 'pytest prints a deprecation warning on 3.14.']) assert.equal(said(text), 'info', text);
});

test('a run whose only notes are info is green, with them folded away; worth-a-look and blocking ones make it amber', async () => {
  const cases: [Record<string, unknown>, number, RegExp][] = [
    [{ concerns: [{ text: 'I did not build the docs.', level: 'info' }, { text: 'mypy has one error outside the change.', level: 'info' }] }, 0, /the checks ran the work or opened the page; 2 notes for information\./],
    [{ concerns: [{ text: 'I did not build the docs.', level: 'info' }, { text: 'An argument subclass may now show twice.', level: 'worth-a-look' }] }, 1, /with 1 note to read before you rely on it \(and 1 for information\)\./],
    [{ concerns: [{ text: 'The label is missing without help.', level: 'blocking' }] }, 1, /with 1 note to read before you rely on it, 1 of them blocking\./],
  ];
  for (const [review, amber, note] of cases) {
    const agent = new Team(review);
    const t = setup({ extra: [agent] });
    const p = await project();
    try {
      const run = await t.engine.createRun({ task: 'Make the app greet with hello.', providerId: 'team', project: p.dir });
      await t.engine.start(run.id);
      await t.engine.waitForLoop(run.id);
      const done = t.store.getRun(run.id)!;
      const report = runReport(t.store, run.id);
      assert.equal(done.notes, amber, JSON.stringify(report.notes));
      assert.equal(amberNotes(report.notes).length, amber);
      assert.match(done.statusNote ?? '', note);
    } finally {
      await t.cleanup();
      p.done();
    }
  }
});

test('never folded away: an unmet criterion is blocking, an unconfirmed one and a test that can’t fail are worth a look, and an info concern naming an open criterion is too', async () => {
  const t = setup();
  try {
    const run = await t.engine.createRun({ task: 'make a thing', providerId: 'mock', teamSize: 2 });
    await t.engine.start(run.id);
    await t.engine.waitForLoop(run.id);
    t.store.updateRun(run.id, {
      acceptance: [
        { id: 'A1', text: 'Arguments show help' },
        { id: 'A2', text: 'A deprecated argument without help shows (DEPRECATED)' },
        { id: 'A3', text: 'The docs say so' },
      ],
    });
    const reviewer = t.store.getAgents(run.id).find((a) => a.id !== t.store.getTask(run.id, 'T1')!.assignee)!.id;
    t.store.addEvent(
      run.id,
      'turn.end',
      {
        kind: 'review',
        status: 'done',
        verdict: 'approve',
        summary: 'ok',
        verified: { method: 'executed', how: 'ran it', stated: true },
        acceptance: [
          { id: 'A1', met: true, evidence: 'saw it' },
          { id: 'A2', met: false, evidence: 'no row without help' },
        ],
        concerns: [
          { text: 'A3 could not be checked: the docs were not built.', level: 'info' },
          { text: 'pytest prints a deprecation warning on 3.14.', level: 'info' },
        ],
      },
      { agentId: reviewer, taskId: 'T1' },
    );
    // The new tests pass on the starting code too: they can't tell the change from no change.
    t.store.addEvent(run.id, 'tests.proof', { files: ['tests/test_help.py'], commit: 'c', counts: { passed: 2, failed: 0, errors: 0, skipped: 0 }, failing: [], ms: 1, at: 1 }, { taskId: 'T1' });
    const report = runReport(t.store, run.id);
    const level = (re: RegExp) => report.notes.find((n) => re.test(n.text))?.level;
    assert.equal(level(/^A2 is not met/), 'blocking');
    assert.equal(level(/^No check confirmed A3/), 'worth-a-look');
    assert.equal(level(/^A3 could not be checked/), 'worth-a-look', 'an info concern about an open criterion is not folded away');
    assert.equal(level(/deprecation warning/), 'info');
    assert.equal(report.notes.find((n) => n.kind === 'proof')?.level, 'worth-a-look', 'a test that can\'t fail is never folded away');
    // Blocking first.
    assert.equal(amberNotes(report.notes)[0].level, 'blocking');
    assert.match(doneNote({ ...report, tested: true }), /1 of them blocking \(and 1 for information\)/);
  } finally {
    await t.cleanup();
  }
});

test('the second look at the end: a tool’s cache left in the change is worth a look, a new binary file is for information', async () => {
  const t = setup();
  try {
    const run = await t.engine.createRun({ task: 'make a thing', providerId: 'mock', teamSize: 2 });
    t.store.addEvent(run.id, 'hygiene.checked', {
      tree: 't',
      findings: [
        { kind: 'stray-file', file: 'Grammar3.8.20.final.0.pickle', line: null, text: '`Grammar3.8.20.final.0.pickle` is a cache a tool wrote (Black’s grammar cache), not part of the work: delete it from the change.' },
        { kind: 'binary-file', file: 'docs/logo.png', line: null, text: '`docs/logo.png` is a new binary file in the change.' },
        { file: 'a.py', line: 1, text: 'a.py:1 imports `sys` but never uses it.' },
      ],
    });
    const notes = runReport(t.store, run.id, { finalTree: 't' }).notes.filter((n) => n.kind === 'hygiene');
    assert.deepEqual(
      notes.map((n) => [n.level, n.text.slice(0, 30)]),
      [
        ['worth-a-look', '`Grammar3.8.20.final.0.pickle`'],
        ['info', '`docs/logo.png` is a new binar'],
        ['worth-a-look', 'a.py:1 imports `sys` but never'],
      ],
      'an image the job asked for can’t be cleared by the team, so it doesn’t make the run amber; an older event without a kind stays worth a look',
    );
  } finally {
    await t.cleanup();
  }
});

test('the second look at the end: Python imports it couldn’t check or read are a note for information', async () => {
  const t = setup();
  try {
    const run = await t.engine.createRun({ task: 'make a thing', providerId: 'mock', teamSize: 2 });
    const hygieneNotes = () => runReport(t.store, run.id, { finalTree: 't' }).notes.filter((n) => n.kind === 'hygiene');
    t.store.addEvent(run.id, 'hygiene.checked', { tree: 't', findings: [], importsChecked: false, importsUnread: [] });
    assert.deepEqual(hygieneNotes().map((n) => [n.level, n.text]), [['info', 'Orchez couldn’t check Python imports in the final code (Python 3.8 or newer is missing here, or it failed).']]);
    t.store.addEvent(run.id, 'hygiene.checked', { tree: 't', findings: [], importsChecked: true, importsUnread: ['a.py', 'b.py'] });
    assert.deepEqual(hygieneNotes().map((n) => [n.level, n.text]), [['info', 'Orchez couldn’t read the imports in 2 Python files of the final code (a.py, b.py).']]);
    t.store.addEvent(run.id, 'hygiene.checked', { tree: 't', findings: [], importsChecked: true, importsUnread: [] });
    assert.deepEqual(hygieneNotes(), []);
    t.store.addEvent(run.id, 'hygiene.checked', { tree: 't', findings: [], patternsChecked: false });
    assert.deepEqual(hygieneNotes().map((n) => [n.level, n.text]), [['info', 'Orchez couldn’t look for files in the final code still on a pattern the change removed (git failed, or its output was too large).']]);
    t.store.addEvent(run.id, 'hygiene.checked', { tree: 't', findings: [], strayChecked: false });
    assert.deepEqual(hygieneNotes().map((n) => [n.level, n.text]), [['info', 'Orchez couldn’t tell whether the final code adds binary files (git’s list of them failed).']]);
    // The look failed before it could say anything: one note, imports included.
    t.store.addEvent(run.id, 'hygiene.checked', { tree: 't', findings: [], patternsChecked: false, strayChecked: false });
    assert.deepEqual(hygieneNotes().map((n) => [n.level, n.text]), [['info', 'Orchez couldn’t run its second look at the final code, so unused or doubled imports, files still on a pattern the change removed, and new caches or binary files went unchecked.']]);
    // Older events say nothing about imports.
    t.store.addEvent(run.id, 'hygiene.checked', { tree: 't', findings: [] });
    assert.deepEqual(hygieneNotes(), []);
  } finally {
    await t.cleanup();
  }
});

test('an older run’s plain-string concerns still count as worth a look', async () => {
  const t = setup();
  try {
    const run = await t.engine.createRun({ task: 'make a thing', providerId: 'mock', teamSize: 2 });
    await t.engine.start(run.id);
    await t.engine.waitForLoop(run.id);
    const reviewer = t.store.getAgents(run.id).find((a) => a.id !== t.store.getTask(run.id, 'T1')!.assignee)!.id;
    t.store.addEvent(run.id, 'turn.end', { kind: 'review', status: 'done', verdict: 'approve', summary: 'ok', verified: { method: 'executed', how: 'ran', stated: true }, concerns: ['At width 1 a wide character becomes a space.'] }, { agentId: reviewer, taskId: 'T1' });
    const report = runReport(t.store, run.id);
    assert.deepEqual(report.notes.filter((n) => n.kind === 'concern').map((n) => n.level), ['worth-a-look']);
  } finally {
    await t.cleanup();
  }
});

test('new test failures are blocking unless every one is a test Orchez saw flake', async () => {
  const t = setup();
  try {
    const run = await t.engine.createRun({ task: 'make a thing', providerId: 'mock', teamSize: 2 });
    await t.engine.start(run.id);
    await t.engine.waitForLoop(run.id);
    t.store.updateRun(run.id, { project: { root: '/p', name: 'p', subdir: null, base: 'abc1234def', branch: 'main', testCommand: 'python3 -m pytest', envs: [], submodules: [], handback: null } });
    const rec = (tree: string, failing: string[]) => ({ command: 'python3 -m pytest', tree, commit: 'c', by: 'orchez', taskId: null, outcome: failing.length ? 'failed' : 'passed', counts: { passed: 9, failed: failing.length, errors: 0, skipped: 0 }, failing, complete: true, at: Date.now() });
    t.store.addEvent(run.id, 'suite.baseline', rec('t0', []));
    t.store.addEvent(run.id, 'suite.run', rec('t1', ['tests/test_pager.py::test_a']));
    const level = () => runReport(t.store, run.id, { finalTree: 't1' }).notes.find((n) => n.kind === 'new-failures')?.level;
    assert.equal(level(), 'blocking');
    // The same code passed on another run: the failure is flaky, still worth a look.
    t.store.addEvent(run.id, 'suite.run', rec('t1', []));
    t.store.addEvent(run.id, 'suite.run', rec('t1', ['tests/test_pager.py::test_a']));
    const notes = runReport(t.store, run.id, { finalTree: 't1' }).notes;
    assert.equal(notes.find((n) => n.kind === 'new-failures')?.level, 'worth-a-look');
    assert.equal(notes.find((n) => n.kind === 'flaky')?.level, 'worth-a-look');
  } finally {
    await t.cleanup();
  }
});
