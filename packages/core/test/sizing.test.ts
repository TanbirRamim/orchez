import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PLANNER_MARKER, budgetNote, estimateTurns, moreTurns, preferredProvider, type Provider, type ProviderRequest } from '../src/index.ts';
import { normalizePlan } from '../src/planner.ts';
import { setup } from './helpers.ts';

test('estimateTurns: a task is one turn, a review one more, and about half the reviews ask for a fix', () => {
  assert.deepEqual(estimateTurns([]), { min: 0, likely: 0 });
  assert.deepEqual(estimateTurns([{ reviewer: null }]), { min: 1, likely: 1 });
  assert.deepEqual(estimateTurns([{ reviewer: 'r' }, { reviewer: 'r' }, { reviewer: 'r' }, { reviewer: null }]), { min: 7, likely: 11 });
  // done tasks cost nothing; one waiting for review needs only the review
  assert.deepEqual(estimateTurns([{ status: 'done', reviewer: 'r' }, { status: 'review', reviewer: 'r' }, { status: 'changes', reviewer: 'r' }]), { min: 3, likely: 5 });
  assert.match(budgetNote({ min: 7, likely: 9 }, 6)!, /needs at least 7 turns, but the budget is 6/);
  assert.match(budgetNote({ min: 5, likely: 9 }, 6)!, /about 9 turns if reviews ask for fixes; the budget is 6/);
  assert.equal(budgetNote({ min: 5, likely: 9 }, 24), null);
  assert.equal(moreTurns([{ reviewer: null }]), 4, 'at least 4');
  assert.equal(moreTurns([{ reviewer: 'r' }, { reviewer: 'r' }, { reviewer: 'r' }]), 10);
});

test('preferredProvider: a ready real AI, not experimental first; never the demo', () => {
  const p = (id: string, billing: string, ok: boolean, experimental = false) => ({ id, billing, experimental, availability: { ok } });
  assert.equal(preferredProvider([p('mock', 'none', true), p('codex-cli', 'subscription-cli', true, true), p('claude-cli', 'subscription-cli', true)])?.id, 'claude-cli');
  assert.equal(preferredProvider([p('mock', 'none', true), p('claude-cli', 'subscription-cli', false), p('codex-cli', 'subscription-cli', true, true)])?.id, 'codex-cli');
  assert.equal(preferredProvider([p('mock', 'none', true), p('claude-cli', 'subscription-cli', false)]), null);
});

test('the final check goes to whoever reviewed the work, not to whoever built it', () => {
  const { plan, warnings } = normalizePlan(
    {
      agents: [
        { id: 'food', name: 'Food Guide', role: 'r' },
        { id: 'route', name: 'Route Planner', role: 'r' },
        { id: 'reviewer', name: 'Trip Reviewer', role: 'r' },
      ],
      tasks: [
        { title: 'Plan the route', assignee: 'route', reviewer: 'reviewer' },
        { title: 'Pick the food', assignee: 'food', reviewer: 'reviewer' },
        { title: 'Final check', assignee: 'food', check: true, dependsOn: [1, 2] },
      ],
    },
    'a trip',
  );
  assert.equal(plan.tasks[2].assignee, 'reviewer');
  assert.ok(warnings.some((w) => /Gave "Final check" to Trip Reviewer, who reviews the work, instead of Food Guide/.test(w)));
  // a team with no reviews keeps its own final check, and a plan with only a final check is fine
  const solo = normalizePlan({ agents: [{ id: 'maker', name: 'Maker', role: 'r' }], tasks: [{ title: 'Write it', assignee: 'maker' }, { title: 'Final check', assignee: 'maker', check: true }] }, 'x');
  assert.equal(solo.plan.tasks[1].assignee, 'maker');
  assert.ok(!solo.warnings.some((w) => /Final check/.test(w)), solo.warnings.join('\n'));
  // the final check's own reviewer is not a reason to move it, and never ends up reviewing itself
  const own = normalizePlan(
    {
      agents: [
        { id: 'a', name: 'A', role: 'r' },
        { id: 'b', name: 'B', role: 'r' },
        { id: 'c', name: 'C', role: 'r' },
      ],
      tasks: [
        { title: 'Build', assignee: 'a', reviewer: 'b' },
        { title: 'Final check', assignee: 'c', reviewer: 'b', check: true },
      ],
    },
    'x',
  ).plan.tasks[1];
  assert.equal(own.assignee, 'b');
  assert.equal(own.reviewer, null);
  const pair = normalizePlan(
    { agents: [{ id: 'a', name: 'A', role: 'r' }, { id: 'b', name: 'B', role: 'r' }], tasks: [{ title: 'Do it', assignee: 'a' }, { title: 'Final check', assignee: 'b', check: true }] },
    'x',
  );
  assert.ok(!pair.warnings.some((w) => /nothing would be checked/.test(w)), 'a final check counts as checking');
});

