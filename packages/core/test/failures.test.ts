import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Engine, MockProvider, leaseOwnerIsDead, pickWork, stallReason, type Agent, type Provider, type ProviderRequest, type Task } from '../src/index.ts';
import { setup, types } from './helpers.ts';

/** A scripted chat provider: the function decides the reply for each call. */
function scripted(id: string, reply: (req: ProviderRequest, n: number) => string | Promise<string>, latencyMs = 0): Provider & { calls: ProviderRequest[] } {
  const calls: ProviderRequest[] = [];
  return {
    id, label: id, kind: 'chat', billing: 'none', defaultModel: null, calls,
    available: async () => ({ ok: true, detail: '' }),
    run: async (req) => {
      calls.push(req);
      if (latencyMs) await new Promise((r) => setTimeout(r, latencyMs));
      return { text: await reply(req, calls.length) };
    },
  };
}
const me = (req: ProviderRequest) => /Remember: you are .*? \(`([^`]+)`\)/.exec(req.prompt)![1];

test('a malformed reply does not crash the run: warning, task stays with the agent, next turn finishes', async () => {
  const p = scripted('garble', (req, n) =>
    n === 1 ? 'Sure! I made <file path="a.txt">\nhello\n</file> and that is all, no report here.' : '<report>{"status":"done","summary":"finished"}</report>',
  );
  const t = setup({ extra: [p] });
  try {
    const run = await t.engine.createRun({ task: 'job', providerId: 'mock', teamSize: 2 });
    t.store.updateRun(run.id, { providerId: 'garble' });
    for (const task of t.store.getTasks(run.id)) t.store.updateTask(run.id, task.id, { reviewer: null });
    await t.engine.start(run.id);
    const r = t.store.getRun(run.id)!;
    assert.equal(r.status, 'done', r.statusNote ?? '');
    const warnings = t.store.eventsAfter(run.id).filter((e) => e.type === 'run.warning');
    assert.ok(warnings.some((w) => /did not send a readable report/.test(String(w.data.message))));
    // the file from the malformed turn was still kept and merged
    assert.equal(readFileSync(join(run.workspace, 'main', 'a.txt'), 'utf8'), 'hello\n');
    // and the agent's prose was passed forward as its notes
    assert.match(p.calls[1].prompt, /Your notes from your last turn on this task: Sure! I made/);
  } finally {
    await t.cleanup();
  }
});

test('an empty reply and a reply that tries to write outside the worktree are handled safely', async () => {
  const p = scripted('evil', (req, n) => (n === 1 ? '' : '<file path="../../escape.txt">x</file><report>{"status":"done","summary":"s"}</report>'));
  const t = setup({ extra: [p] });
  try {
    const run = await t.engine.createRun({ task: 'job', providerId: 'mock', teamSize: 2 });
    t.store.updateRun(run.id, { providerId: 'evil' });
    await t.engine.start(run.id);
    const r = t.store.getRun(run.id)!;
    assert.equal(r.status, 'paused');
    assert.match(r.statusNote!, /refusing to write "..\/..\/escape.txt"/);
    assert.equal(t.store.getTask(run.id, 'T1')!.status, 'todo');
  } finally {
    await t.cleanup();
  }
});

test('two agents editing the same file at the same time: conflict is detected and resolved, main never has markers', async () => {
  const p = scripted(
    'clash',
    (req) => {
      const who = me(req);
      if (/conflict markers/.test(req.prompt)) {
        return '<file path="shared.txt">\nresolved: both lines kept\n</file><report>{"status":"done","summary":"resolved"}</report>';
      }
      if (!/Your turn: (FIX )?T[12]\b/.test(req.prompt)) return '<report>{"status":"done","summary":"checked"}</report>';
      return `<file path="shared.txt">\nline from ${who}\n</file><report>{"status":"done","summary":"wrote it"}</report>`;
    },
    40,
  );
  const t = setup({ extra: [p] });
  try {
    const run = await t.engine.createRun({ task: 'job', providerId: 'mock', teamSize: 3, settings: { parallel: 3 } });
    t.store.updateRun(run.id, { providerId: 'clash' });
    for (const task of t.store.getTasks(run.id)) t.store.updateTask(run.id, task.id, { reviewer: null, dependsOn: task.id === 'T3' ? ['T1', 'T2'] : [] });
    await t.engine.start(run.id);
    assert.equal(t.store.getRun(run.id)!.status, 'done', t.store.getRun(run.id)!.statusNote ?? '');
    const ev = t.store.eventsAfter(run.id, 0, 9999);
    const starts = ev.filter((e) => e.type === 'turn.start').map((e) => e.taskId);
    assert.deepEqual(starts.slice(0, 2).sort(), ['T1', 'T2'], 'T1 and T2 started together');
    assert.ok(ev.some((e) => e.type === 'git.conflict'), 'a conflict was detected');
    const final = readFileSync(join(run.workspace, 'main', 'shared.txt'), 'utf8');
    assert.doesNotMatch(final, /<<<<<<<|>>>>>>>/);
    assert.equal(final, 'resolved: both lines kept\n');
    const log = spawnSync('git', ['log', '--format=%an', '--', 'shared.txt'], { cwd: join(run.workspace, 'main'), encoding: 'utf8' }).stdout;
    assert.ok(new Set(log.trim().split('\n')).size >= 2, 'both agents authored commits');
  } finally {
    await t.cleanup();
  }
});

test('editing a job card while the agent is mid-turn applies from its next turn', async () => {
  const t = setup({ extra: [new MockProvider({ id: 'slowish', latencyMs: 80 })] });
  try {
    const run = await t.engine.createRun({ task: 'job', providerId: 'mock', teamSize: 2 });
    t.store.updateRun(run.id, { providerId: 'slowish' });
    const slow = t.providers.get('slowish') as MockProvider;
    let edited = false;
    const off = t.store.subscribe((e) => {
      if (!edited && e.type === 'turn.start' && e.agentId === 'builder') {
        edited = true;
        const a = t.store.getAgent(run.id, 'builder')!;
        void t.engine.updateAgent(run.id, 'builder', { prompt: a.prompt + '\nNEW-RULE-MID-RUN\n' });
      }
    });
    await t.engine.start(run.id);
    off();
    assert.equal(t.store.getRun(run.id)!.status, 'done');
    const builder = slow.requests.filter((r) => /you are Builder/.test(r.prompt));
    assert.ok(builder.length >= 2, 'builder had a fix turn after review');
    assert.doesNotMatch(builder[0].system, /NEW-RULE-MID-RUN/, 'the running turn keeps the card it started with');
    assert.match(builder[1].system, /NEW-RULE-MID-RUN/, 'the next turn uses the edited card');
    const upd = t.store.eventsAfter(run.id).find((e) => e.type === 'agent.updated')!;
    assert.equal(upd.data.appliesAt, 'next turn');
    assert.equal(upd.data.rev, 2);
  } finally {
    await t.cleanup();
  }
});

test('pausing from another process (via the database) is noticed by the running loop', async () => {
  const t = setup({ extra: [new MockProvider({ id: 'slowish', latencyMs: 60 })] });
  try {
    const run = await t.engine.createRun({ task: 'job', providerId: 'mock', teamSize: 3 });
    t.store.updateRun(run.id, { providerId: 'slowish' });
    const loop = t.engine.start(run.id);
    await new Promise((r) => setTimeout(r, 30));
    // what `orchez pause` in another terminal does: write to the shared database
    t.store.updateRun(run.id, { status: 'paused', statusNote: 'Paused elsewhere' });
    await loop;
    const r = t.store.getRun(run.id)!;
    assert.equal(r.status, 'paused');
    assert.ok(r.turnsUsed <= 2, `stopped quickly (${r.turnsUsed} turns)`);
    assert.ok(t.store.getTasks(run.id).every((x) => x.status !== 'doing'));
  } finally {
    await t.cleanup();
  }
});

test('a dead process on this machine loses its lease at once; a live one keeps it', async () => {
  const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
  const deadOwner = `${hostname()}:${dead.stdout}:x`;
  assert.equal(leaseOwnerIsDead(deadOwner), true);
  assert.equal(leaseOwnerIsDead(`${hostname()}:${process.ppid}:x`), false);
  assert.equal(leaseOwnerIsDead(`other-machine:${dead.stdout}:x`), false);

  const t = setup({ mock: { strictReview: false } });
  try {
    const run = await t.engine.createRun({ task: 'job', providerId: 'mock', teamSize: 2 });
    t.store.updateRun(run.id, { status: 'running' });
    t.store.acquireLease(run.id, deadOwner); // fresh heartbeat, but the process is gone
    const second = new Engine({ store: t.store, providers: t.providers, home: t.home, pollMs: 20, renderer: null });
    assert.deepEqual(second.recover(), [run.id]);
    await second.waitForLoop(run.id);
    assert.equal(t.store.getRun(run.id)!.status, 'done');
    assert.ok(types(t.store, run.id).includes('run.recovered'));
  } finally {
    await t.cleanup();
  }
});

// ---------------------------------------------------------------------------- scheduler units

const agent = (id: string, status: Agent['status'] = 'idle'): Agent => ({
  id, runId: 'r', name: id, role: '', prompt: '', providerId: null, model: null, status, position: 0, rev: 1, turns: 0, inboxCursor: 0, currentTaskId: null,
});
const task = (id: string, assignee: string | null, status: Task['status'], extra: Partial<Task> = {}): Task => ({
  id, runId: 'r', title: id, description: '', kind: 'work', assignee, reviewer: null, status, dependsOn: [], attempts: 0, note: null, question: null, answers: [], createdBy: 'planner', position: 0, updatedAt: 0, ...extra,
});

test('scheduler: review before fix before new work; dependencies respected; busy agents skipped', () => {
  const agents = [agent('a'), agent('b'), agent('c')];
  const tasks = [
    task('T1', 'a', 'todo'),
    task('T2', 'a', 'changes'),
    task('T3', 'b', 'review', { reviewer: 'a' }),
    task('T4', 'b', 'todo', { dependsOn: ['T9'] }),
    task('T5', 'c', 'todo'),
  ];
  const picks = pickWork(tasks, agents, new Set(['c']));
  assert.deepEqual(picks.map((p) => [p.agent.id, p.task.id, p.kind]), [['a', 'T3', 'review']]);
  const picks2 = pickWork(tasks.filter((t) => t.id !== 'T3'), agents, new Set());
  assert.deepEqual(picks2.map((p) => [p.agent.id, p.task.id, p.kind]), [['a', 'T2', 'fix'], ['c', 'T5', 'work']]);
});

test('scheduler: stall reasons name what the user must do', () => {
  assert.match(stallReason([task('T1', 'a', 'blocked')], [agent('a')]), /T1 is blocked/);
  assert.match(stallReason([task('T1', 'gone', 'todo')], [agent('a'), agent('gone', 'removed')]), /T1 has no owner/);
  assert.match(stallReason([task('T1', 'a', 'todo', { dependsOn: ['T7'] })], [agent('a')]), /dependencies/);
});

test('a provider error while planning leaves a readable note, and the same job can be planned again', async () => {
  const t = setup({ mock: { failOnCalls: [1] } });
  try {
    await assert.rejects(t.engine.createRun({ task: 'Make a small page', providerId: 'mock', teamSize: 2 }), /mock failure on call 1/);
    const [failed] = t.store.listRuns();
    assert.equal(failed.status, 'failed');
    assert.equal(failed.statusNote, 'Planning failed: mock failure on call 1');
    assert.equal(failed.owner, null, 'the lease is released, so nothing looks stuck');
    // There is no team to start; saying so beats an empty run that finishes at once.
    assert.throws(() => t.engine.start(failed.id), /Planning failed for this run/);

    const again = await t.engine.replan(failed.id);
    assert.equal(again.status, 'draft');
    assert.equal(again.statusNote, 'Review the team, then start the run.');
    assert.equal(t.store.getAgents(failed.id).length, 2, 'the team size asked for the first time is kept');
    assert.ok(t.store.getTasks(failed.id).length > 0);
    assert.ok(types(t.store, failed.id).includes('run.planned'));
    // Only a run that never got a team can be planned again.
    await assert.rejects(t.engine.replan(failed.id), /Only a run whose planning failed/);
    await t.engine.start(failed.id);
    assert.equal(t.store.getRun(failed.id)!.status, 'done');
  } finally {
    await t.cleanup();
  }
});
