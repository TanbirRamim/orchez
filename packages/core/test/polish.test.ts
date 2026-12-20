import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizePlan, parseFileBlocks, type Provider } from '../src/index.ts';
import { setup } from './helpers.ts';

test('a file whose content mentions </file> is written whole', () => {
  const files = parseFileBlocks(
    'Here you go.\n<file path="doc.md">\nUse the `</file>` tag to close.\nSecond line.\n</file>\n<file path="b.txt">\nB\n</file><report>{"status":"done","summary":"s"}</report>',
  );
  assert.deepEqual(files, [
    { path: 'doc.md', content: 'Use the `</file>` tag to close.\nSecond line.\n' },
    { path: 'b.txt', content: 'B\n' },
  ]);
  // an unterminated block is not guessed at
  assert.deepEqual(parseFileBlocks('<file path="x">\nhalf'), []);
});

test('planner dependencies keep pointing at the right task when an untitled task is dropped', () => {
  const { plan } = normalizePlan(
    {
      agents: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }],
      tasks: [
        { title: '', assignee: 'a' },
        { title: 'Build', assignee: 'a' },
        { title: 'Test', assignee: 'b', dependsOn: [2] },
        { title: 'Ship', assignee: 'b', dependsOn: [1, 3] },
      ],
    },
    'g',
  );
  assert.deepEqual(
    plan.tasks.map((t) => [t.title, t.dependsOn ?? []]),
    [
      ['Build', []],
      ['Test', [1]],
      ['Ship', [2]],
    ],
  );
});

test('the user cannot put a task in Working by hand, or in review without a reviewer', async () => {
  const t = setup({ mock: { strictReview: false } });
  try {
    const run = await t.engine.createRun({ task: 'job', providerId: 'mock', teamSize: 2 });
    assert.throws(() => t.engine.updateTask(run.id, 'T1', { status: 'doing' }), /To do/);
    t.store.updateTask(run.id, 'T1', { reviewer: null });
    assert.throws(() => t.engine.updateTask(run.id, 'T1', { status: 'review' }), /reviewer/);
    assert.equal(t.store.getTask(run.id, 'T1')!.status, 'todo');
    // owners and reviewers must be on the team, and nobody reviews their own work
    assert.throws(() => t.engine.updateTask(run.id, 'T1', { assignee: 'ghost' }), /no agent "ghost"/i);
    assert.throws(() => t.engine.updateTask(run.id, 'T1', { reviewer: 'ghost' }), /no agent "ghost"/i);
    assert.throws(() => t.engine.updateTask(run.id, 'T1', { reviewer: t.store.getTask(run.id, 'T1')!.assignee }), /own work/);
    assert.throws(() => t.engine.addTask(run.id, { title: 'x', assignee: 'ghost' }), /no agent "ghost"/i);
    assert.equal(t.store.getTask(run.id, 'T1')!.assignee, 'builder');
    // with a reviewer it is fine
    const other = t.store.getAgents(run.id).find((a) => a.id !== t.store.getTask(run.id, 'T1')!.assignee)!;
    assert.equal(t.engine.updateTask(run.id, 'T1', { status: 'review', reviewer: other.id }).status, 'review');
  } finally {
    await t.cleanup();
  }
});

test('a task that runs out of fix rounds says how many reviews it had, not "0 fix rounds"', async () => {
  const p: Provider = {
    id: 'picky', label: 'picky', kind: 'chat', billing: 'none', defaultModel: null,
    available: async () => ({ ok: true, detail: '' }),
    run: async (req) => ({
      text: /Your turn: REVIEW/.test(req.prompt)
        ? '<report>{"status":"done","summary":"no","review":{"verdict":"changes","notes":"add a summary"}}</report>'
        : '<file path="x.txt">\nx\n</file><report>{"status":"done","summary":"built"}</report>',
    }),
  };
  const t = setup({ extra: [p] });
  try {
    const run = await t.engine.createRun({ task: 'job', providerId: 'mock', teamSize: 2, settings: { maxFixCycles: 0 } });
    t.store.updateRun(run.id, { providerId: 'picky' });
    await t.engine.start(run.id);
    const t1 = t.store.getTask(run.id, 'T1')!;
    assert.equal(t1.status, 'blocked');
    assert.doesNotMatch(t1.note ?? '', /after 0 /);
    assert.match(t1.note ?? '', /1 review/);
    assert.match(t1.note ?? '', /add a summary/);
  } finally {
    await t.cleanup();
  }
});