/** A planner that returns a fixed plan and records the prompt it was given. */
class FixedPlan implements Provider {
  id = 'fixed';
  label = 'Fixed';
  kind = 'chat' as const;
  billing = 'none' as const;
  defaultModel = null;
  prompts: string[] = [];
  constructor(private tasks: object[]) {}
  async available() {
    return { ok: true, detail: '' };
  }
  async run(req: ProviderRequest) {
    if (!req.system.includes(PLANNER_MARKER)) return { text: '<report>{"status":"done","summary":"ok","review":{"verdict":"approve","notes":""}}</report>' };
    this.prompts.push(req.prompt);
    const agents = [
      { id: 'maker', name: 'Maker', role: 'Makes it.' },
      { id: 'checker', name: 'Checker', role: 'Checks it.' },
    ];
    return { text: JSON.stringify({ agents, tasks: this.tasks }) };
  }
}

test('the planner is asked for a small, parallel plan that fits the budget, and the draft says when it does not', async () => {
  const fixed = new FixedPlan([
    { title: 'Facts', assignee: 'maker', reviewer: 'checker' },
    { title: 'Intro', assignee: 'maker', reviewer: 'checker' },
    { title: 'Usage', assignee: 'maker', reviewer: 'checker' },
    { title: 'Final check', assignee: 'checker', check: true, dependsOn: [1, 2, 3] },
  ]);
  const t = setup({ extra: [fixed] });
  try {
    const run = await t.engine.createRun({ task: 'a one-page git cheat sheet', providerId: 'fixed', settings: { maxTurns: 6 } });
    const prompt = fixed.prompts[0];
    assert.match(prompt, /A single file, page or document needs 2 agents/);
    assert.match(prompt, /A single file, page or short document is one task plus the final check/);
    assert.match(prompt, /Name a reviewer only where a second look adds something/);
    assert.match(prompt, /tasks that can be done side by side must not wait for each other/);
    assert.match(prompt, /The run has a budget of 6 turns/);
    assert.doesNotMatch(prompt, /3 to 8 tasks|about 3 or 4 agents/);
    const draft = t.store.getRun(run.id)!;
    assert.equal(draft.status, 'draft');
    assert.match(draft.statusNote!, /This plan needs at least 7 turns, but the budget is 6/);
    const planned = t.store.eventsAfter(run.id, 0, 999).find((e) => e.type === 'run.planned')!;
    assert.deepEqual(planned.data.turns, { min: 7, likely: 11 });
    // raising the budget makes the note true again
    t.engine.updateSettings(run.id, { maxTurns: 10 }, { allowShell: false });
    assert.match(t.store.getRun(run.id)!.statusNote!, /about 11 turns if reviews ask for fixes; the budget is 10/);
    t.engine.updateSettings(run.id, { maxTurns: 24 }, { allowShell: false });
    assert.equal(t.store.getRun(run.id)!.statusNote, 'Review the team, then start the run.');
  } finally {
    await t.cleanup();
  }
});

