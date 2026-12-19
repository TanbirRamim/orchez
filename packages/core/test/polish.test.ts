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
