import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup } from '../../../packages/core/test/helpers.ts';
import { followLog, printSummary } from '../src/live.ts';
import { createUi, type OutStream } from '../src/ui.ts';

class Sink implements OutStream {
  data = '';
  isTTY = false;
  columns = 100;
  write(s: string) {
    this.data += s;
    return true;
  }
}

test('regression: the summary takes "tested" from the run, so a run finished before 0.2 is not called untested', async () => {
  const t = setup();
  try {
    const run = await t.engine.createRun({ task: 'make a thing', providerId: 'mock', teamSize: 2 });
    await t.engine.start(run.id);
    await t.engine.waitForLoop(run.id);
    const summary = () => {
      const out = new Sink();
      printSummary({ ui: createUi({ stdout: out, stderr: new Sink(), env: {}, platform: 'linux' }), engine: t.engine }, t.store.getRun(run.id)!, { elapsedMs: null });
      return out.data;
    };
    // The demo reads only: done, not tested.
    assert.equal(t.store.getRun(run.id)!.tested, false);
    assert.match(summary(), /! Done, not tested/);
    assert.match(summary(), /Not run or opened/);
    // An older database has no flag and no record of how checks were done: plain Done, as in the app.
    t.store.updateRun(run.id, { tested: null });
    const old = summary();
    assert.match(old, /✓ Done/);
    assert.doesNotMatch(old, /not tested|Not run or opened/);
  } finally {
    await t.cleanup();
  }
});

test('a run done with notes is "Done, with notes", lists each note, and says what already failed before the run', async () => {
  const t = setup();
  try {
    const run = await t.engine.createRun({ task: 'make a thing', providerId: 'mock', teamSize: 2 });
    await t.engine.start(run.id);
    await t.engine.waitForLoop(run.id);
    const reviewer = t.store.getAgents(run.id).find((a) => a.id !== t.store.getTask(run.id, 'T1')!.assignee)!.id;
    t.store.addEvent(run.id, 'turn.end', { kind: 'review', status: 'done', verdict: 'approve', summary: 'ok', verified: { method: 'executed', how: 'Ran the tests.', stated: true }, concerns: ['At width 1 a wide character becomes a space.'] }, { agentId: reviewer, taskId: 'T1' });
    // Say the run worked in a project whose suite had one failing test before it started.
    t.store.updateRun(run.id, { tested: true, notes: 1, project: { root: '/p', name: 'p', subdir: null, base: 'abc1234def', branch: 'main', testCommand: 'python3 -m pytest', envs: [], submodules: [], handback: null } });
    t.store.addEvent(run.id, 'suite.baseline', { command: 'python3 -m pytest', tree: 't0', commit: 'abc1234def', by: 'orchez', taskId: null, outcome: 'failed', counts: { passed: 9, failed: 1, errors: 0, skipped: 0 }, failing: ['tests/test_app.py::test_old'], complete: true, at: 1 });
    const summary = (platform: NodeJS.Platform) => {
      const out = new Sink();
      printSummary({ ui: createUi({ stdout: out, stderr: new Sink(), env: {}, platform }), engine: t.engine }, t.store.getRun(run.id)!, { elapsedMs: null });
      return out.data;
    };
    const text = summary('linux');
    assert.match(text, /! Done, with notes/);
    assert.match(text, /Notes\n {2}! T1 {2}At width 1 a wide character becomes a space\. · .+, while approving/);
    assert.match(text, /Tests {2}`python3 -m pytest`: already failing before this run: 1 \(tests\/test_app\.py::test_old\)/);
    // A Windows console without Unicode gets the same notes in ASCII.
    assert.match(summary('win32'), /Notes\n {2}! T1 {2}At width 1 a wide character becomes a space\. - .+, while approving/);
  } finally {
    await t.cleanup();
  }
});

