import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Engine, MockProvider, ProviderError, type Provider, type ProviderRequest, type RunEvent } from '../src/index.ts';
import { setup, types } from './helpers.ts';

test('plans a team, runs it through review and fix cycles, and finishes', async () => {
  const t = setup();
  try {
    const run = await t.engine.createRun({ task: 'make a tic-tac-toe', providerId: 'mock', teamSize: 3 });
    assert.equal(run.status, 'draft');
    const agents = t.store.getAgents(run.id);
    assert.deepEqual(agents.map((a) => a.id), ['builder', 'tester', 'reviewer']);
    assert.match(agents[0].prompt, /## Done when/);
    // job cards are mirrored into .team/ and committed
    assert.ok(existsSync(join(run.workspace, 'main', '.team', 'agents', 'builder.md')));

    await t.engine.start(run.id);
    const done = t.store.getRun(run.id)!;
    assert.equal(done.status, 'done', done.statusNote ?? '');
    const tasks = t.store.getTasks(run.id);
    assert.ok(tasks.every((x) => x.status === 'done'));
    // the strict mock reviewer asks for changes once per reviewed task
    assert.equal(tasks.find((x) => x.id === 'T1')!.attempts, 1);
    assert.match(readFileSync(join(run.workspace, 'main', 'work', 'T1.md'), 'utf8'), /Revised after review/);
    const ev = types(t.store, run.id);
    for (const e of ['run.planned', 'turn.start', 'turn.activity', 'git.merged', 'message', 'turn.end']) assert.ok(ev.includes(e as never), e);
    // final check ran after its dependencies
    const order = t.store.eventsAfter(run.id, 0, 9999).filter((e) => e.type === 'turn.start').map((e) => e.taskId);
    assert.ok(order.lastIndexOf('T3') > order.indexOf('T1'));
    // agents saw teammates' messages
    const reviewerBriefings = t.mock.requests.filter((r) => /you are Reviewer/.test(r.prompt));
    assert.ok(reviewerBriefings.some((r) => r.prompt.includes('T1 is ready')));
  } finally {
    await t.cleanup();
  }
});

test('a user message and a prompt edit reach the agent on its next turn', async () => {
  const t = setup({ mock: { strictReview: false } });
  try {
    const run = await t.engine.createRun({ task: 'job', providerId: 'mock', teamSize: 2 });
    const before = t.store.getAgent(run.id, 'builder')!;
    const edited = await t.engine.updateAgent(run.id, 'builder', { prompt: before.prompt + '\nALWAYS-USE-TABS\n' });
    assert.equal(edited.rev, before.rev + 1);
    assert.match(readFileSync(join(run.workspace, 'main', '.team', 'agents', 'builder.md'), 'utf8'), /rev: 2[\s\S]*ALWAYS-USE-TABS/);
    t.engine.postMessage(run.id, { to: 'builder', body: 'Use blue for X.' });
    await t.engine.start(run.id);
    const first = t.mock.requests.find((r) => /you are Builder/.test(r.prompt))!;
    assert.match(first.system, /ALWAYS-USE-TABS/);
    assert.match(first.system, /# How this team works/);
    assert.match(first.prompt, /From The user[\s\S]*Use blue for X\./);
    // and only once
    const later = t.mock.requests.filter((r) => /you are Builder/.test(r.prompt)).slice(1);
    assert.ok(later.every((r) => !r.prompt.includes('Use blue for X.')));
  } finally {
    await t.cleanup();
  }
});

test('pause stops new turns; resume continues to the end', async () => {
  const t = setup({ mock: { latencyMs: 30 } });
  try {
    const run = await t.engine.createRun({ task: 'job', providerId: 'mock', teamSize: 3 });
    const loop = t.engine.start(run.id);
    const off = t.store.subscribe((e) => {
      if (e.type === 'turn.end') {
        off();
        t.engine.pause(run.id);
      }
    });
    await loop;
    const paused = t.store.getRun(run.id)!;
    assert.equal(paused.status, 'paused');
    assert.match(paused.statusNote ?? '', /Nobody is working/, 'the note settles once in-flight turns end');
    assert.ok(t.store.getTasks(run.id).some((x) => x.status !== 'done'));
    assert.ok(t.store.getAgents(run.id).every((a) => a.status === 'idle'));
    await t.engine.resume(run.id);
    assert.equal(t.store.getRun(run.id)!.status, 'done');
  } finally {
    await t.cleanup();
  }
});

test('stop interrupts a running turn and puts its task back', async () => {
  const slow = new MockProvider({ id: 'slow', latencyMs: 5000 });
  const t = setup({ extra: [slow] });
  try {
    const run = await t.engine.createRun({ task: 'job', providerId: 'mock', teamSize: 2 });
    t.store.updateRun(run.id, { providerId: 'slow' });
    const loop = t.engine.start(run!.id);
    // Stop once the turn is really waiting on the AI. A fixed 100 ms was sometimes before the
    // turn started on a busy machine, and then there was no turn to interrupt.
    const until = Date.now() + 10_000;
    while (!slow.calls && Date.now() < until) await new Promise((r) => setTimeout(r, 10));
    assert.ok(slow.calls, 'a turn started');
    t.engine.stop(run!.id);
    await loop;
    const r = t.store.getRun(run!.id)!;
    assert.equal(r.status, 'stopped');
    assert.ok(t.store.getTasks(run!.id).every((x) => x.status !== 'doing'));
    assert.ok(t.store.eventsAfter(run!.id).some((e) => e.type === 'turn.error' && e.data.aborted === true));
  } finally {
    await t.cleanup();
  }
});

test('the turn budget stops a run cleanly, and continue adds more', async () => {
  const t = setup();
  try {
    const run = await t.engine.createRun({ task: 'job', providerId: 'mock', teamSize: 3, settings: { maxTurns: 5, parallel: 1 } });
    await t.engine.start(run.id);
    const r = t.store.getRun(run.id)!;
    assert.equal(r.status, 'stopped');
    assert.equal(r.turnsUsed, 5);
    assert.match(r.statusNote!, /budget/);
    await t.engine.start(run.id);
    assert.equal(t.store.getRun(run.id)!.status, 'done');
  } finally {
    await t.cleanup();
  }
});

test('a task that keeps failing review gets blocked and the run waits for the user', async () => {
  const never: Provider = {
    id: 'never', label: 'never', kind: 'chat', billing: 'none', defaultModel: null,
    available: async () => ({ ok: true, detail: '' }),
    run: async (req: ProviderRequest) =>
      /REVIEW/.test(req.prompt)
        ? { text: '<report>{"status":"done","summary":"no","review":{"verdict":"changes","notes":"still wrong"}}</report>' }
        : { text: '<file path="x.txt">x</file><report>{"status":"done","summary":"did it"}</report>' },
  };
  const t = setup({ extra: [never] });
  try {
    const run = await t.engine.createRun({ task: 'job', providerId: 'mock', teamSize: 2, settings: { maxFixCycles: 2 } });
    t.store.updateRun(run.id, { providerId: 'never' });
    await t.engine.start(run.id);
    const r = t.store.getRun(run.id)!;
    assert.equal(r.status, 'paused');
    assert.match(r.statusNote!, /Waiting for you: T1/);
    const t1 = t.store.getTask(run.id, 'T1')!;
    assert.equal(t1.status, 'blocked');
    assert.match(t1.note!, /still wrong/);
    // retrying resets the counter
    assert.equal(t.engine.updateTask(run.id, 'T1', { status: 'todo' }).attempts, 0);
  } finally {
    await t.cleanup();
  }
});

test('a provider error pauses the run with a readable note', async () => {
  const t = setup({ mock: { failOnCalls: [2] } });
  try {
    const run = await t.engine.createRun({ task: 'job', providerId: 'mock', teamSize: 2 });
    await t.engine.start(run.id);
    const r = t.store.getRun(run.id)!;
    assert.equal(r.status, 'paused');
    assert.match(r.statusNote!, /hit a problem: mock failure/);
    assert.equal(t.store.getTask(run.id, 'T1')!.status, 'todo');
    await t.engine.resume(run.id);
    assert.equal(t.store.getRun(run.id)!.status, 'done');
  } finally {
    await t.cleanup();
  }
});

test('removing an agent hands its open tasks to a teammate', async () => {
  const t = setup({ mock: { strictReview: false } });
  try {
    const run = await t.engine.createRun({ task: 'job', providerId: 'mock', teamSize: 3 });
    await t.engine.removeAgent(run.id, 'tester');
    const t2 = t.store.getTask(run.id, 'T2')!;
    assert.notEqual(t2.assignee, 'tester');
    assert.notEqual(t2.assignee, t2.reviewer);
    assert.equal(existsSync(join(run.workspace, 'main', '.team', 'agents', 'tester.md')), false);
    const added = await t.engine.addAgent(run.id, { name: 'Sound Designer', role: 'Adds sound effects.' });
    assert.equal(added.id, 'sound-designer');
    t.engine.addTask(run.id, { title: 'Add sounds', assignee: added.id, reviewer: 'reviewer' });
    await t.engine.start(run.id);
    assert.equal(t.store.getRun(run.id)!.status, 'done');
    assert.ok(t.mock.requests.some((r) => /you are Sound Designer/.test(r.prompt)));
  } finally {
    await t.cleanup();
  }
});

test('an in-progress report keeps the task with the agent and passes its notes forward', async () => {
  const t = setup({ mock: { strictReview: false, slowTasks: ['T1'] } });
  try {
    const run = await t.engine.createRun({ task: 'job', providerId: 'mock', teamSize: 2 });
    await t.engine.start(run.id);
    assert.equal(t.store.getRun(run.id)!.status, 'done');
    const builderTurns = t.mock.requests.filter((r) => /you are Builder/.test(r.prompt) && /Your turn: T1/.test(r.prompt));
    assert.equal(builderTurns.length, 2);
    assert.match(builderTurns[1].prompt, /Your notes from your last turn on this task: Halfway there\./);
  } finally {
    await t.cleanup();
  }
});

test('after a crash, another engine resumes the run from the database', async () => {
  const t = setup({ mock: { strictReview: false } });
  try {
    const run = await t.engine.createRun({ task: 'job', providerId: 'mock', teamSize: 3 });
    // Simulate a process that died mid-turn: running, stale lease, a task stuck in "doing".
    t.store.updateRun(run.id, { status: 'running' });
    t.store.acquireLease(run.id, 'dead-host:1:x');
    t.store.db.prepare('UPDATE runs SET heartbeat_at = ? WHERE id = ?').run(Date.now() - 60_000, run.id);
    t.store.updateTask(run.id, 'T1', { status: 'doing' });
    t.store.updateAgent(run.id, 'builder', { status: 'working', currentTaskId: 'T1' });

    const second = new Engine({ store: t.store, providers: t.providers, home: t.home, pollMs: 20, renderer: null });
    assert.deepEqual(second.recover(), [run.id]);
    await second.waitForLoop(run.id);
    assert.equal(t.store.getRun(run.id)!.status, 'done');
    assert.ok(types(t.store, run.id).includes('run.recovered'));
  } finally {
    await t.cleanup();
  }
});

test('a fix cut off by a crash resumes as a fix, with the review notes kept', async () => {
  const t = setup({ mock: { strictReview: false } });
  let stopSecond = async () => {};
  try {
    const run = await t.engine.createRun({ task: 'job', providerId: 'mock', teamSize: 3 });
    t.store.updateRun(run.id, { status: 'running' });
    t.store.acquireLease(run.id, 'dead-host:1:x');
    t.store.db.prepare('UPDATE runs SET heartbeat_at = ? WHERE id = ?').run(Date.now() - 60_000, run.id);
    t.store.updateTask(run.id, 'T1', { status: 'doing', attempts: 1, note: 'Use a 3x3 grid, not a list.' });
    t.store.updateAgent(run.id, 'builder', { status: 'working', currentTaskId: 'T1' });
    t.store.addEvent(run.id, 'turn.start', { kind: 'fix' }, { agentId: 'builder', taskId: 'T1' });

    const second = new Engine({ store: t.store, providers: t.providers, home: t.home, pollMs: 20, renderer: null });
    stopSecond = () => second.shutdown();
    const firstPick = new Promise<RunEvent>((res) => {
      const off = t.store.subscribe((e) => {
        if (e.type === 'turn.start' && e.taskId === 'T1') {
          off();
          res(e);
        }
      });
    });
    second.recover();
    const e = await firstPick;
    assert.equal(e.data.kind, 'fix');
    await second.waitForLoop(run.id);
    const fixPrompt = t.mock.requests.find((r) => /Your turn: FIX T1/.test(r.prompt))!.prompt;
    assert.match(fixPrompt, /The reviewer asked for these changes:/);
    assert.match(fixPrompt, /Use a 3x3 grid, not a list\./);
    assert.equal(t.store.getRun(run.id)!.status, 'done');
  } finally {
    await stopSecond();
    await t.cleanup();
  }
});

test('a live lease blocks a second process from running the same team', async () => {
  const t = setup();
  try {
    const run = await t.engine.createRun({ task: 'job', providerId: 'mock', teamSize: 2 });
    t.store.acquireLease(run.id, 'other-host:1:x');
    t.store.updateRun(run.id, { status: 'running' });
    assert.deepEqual(t.engine.recover(), []);
    await assert.rejects(t.engine.start(run.id), /Another process/);
  } finally {
    await t.cleanup();
  }
});

test('parallel agents editing different files never clobber each other', async () => {
  const t = setup({ mock: { strictReview: false, latencyMs: 10 } });
  try {
    const run = await t.engine.createRun({ task: 'job', providerId: 'mock', teamSize: 5, settings: { parallel: 4 } });
    await t.engine.start(run.id);
    assert.equal(t.store.getRun(run.id)!.status, 'done');
    for (const id of ['T1', 'T2', 'T3', 'T4']) assert.ok(existsSync(join(run.workspace, 'main', 'work', `${id}.md`)), id);
    const starts = t.store.eventsAfter(run.id, 0, 9999).filter((e) => e.type === 'turn.start' || e.type === 'turn.end');
    let live = 0;
    let peak = 0;
    for (const e of starts) {
      live += e.type === 'turn.start' ? 1 : -1;
      peak = Math.max(peak, live);
    }
    assert.ok(peak >= 2, `expected parallel turns, peak was ${peak}`);
  } finally {
    await t.cleanup();
  }
});

test('ProviderError is exported for adapters', () => {
  assert.equal(new ProviderError('x', 'p').providerId, 'p');
});

test('a finished run picks up a task added afterwards when started again', async () => {
  const t = setup({ mock: { latencyMs: 0 } });
  try {
    const run = await t.engine.createRun({ task: 'job', providerId: 'mock', teamSize: 2 });
    await t.engine.start(run.id);
    assert.equal(t.store.getRun(run.id)!.status, 'done');
    const added = t.engine.addTask(run.id, { title: 'One more thing', assignee: 'builder' });
    await t.engine.start(run.id);
    assert.equal(t.store.getTask(run.id, added.id)!.status, 'done');
    assert.equal(t.store.getRun(run.id)!.status, 'done');
  } finally {
    await t.cleanup();
  }
});

test('renaming an agent updates its own card, active teammates cards, .team files in one commit, and protects concurrent edits', async () => {
  const t = setup();
  try {
    const run = await t.engine.createRun({ task: 'make a game', providerId: 'mock', teamSize: 3 });
    const testerBefore = t.store.getAgent(run.id, 'tester')!;
    const reviewerBefore = t.store.getAgent(run.id, 'reviewer')!;

    // Seed Hand-offs and Rules to verify only Hand-offs gets whole-word name replacement.
    await t.engine.updateAgent(run.id, 'tester', {
      prompt: testerBefore.prompt.replace(
        /## Hand-offs[\s\S]*?(?=## Done when)/,
        '## Hand-offs\n- Send completed work to Builder for review.\n\n',
      ),
    });
    const testerSeeded = t.store.getAgent(run.id, 'tester')!;

    const renamed = await t.engine.updateAgent(run.id, 'builder', { name: 'Game Dev' });
    assert.equal(renamed.name, 'Game Dev');
    assert.equal(renamed.rev, 2);
    assert.match(renamed.prompt, /^You are \*\*Game Dev\*\* \(`builder`\)/);

    const testerAfter = t.store.getAgent(run.id, 'tester')!;
    const reviewerAfter = t.store.getAgent(run.id, 'reviewer')!;
    assert.equal(testerAfter.rev, testerSeeded.rev + 1);
    assert.equal(reviewerAfter.rev, reviewerBefore.rev + 1);
    assert.match(testerAfter.prompt, /- \*\*Game Dev\*\* \(`builder`\):/);
    assert.match(testerAfter.prompt, /Send completed work to Game Dev for review\./);
    assert.match(reviewerAfter.prompt, /- \*\*Game Dev\*\* \(`builder`\):/);

    // Files in main/.team/agents/ match and landed in one commit.
    const builderFile = readFileSync(join(run.workspace, 'main', '.team', 'agents', 'builder.md'), 'utf8');
    const testerFile = readFileSync(join(run.workspace, 'main', '.team', 'agents', 'tester.md'), 'utf8');
    assert.match(builderFile, /You are \*\*Game Dev\*\* \(`builder`\)/);
    assert.match(testerFile, /- \*\*Game Dev\*\* \(`builder`\):/);
    const lastCommit = execFileSync('git', ['log', '-1', '--pretty=%s'], { cwd: join(run.workspace, 'main'), encoding: 'utf8' }).trim();
    assert.equal(lastCommit, 'Rename Builder to Game Dev');

    // A stale expectRev from before the rename is rejected.
    await assert.rejects(
      t.engine.updateAgent(run.id, 'tester', { prompt: testerSeeded.prompt + '\nExtra\n' }, { expectRev: testerSeeded.rev }),
      /changed elsewhere/,
    );
  } finally {
    await t.cleanup();
  }
});

test('renaming respects whole-word boundaries in Hand-offs and skips removed agents', async () => {
  const t = setup();
  try {
    const run = await t.engine.createRun({ task: 'make a game', providerId: 'mock', teamSize: 3 });
    await t.engine.updateAgent(run.id, 'builder', { name: 'Dev' });

    const tester = t.store.getAgent(run.id, 'tester')!;
    await t.engine.updateAgent(run.id, 'tester', {
      prompt: tester.prompt
        .replace(/## Rules[\s\S]*?(?=## Hand-offs)/, '## Rules\n- Keep Dev in mind here.\n\n')
        .replace(/## Hand-offs[\s\S]*?(?=## Done when)/, '## Hand-offs\n- Hand off to Dev, not Developer.\n\n'),
    });

    await t.engine.removeAgent(run.id, 'reviewer');
    const removedBefore = t.store.getAgent(run.id, 'reviewer')!;

    await t.engine.updateAgent(run.id, 'builder', { name: 'Engineer' });

    const testerAfter = t.store.getAgent(run.id, 'tester')!;
    assert.match(testerAfter.prompt, /## Rules\n- Keep Dev in mind here\./);
    assert.match(testerAfter.prompt, /## Hand-offs\n- Hand off to Engineer, not Developer\./);

    const removedAfter = t.store.getAgent(run.id, 'reviewer')!;
    assert.equal(removedAfter.rev, removedBefore.rev);
    assert.equal(removedAfter.prompt, removedBefore.prompt);
    assert.equal(existsSync(join(run.workspace, 'main', '.team', 'agents', 'reviewer.md')), false);
  } finally {
    await t.cleanup();
  }
});

test('an agent can be renamed again after a name with an asterisk', async () => {
  const t = setup();
  try {
    const run = await t.engine.createRun({ task: 'make a game', providerId: 'mock', teamSize: 3 });
    await t.engine.updateAgent(run.id, 'builder', { name: 'C* Dev' });
    await t.engine.updateAgent(run.id, 'builder', { name: 'Game Dev' });

    assert.match(t.store.getAgent(run.id, 'builder')!.prompt, /^You are \*\*Game Dev\*\* \(`builder`\)/);
    const tester = t.store.getAgent(run.id, 'tester')!.prompt;
    assert.match(tester, /- \*\*Game Dev\*\* \(`builder`\):/);
    assert.doesNotMatch(tester, /C\* Dev/);
  } finally {
    await t.cleanup();
  }
});