test('an asked-for team size wins over the sizing advice', async () => {
  const fixed = new FixedPlan([{ title: 'Do it', assignee: 'maker' }]);
  const t = setup({ extra: [fixed] });
  try {
    await t.engine.createRun({ task: 'x', providerId: 'fixed', teamSize: 1 });
    assert.match(fixed.prompts[0], /Use about 1 agent; the person asked for that\./);
    assert.doesNotMatch(fixed.prompts[0], /Size the team to the job/);
  } finally {
    await t.cleanup();
  }
});

test('regression: Continue after the budget ran out adds what the open tasks need, not a silent second budget', async () => {
  const t = setup();
  try {
    const run = await t.engine.createRun({ task: 'x', providerId: 'mock', teamSize: 2, settings: { maxTurns: 2 } });
    await t.engine.start(run.id);
    await t.engine.waitForLoop(run.id);
    const stopped = t.store.getRun(run.id)!;
    assert.equal(stopped.status, 'stopped');
    assert.equal(stopped.turnsUsed, 2);
    const expected = moreTurns(t.store.getTasks(run.id));
    assert.ok(expected < 24, `the default continue adds what's needed (${expected}), not the old budget again`);
    t.engine.stop(run.id); // hold it: only check what Continue would set
    const p = t.engine.start(run.id);
    assert.equal(t.store.getRun(run.id)!.settings.maxTurns, 2 + expected);
    const ev = t.store.eventsAfter(run.id, 0, 9999).filter((e) => e.type === 'run.status').at(-1)!;
    assert.equal(ev.data.addedTurns, expected);
    assert.match(String(ev.data.note), new RegExp(`Continuing with ${expected} more turns \\(budget ${2 + expected}\\)`));
    await p;
    await t.engine.waitForLoop(run.id);
    // an exact number when the person gives one
    await t.engine.waitForLoop(run.id);
    t.store.updateRun(run.id, { status: 'stopped' });
    const before = t.store.getRun(run.id)!;
    const base = Math.max(before.turnsUsed, before.settings.maxTurns);
    const q = t.engine.start(run.id, { addTurns: 5 });
    assert.equal(t.store.getRun(run.id)!.settings.maxTurns, base + 5);
    await q;
    await t.engine.waitForLoop(run.id);
  } finally {
    await t.cleanup();
  }
});

test('more turns: checked by the engine itself, refused while running, and the budget stops at 1000', async () => {
  const t = setup({ mock: { latencyMs: 300 } });
  try {
    const run = await t.engine.createRun({ task: 'x', providerId: 'mock', teamSize: 2, settings: { maxTurns: 2 } });
    for (const bad of [0, -1, 1.5, Infinity, NaN, 1001]) assert.throws(() => t.engine.start(run.id, { addTurns: bad }), /whole number from 1 to 1000/, String(bad));
    assert.equal(t.store.getRun(run.id)!.status, 'draft');
    const p = t.engine.start(run.id);
    assert.throws(() => t.engine.start(run.id, { addTurns: 3 }), /already running/);
    t.engine.stop(run.id);
    await p;
    await t.engine.waitForLoop(run.id);
    // close to the cap: only what fits is added; at the cap, a clear refusal
    t.store.updateRun(run.id, { status: 'stopped', turnsUsed: 998, settings: { ...t.store.getRun(run.id)!.settings, maxTurns: 998 } });
    const q = t.engine.start(run.id, { addTurns: 50 });
    assert.equal(t.store.getRun(run.id)!.settings.maxTurns, 1000);
    const notes = t.store.eventsOfType(run.id, 'run.status').map((e) => String(e.data.note ?? ''));
    assert.ok(notes.some((n) => /Continuing with 2 more turns, all that fit under 1000 \(budget 1000\)/.test(n)), notes.join(' | '));
    t.engine.stop(run.id);
    await q;
    await t.engine.waitForLoop(run.id);
    // at the cap but not used up: asking for more says so instead of adding nothing silently
    t.store.updateRun(run.id, { status: 'stopped', turnsUsed: 990 });
    assert.throws(() => t.engine.start(run.id, { addTurns: 5 }), /largest budget there is \(1000 turns\)/);
    t.store.updateRun(run.id, { status: 'stopped', turnsUsed: 1000 });
    assert.throws(() => t.engine.start(run.id), /largest budget there is \(1000 turns\)/);
  } finally {
    await t.cleanup();
  }
});

