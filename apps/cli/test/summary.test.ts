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
