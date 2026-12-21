import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ClaudeCliProvider } from '../src/index.ts';
import { setup } from './helpers.ts';

// The fixes that came out of the quality benchmark (benchmark/quality/RESULTS.md).

const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test('no lost work: a maker that leaves `sleep 9999` running still hands its work over', async () => {
  const pidDir = mkdtempSync(join(tmpdir(), 'oz-linger-'));
  process.env.FAKE_CLAUDE_MODE = 'linger';
  process.env.FAKE_CLAUDE_PIDS = join(pidDir, 'pids.json');
  // A turn limit far longer than the test: the turn has to end because the agent answered.
  const t = setup({ extra: [new ClaudeCliProvider(FAKE, 120_000, () => false, 200)] });
  try {
    const run = await t.engine.createRun({ task: 'write hello.txt', providerId: 'claude-cli', teamSize: 2, settings: { maxTurns: 3 } });
    const started = Date.now();
    await t.engine.start(run.id);
    await t.engine.waitForLoop(run.id);
    assert.ok(Date.now() - started < 30_000, `took ${Date.now() - started} ms`);
    const events = t.store.eventsAfter(run.id, 0, 9999);
    assert.equal(events.filter((e) => e.type === 'turn.error').length, 0, 'no turn was lost');
    const first = events.find((e) => e.type === 'turn.end')!;
    assert.equal(first.data.status, 'done');
    assert.ok(events.some((e) => e.type === 'git.merged'), 'the work was merged');
    assert.ok(existsSync(join(t.store.getRun(run.id)!.workspace, 'main', 'hello.txt')));
    const pids = JSON.parse(readFileSync(join(pidDir, 'pids.json'), 'utf8')) as number[];
    const t0 = Date.now();
    while (pids.some(alive) && Date.now() - t0 < 5000) await new Promise((r) => setTimeout(r, 50));
    for (const pid of pids) assert.ok(!alive(pid), `the leftover sleep ${pid} still runs`);
  } finally {
    delete process.env.FAKE_CLAUDE_MODE;
    delete process.env.FAKE_CLAUDE_PIDS;
    await t.cleanup();
    rmSync(pidDir, { recursive: true, force: true });
  }
});
