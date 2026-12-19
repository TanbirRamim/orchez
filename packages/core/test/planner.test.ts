import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MockProvider, normalizePlan, planTeam, type Provider } from '../src/index.ts';

test('mock planner returns a valid team of the requested size', async () => {
  const { plan, warnings, fallback } = await planTeam(new MockProvider(), 'make a tic-tac-toe', { teamSize: 4 });
  assert.equal(fallback, false);
  assert.equal(plan.agents.length, 4);
  assert.deepEqual(warnings, []);
  assert.ok(plan.tasks.every((t) => plan.agents.some((a) => a.id === t.assignee)));
});

test('normalizePlan repairs ids, owners, self-review and bad dependencies', () => {
  const { plan, warnings } = normalizePlan(
    {
      agents: [{ name: 'Game Engine' }, { id: 'Game Engine', name: 'Engine 2' }, { name: 'QA', reviewCriteria: ['works'] }],
      tasks: [
        { title: 'Build', assignee: 'game engine', reviewer: 'game-engine', dependsOn: [1, 5] },
        { title: 'Test', assignee: 'nobody', reviewer: 'qa', dependsOn: [1] },
        { title: '' },
      ],
    },
    'job',
  );
  assert.deepEqual(plan.agents.map((a) => a.id), ['game-engine', 'game-engine-2', 'qa']);
  assert.equal(plan.tasks.length, 2);
  assert.equal(plan.tasks[0].reviewer, null);
  assert.deepEqual(plan.tasks[0].dependsOn, []);
  assert.deepEqual(plan.tasks[1].dependsOn, [1]);
  assert.ok(warnings.some((w) => w.includes('own author')));
  assert.ok(warnings.some((w) => w.includes('no valid owner')));
});

test('falls back to a simple team when the model answers garbage twice', async () => {
  let calls = 0;
  const bad: Provider = {
    id: 'bad', label: 'bad', kind: 'chat', billing: 'none', defaultModel: null,
    available: async () => ({ ok: true, detail: '' }),
    run: async () => { calls++; return { text: 'I am not JSON' }; },
  };
  const res = await planTeam(bad, 'write a poem');
  assert.equal(calls, 2);
  assert.equal(res.fallback, true);
  assert.equal(res.plan.agents.length, 2);
});