test("a draft's budget note stays true when tasks or the team change, not only the budget", async () => {
  const fixed = new FixedPlan([{ title: 'Write it', assignee: 'maker', reviewer: 'checker' }]);
  const t = setup({ extra: [fixed] });
  try {
    const run = await t.engine.createRun({ task: 'x', providerId: 'fixed', settings: { maxTurns: 4 } });
    assert.equal(t.store.getRun(run.id)!.statusNote, 'Review the team, then start the run.');
    const extra = t.engine.addTask(run.id, { title: 'More', assignee: 'maker', reviewer: 'checker' });
    assert.match(t.store.getRun(run.id)!.statusNote!, /about 6 turns if reviews ask for fixes; the budget is 4/);
    t.engine.updateTask(run.id, extra.id, { reviewer: null });
    assert.match(t.store.getRun(run.id)!.statusNote!, /about 5 turns if reviews ask for fixes; the budget is 4/);
    t.engine.addTask(run.id, { title: 'Even more', assignee: 'maker', reviewer: 'checker' });
    assert.match(t.store.getRun(run.id)!.statusNote!, /needs at least 5 turns, but the budget is 4/);
    for (const task of t.store.getTasks(run.id).slice(1)) t.engine.updateTask(run.id, task.id, { status: 'done' });
    assert.equal(t.store.getRun(run.id)!.statusNote, 'Review the team, then start the run.');
  } finally {
    await t.cleanup();
  }
});

test('the final check waits for every task, and covers the ones with no reviewer', () => {
  const { plan } = normalizePlan(
    {
      agents: [
        { id: 'maker', name: 'Maker', role: 'r' },
        { id: 'writer', name: 'Writer', role: 'r' },
        { id: 'checker', name: 'Checker', role: 'r' },
      ],
      tasks: [
        { title: 'Build the game', assignee: 'maker', reviewer: 'checker' },
        { title: 'Write how to play', assignee: 'writer', reviewer: null },
        { title: 'Add sounds', assignee: 'maker', reviewer: null, dependsOn: [1] },
        { title: 'Final check', assignee: 'checker', check: true, dependsOn: [1] },
      ],
    },
    'a game',
  );
  // every task, reviewed or not, is now explicitly in the final check
  assert.deepEqual(plan.tasks[3].dependsOn, [1, 2, 3]);
  // a final check the model said waits for nothing still waits for all the work, reviewed too:
  // otherwise it can try the page while the build is still in review
  const empty = normalizePlan(
    {
      agents: [
        { id: 'maker', name: 'Maker', role: 'r' },
        { id: 'writer', name: 'Writer', role: 'r' },
        { id: 'checker', name: 'Checker', role: 'r' },
      ],
      tasks: [
        { title: 'Build the game', assignee: 'maker', reviewer: 'checker' },
        { title: 'Write the readme', assignee: 'writer', reviewer: 'checker' },
        { title: 'Final check', assignee: 'checker', check: true, dependsOn: [] },
      ],
    },
    'a game',
  );
  assert.deepEqual(empty.plan.tasks[2].dependsOn, [1, 2]);
  // a plan without a final check is left alone
  const none = normalizePlan({ agents: [{ id: 'a', name: 'A', role: 'r' }, { id: 'b', name: 'B', role: 'r' }], tasks: [{ title: 'Do it', assignee: 'a' }, { title: 'Write it up', assignee: 'b' }] }, 'x');
  assert.deepEqual(none.plan.tasks.map((t) => t.dependsOn ?? []), [[], []]);
});