test('the summary ticks off the acceptance criteria, names the prepared toolchains, and says where each note comes from', async () => {
  const t = setup();
  try {
    const run = await t.engine.createRun({ task: 'make a thing', providerId: 'mock', teamSize: 2 });
    await t.engine.start(run.id);
    await t.engine.waitForLoop(run.id);
    const reviewer = t.store.getAgents(run.id).find((a) => a.id !== t.store.getTask(run.id, 'T1')!.assignee)!;
    t.store.updateRun(run.id, {
      tested: true,
      notes: 3,
      acceptance: [
        { id: 'A1', text: 'Arguments show their help text' },
        { id: 'A2', text: 'A deprecated argument without help still shows (DEPRECATED)' },
        { id: 'A3', text: 'The docs say arguments can have help' },
      ],
    });
    t.store.addEvent(
      run.id,
      'turn.end',
      {
        kind: 'review',
        status: 'done',
        verdict: 'approve',
        summary: 'ok',
        verified: { method: 'executed', how: 'Ran it.', stated: true },
        acceptance: [
          { id: 'A1', met: true, evidence: 'cli --help lists it' },
          { id: 'A2', met: false, evidence: 'no row without help' },
        ],
      },
      { agentId: reviewer.id, taskId: 'T1' },
    );
    t.store.addEvent(run.id, 'toolchain.ready', { bin: '/c/bin', readPaths: ['/c'], pythons: [{ version: '3.8', packages: true }, { version: '3.9', packages: true }, { version: '3.10', packages: true }], tools: ['mypy'], srcLayout: false, notes: ['Python 3.14 couldn’t be installed: offline'], ms: 1 });
    const tree = t.store.eventsOfType(run.id, 'run.status').filter((e) => e.data.status === 'done').at(-1)!.data.tree;
    t.store.addEvent(run.id, 'hygiene.checked', { tree, findings: [{ kind: 'unused-import', file: 'a.py', line: 1, text: 'a.py:1 imports `sys` but never uses it.' }] });
    const out = new Sink();
    printSummary({ ui: createUi({ stdout: out, stderr: new Sink(), env: {}, platform: 'linux' }), engine: t.engine }, t.store.getRun(run.id)!, { elapsedMs: null });
    assert.match(out.data, /Done when\n {2}✓ A1 {2}Arguments show their help text · met, .+: cli --help lists it\n {2}! A2 {2}A deprecated argument without help still shows \(DEPRECATED\) · not met, .+: no row without help\n {2}○ A3 {2}The docs say arguments can have help · no check confirmed it/);
    assert.match(out.data, /Tools {2}Python 3\.8–3\.10 with the project's dependencies and pytest; mypy\n {10}Python 3\.14 couldn’t be installed: offline/);
    assert.match(out.data, /a\.py:1 imports `sys` but never uses it\. · Orchez, from the diff/);
    assert.doesNotMatch(out.data, /A2 is not met/, 'an unmet criterion is listed once');
  } finally {
    await t.cleanup();
  }
});

test('info notes are folded into one line (shown with --verbose); blocking ones say so; a run with only info notes is not amber', async () => {
  const t = setup();
  try {
    const run = await t.engine.createRun({ task: 'make a thing', providerId: 'mock', teamSize: 2 });
    await t.engine.start(run.id);
    await t.engine.waitForLoop(run.id);
    const reviewer = t.store.getAgents(run.id).find((a) => a.id !== t.store.getTask(run.id, 'T1')!.assignee)!.id;
    const concerns = [
      { text: 'I did not build the docs (no Sphinx here).', level: 'info' },
      { text: 'mypy has one error outside the change.', level: 'info' },
    ];
    t.store.addEvent(run.id, 'turn.end', { kind: 'review', status: 'done', verdict: 'approve', summary: 'ok', verified: { method: 'executed', how: 'Ran the tests.', stated: true }, concerns }, { agentId: reviewer, taskId: 'T1' });
    t.store.updateRun(run.id, { tested: true, notes: 0 });
    const summary = (verbose = false) => {
      const out = new Sink();
      printSummary({ ui: createUi({ stdout: out, stderr: new Sink(), env: {}, platform: 'linux' }), engine: t.engine }, t.store.getRun(run.id)!, { elapsedMs: null, verbose });
      return out.data;
    };
    const quiet = summary();
    assert.doesNotMatch(quiet, /Done, with notes|\nNotes\n|I did not build the docs/);
    assert.match(quiet, new RegExp(`○ 2 notes for information, folded away: \`orchez log ${run.id} --verbose\` shows them`));
    const loud = summary(true);
    assert.match(loud, /For information\n {2}○ T1 {2}I did not build the docs \(no Sphinx here\)\. · .+, while approving\n {2}○ T1 {2}mypy has one error outside the change\./);
    // The command the hint names shows them: `log --verbose` of a finished run ends with the summary.
    const logged = new Sink();
    await followLog({ ui: createUi({ stdout: logged, stderr: new Sink(), env: {}, platform: 'linux' }), engine: t.engine }, run.id, { verbose: true, json: false, follow: false });
    assert.match(logged.data, /For information\n {2}○ T1 {2}I did not build the docs/);
    const plain = new Sink();
    await followLog({ ui: createUi({ stdout: plain, stderr: new Sink(), env: {}, platform: 'linux' }), engine: t.engine }, run.id, { verbose: false, json: false, follow: false });
    assert.doesNotMatch(plain.data, /For information|notes for information/, 'a plain log is just the feed, as before');

    // A blocking concern is amber, listed first, and says it blocks.
    t.store.addEvent(run.id, 'turn.end', { kind: 'review', status: 'done', verdict: 'approve', summary: 'ok', verified: { method: 'executed', how: 'Ran the tests.', stated: true }, concerns: [...concerns, { text: 'An edge case still fails.', level: 'worth-a-look' }, { text: 'The label is missing without help.', level: 'blocking' }] }, { agentId: reviewer, taskId: 'T1' });
    t.store.updateRun(run.id, { notes: 2 });
    const amber = summary();
    assert.match(amber, /! Done, with notes/);
    assert.match(amber, /Notes\n {2}! T1 {2}Blocking: The label is missing without help\. · .+\n {2}! T1 {2}An edge case still fails\./);
    assert.match(amber, /○ 2 notes for information, folded away/);
  } finally {
    await t.cleanup();
  }
});

test('the summary shows what a reviewer or checker wrote beside an approval, as a remark', async () => {
  const t = setup();
  try {
    const run = await t.engine.createRun({ task: 'make a thing', providerId: 'mock', teamSize: 2 });
    await t.engine.start(run.id);
    await t.engine.waitForLoop(run.id);
    const task = t.store.getTasks(run.id)[0];
    const by = t.store.getAgents(run.id)[0];
    t.store.addEvent(run.id, 'turn.end', { kind: 'review', status: 'done', verdict: 'approve', summary: 'Looked.', remark: 'The footer is \u001b[31mtight\u001b[0m on narrow screens.\u0007' }, { agentId: by.id, taskId: task.id });
    const out = new Sink();
    printSummary({ ui: createUi({ stdout: out, stderr: new Sink(), env: {}, platform: 'linux' }), engine: t.engine }, t.store.getRun(run.id)!, { elapsedMs: null });
    assert.match(out.data, /Remarks\n/);
    // the agent's own colours and control characters don't reach the terminal
    assert.match(out.data, new RegExp(`${by.name} on ${task.id}: The footer is tight on narrow screens\\.\n`));
  } finally {
    await t.cleanup();
  }
});
