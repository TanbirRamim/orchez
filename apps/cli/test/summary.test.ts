import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup } from '../../../packages/core/test/helpers.ts';
import { printSummary } from '../src/live.ts';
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