test('the mock demo never has an agent review its own task, so a first demo shows no warning', async () => {
  for (const teamSize of [2, 3, 4, 5]) {
    const t = setup();
    try {
      const run = await t.engine.createRun({ task: 'Make a small game', providerId: 'mock', teamSize });
      const warnings = t.store.eventsAfter(run.id, 0, 10_000).filter((e) => e.type === 'run.warning');
      assert.deepEqual(warnings.map((e) => e.data.message), [], `team of ${teamSize}`);
      for (const task of t.store.getTasks(run.id)) assert.notEqual(task.reviewer, task.assignee, `${task.id} in a team of ${teamSize}`);
      // and nobody's job card tells them to hand work to themselves
      for (const a of t.store.getAgents(run.id)) assert.doesNotMatch(a.prompt, new RegExp(`Tell ${a.name} when`), a.id);
    } finally {
      await t.cleanup();
    }
  }
});

test('a long job is titled at a word boundary with an ellipsis, never cut mid-word', async () => {
  const { cutAtWord } = await import('../src/index.ts');
  const t = setup({ mock: { failOnCalls: [1] } }); // planning fails, so the title stays the engine's own
  try {
    const goal = 'Build a timer app that lets me start, pause and resume a countdown from the keyboard';
    const run = await t.engine.createRun({ task: goal, providerId: 'mock' }).catch(() => null);
    const title = (run ?? t.store.listRuns()[0]).title;
    assert.equal(title, 'Build a timer app that lets me start, pause and resume a…');
    assert.ok(title.length <= 60);
  } finally {
    await t.cleanup();
  }
  assert.equal(cutAtWord('short', 60), 'short');
  assert.equal(cutAtWord('x'.repeat(80), 10), 'xxxxxxxxx…', 'one long word is cut, still with an ellipsis');
});

test('planning again reads as a sentence in the feed, not "Status: planning"', async () => {
  const { describeEvent } = await import('../src/index.ts');
  const d = describeEvent({ seq: 1, runId: 'r', type: 'run.status', data: { status: 'planning', note: 'Planning again' }, agentId: null, taskId: null, ts: 0 } as never);
  assert.equal(d?.text, 'Planning the team again');
});

test('a finish line does not repeat itself when the summary only restates it ("Finished T1: Finished T1.")', async () => {
  const { describeEvent } = await import('../src/index.ts');
  const ev = (data: Record<string, unknown>, taskId = 'T1') =>
    describeEvent({ seq: 1, runId: 'r', type: 'turn.end', data, agentId: 'a1', taskId, createdAt: 0 } as never, [{ id: 'a1', name: 'Builder' }]);
  assert.equal(ev({ kind: 'work', status: 'done', summary: 'Finished T1.' })?.text, 'Finished T1');
  assert.equal(ev({ kind: 'work', status: 'done', summary: 'finished t1' })?.text, 'Finished T1');
  assert.equal(ev({ kind: 'work', status: 'done', summary: 'Finished T1.', verified: { method: 'read' } })?.text, 'Finished T1 (read only)');
  assert.equal(ev({ kind: 'work', status: 'blocked', summary: 'Blocked on T1.' })?.text, 'Blocked on T1');
  assert.equal(ev({ kind: 'review', verdict: 'approve', summary: 'Approved T1.' })?.text, 'Approved T1');
  // a summary that says something more is kept
  assert.equal(ev({ kind: 'work', status: 'done', summary: 'Wrote work/T1.md.' })?.text, 'Finished T1: Wrote work/T1.md.');
  assert.equal(ev({ kind: 'work', status: 'done', summary: 'Finished T1 and added tests.' })?.text, 'Finished T1: Finished T1 and added tests.');
});

test('the demo team says what it did, not the same news twice in a row', async () => {
  const { describeEvent } = await import('../src/index.ts');
  const { setup } = await import('./helpers.ts');
  const t = setup();
  try {
    const run = await t.engine.createRun({ task: 'Write a short guide to tea.', providerId: 'mock', teamSize: 2 });
    await t.engine.start(run.id);
    const agents = t.store.getAgents(run.id);
    const lines = t.store
      .eventsAfter(run.id, 0, 9999)
      .map((e) => describeEvent(e, agents))
      .filter((d) => d && !d.minor)
      .map((d) => d!.text);
    for (const l of lines) assert.doesNotMatch(l, /^(Finished|Approved|Blocked on) (T\d+)\b.*: \1 \2\.?$/, `repeats itself: ${l}`);
    // the hand-off message adds something the finish line doesn't: who it's for or where the work is
    const handoffs = lines.filter((l) => /^to .*: T\d+ is ready/.test(l));
    assert.ok(handoffs.length > 0, 'the mock still hands work over');
    for (const l of handoffs) assert.doesNotMatch(l, /^to everyone: T\d+ is ready\.$/, `says nothing the finish line doesn't: ${l}`);
  } finally {
    await t.cleanup();
  }
});
