import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PLANNER_MARKER, Store, applyOutcome, asksSomething, buildBriefing, parseReport, runReport, type Provider, type ProviderRequest } from '../src/index.ts';
import { setup } from './helpers.ts';

/**
 * The run that went wrong while recording the demo (kept in /tmp/oz-demo-run1): the asker
 * sent the person a question, then marked its task done without an answer. The answer
 * later reached only one agent, and the tester rejected the work because it couldn't see it.
 *
 * Here the same team: Asker asks how hard the game should be and (wrongly) reports done
 * straight away; Builder writes the moves after T1; Tester reviews them and runs the final
 * check, and approves only if the person's answer is in front of it.
 */
class QuestionTeam implements Provider {
  id = 'questions';
  defaultModel = null;
  label = 'Questions';
  kind = 'chat' as const;
  billing = 'none' as const;
  readonly requests: ProviderRequest[] = [];
  async available() {
    return { ok: true, detail: '' };
  }
  async run(req: ProviderRequest) {
    this.requests.push(req);
    if (req.system.includes(PLANNER_MARKER)) {
      const plan = {
        agents: [
          { id: 'asker', name: 'Asker', role: 'Asks the person how hard the computer should be.' },
          { id: 'builder', name: 'Builder', role: 'Writes the computer moves.' },
          { id: 'tester', name: 'Tester', role: 'Reviews and checks.' },
        ],
        tasks: [
          { title: 'Ask how hard the computer should be', description: "Don't guess.", assignee: 'asker', reviewer: null },
          { title: 'Write the computer moves', description: 'At the level the person chose.', assignee: 'builder', reviewer: 'tester', dependsOn: [1] },
          { title: 'Final check', description: 'Check it all.', assignee: 'tester', reviewer: null, dependsOn: [2], check: true },
        ],
      };
      return { text: '```json\n' + JSON.stringify(plan) + '\n```' };
    }
    const sawAnswer = /Medium/.test(req.prompt);
    if (/## Your turn: T1/.test(req.prompt)) {
      if (sawAnswer) return { text: '<report>{"status":"done","summary":"Recorded the answer: Medium."}</report>' };
      // The bug: a question to the person, and "done" in the same breath.
      return {
        text: '<report>{"status":"done","summary":"Asked the person; no answer yet.","messages":[{"to":"user","body":"How hard should the computer be? Easy, Medium or Unbeatable?"}]}</report>',
      };
    }
    if (/## Your turn: T2/.test(req.prompt)) {
      return { text: '<file path="moves.js">\n// medium\n</file>\n<report>{"status":"done","summary":"Wrote the moves."}</report>' };
    }
    if (/## Your turn: REVIEW T2/.test(req.prompt)) {
      const verdict = sawAnswer ? 'approve' : 'changes';
      return { text: `<report>{"status":"done","summary":"Reviewed.","review":{"verdict":"${verdict}","notes":"${sawAnswer ? '' : 'No recorded answer.'}"}}</report>` };
    }
    if (/## Your turn: T3/.test(req.prompt)) {
      return { text: `<report>{"status":"${sawAnswer ? 'done' : 'blocked'}","summary":"${sawAnswer ? 'All good.' : 'No recorded answer.'}"}</report>` };
    }
    return { text: '<report>{"status":"done","summary":"ok"}</report>' };
  }
}

test('a question stays open until the person answers it, and the answer reaches the reviewer and the final check', async () => {
  const team = new QuestionTeam();
  const t = setup({ extra: [team] });
  try {
    const run = await t.engine.createRun({ task: 'tic-tac-toe; ask me how hard the computer should be', providerId: 'questions' });
    await t.engine.start(run.id);
    await t.engine.waitForLoop(run.id);

    // T1 can't be done while its question is open: it waits for the person.
    let t1 = t.store.getTask(run.id, 'T1')!;
    assert.equal(t1.status, 'blocked');
    assert.match(t1.question ?? '', /How hard should the computer be/);
    assert.equal(t.store.getTask(run.id, 'T2')!.status, 'todo');
    const paused = t.store.getRun(run.id)!;
    assert.equal(paused.status, 'paused');
    assert.match(paused.statusNote ?? '', /T1/);
    // The open question is what the team asks of the person.
    assert.deepEqual(
      runReport(t.store, run.id).requests.map((r) => [r.from, r.taskId, r.body]),
      [['asker', 'T1', 'How hard should the computer be? Easy, Medium or Unbeatable?']],
    );

    // One answer, given once.
    t.engine.answerTask(run.id, 'T1', 'Medium: win or block, otherwise a random free square.');
    t1 = t.store.getTask(run.id, 'T1')!;
    assert.equal(t1.status, 'todo');
    // The paused run no longer says it is waiting for something the person just gave.
    assert.doesNotMatch(t.store.getRun(run.id)!.statusNote ?? '', /T1 is blocked/);
    assert.equal(t1.question, null);
    assert.deepEqual(
      t1.answers.map((a) => [a.question, a.answer]),
      [['How hard should the computer be? Easy, Medium or Unbeatable?', 'Medium: win or block, otherwise a random free square.']],
    );

    await t.engine.start(run.id);
    await t.engine.waitForLoop(run.id);
    const done = t.store.getRun(run.id)!;
    assert.equal(done.status, 'done', done.statusNote ?? '');
    assert.equal(t.store.getMessages(run.id).filter((m) => m.from === 'user').length, 1, 'the person answered once');

    // Everyone who works on or checks the job after the answer sees it, with the question.
    for (const turn of [/## Your turn: T2/, /## Your turn: REVIEW T2/, /## Your turn: T3/]) {
      const req = team.requests.find((r) => turn.test(r.prompt))!;
      assert.match(req.prompt, /## Answers from the person/);
      assert.match(req.prompt, /T1: How hard should the computer be\?[^\n]*\n\s*Answer: Medium/);
    }
    // Nothing is left to ask on the Result screen.
    assert.deepEqual(runReport(t.store, run.id).requests, []);
  } finally {
    await t.cleanup();
  }
});

const store = () => {
  const home = mkdtempSync(join(tmpdir(), 'oz-q-'));
  const s = new Store(join(home, 'state.db'));
  const run = s.createRun({ id: 'r1', title: 't', task: 't', providerId: 'mock', model: null, workspace: home, settings: { maxTurns: 10, maxFixCycles: 2, parallel: 1, agentMaxSteps: 4, allowShell: false, verify: false } } as never);
  s.addAgent({ runId: run.id, id: 'a', name: 'A', role: '', prompt: '' } as never);
  s.addAgent({ runId: run.id, id: 'b', name: 'B', role: '', prompt: '' } as never);
  const task = s.addTask({ runId: run.id, title: 'T', description: '', assignee: 'a', reviewer: 'b', createdBy: 'planner' });
  return { s, run, task, done: () => (s.close(), rmSync(home, { recursive: true, force: true })) };
};
const noMerge = { conflicts: [], markers: [] };

test('reporting done with a question still open keeps the task blocked, with a note that says why', () => {
  const { s, run, task, done } = store();
  try {
    const agent = s.getAgent(run.id, 'a')!;
    s.updateTask(run.id, task.id, { status: 'doing', question: 'Which colour?' });
    applyOutcome(s, run, agent, s.getTask(run.id, task.id)!, 'work', parseReport('<report>{"status":"done","summary":"Did it."}</report>'), noMerge);
    const t = s.getTask(run.id, task.id)!;
    assert.equal(t.status, 'blocked');
    assert.equal(t.question, 'Which colour?');
    assert.match(t.note ?? '', /waiting for your answer/i);
    assert.match(t.note ?? '', /Which colour\?/);
  } finally {
    done();
  }
});

test('an explicit question in the report, or a blocked report, is the task’s open question', () => {
  const { s, run, task, done } = store();
  try {
    const agent = s.getAgent(run.id, 'a')!;
    const r = parseReport('<report>{"status":"in_progress","summary":"Need a choice.","question":"Light or dark theme?"}</report>');
    assert.equal(r.question, 'Light or dark theme?');
    s.updateTask(run.id, task.id, { status: 'doing' });
    applyOutcome(s, run, agent, s.getTask(run.id, task.id)!, 'work', r, noMerge);
    assert.equal(s.getTask(run.id, task.id)!.status, 'blocked');
    assert.equal(s.getTask(run.id, task.id)!.question, 'Light or dark theme?');

    s.updateTask(run.id, task.id, { status: 'doing', question: null });
    applyOutcome(s, run, agent, s.getTask(run.id, task.id)!, 'work', parseReport('<report>{"status":"blocked","summary":"I need the API key name."}</report>'), noMerge);
    assert.equal(s.getTask(run.id, task.id)!.question, 'I need the API key name.');
  } finally {
    done();
  }
});

test('a note to the person that asks nothing does not hold the task', () => {
  const { s, run, task, done } = store();
  try {
    const agent = s.getAgent(run.id, 'a')!;
    s.updateTask(run.id, task.id, { status: 'doing' });
    applyOutcome(s, run, agent, s.getTask(run.id, task.id)!, 'work', parseReport('<report>{"status":"done","summary":"Done.","messages":[{"to":"user","body":"Please try it on your phone."}]}</report>'), noMerge);
    const t = s.getTask(run.id, task.id)!;
    assert.equal(t.status, 'review');
    assert.equal(t.question, null);
  } finally {
    done();
  }
});

test('a reviewer cannot approve work while a question on it is open', () => {
  const { s, run, task, done } = store();
  try {
    const reviewer = s.getAgent(run.id, 'b')!;
    s.updateTask(run.id, task.id, { status: 'review' });
    const r = parseReport('<report>{"status":"done","summary":"Fine.","review":{"verdict":"approve","notes":""},"messages":[{"to":"user","body":"Did you want sound too?"}]}</report>');
    applyOutcome(s, run, reviewer, s.getTask(run.id, task.id)!, 'review', r, noMerge);
    const t = s.getTask(run.id, task.id)!;
    assert.equal(t.status, 'blocked');
    assert.equal(t.question, 'Did you want sound too?');
  } finally {
    done();
  }
});

test('the person marking a task done, or retrying it without an answer, closes its question', async () => {
  const t = setup();
  try {
    const run = await t.engine.createRun({ task: 'x', providerId: 'mock', teamSize: 2 });
    const id = t.store.getTasks(run.id)[0].id;
    t.store.updateTask(run.id, id, { status: 'blocked', question: 'Which font?' });
    t.engine.updateTask(run.id, id, { status: 'todo' });
    assert.equal(t.store.getTask(run.id, id)!.question, null, 'Try again goes on without the answer');
    t.store.updateTask(run.id, id, { status: 'blocked', question: 'Which size?' });
    t.engine.updateTask(run.id, id, { status: 'done' });
    assert.equal(t.store.getTask(run.id, id)!.question, null);
    assert.throws(() => t.engine.answerTask(run.id, id, '   '), /empty/);
    // nothing to answer: a second click doesn't record the answer twice
    assert.throws(() => t.engine.answerTask(run.id, id, 'Large'), /no open question/);
  } finally {
    await t.cleanup();
  }
});

test('a blocked report, retried with Try again, can finish on the next turn', () => {
  const { s, run, task, done } = store();
  try {
    const agent = s.getAgent(run.id, 'a')!;
    s.updateTask(run.id, task.id, { status: 'doing' });
    applyOutcome(s, run, agent, s.getTask(run.id, task.id)!, 'work', parseReport('<report>{"status":"blocked","summary":"npm install failed: no network."}</report>'), noMerge);
    assert.equal(s.getTask(run.id, task.id)!.status, 'blocked');
    s.updateTask(run.id, task.id, { status: 'todo', question: null }); // what Try again does (engine test above)
    s.updateTask(run.id, task.id, { status: 'doing' });
    applyOutcome(s, run, agent, s.getTask(run.id, task.id)!, 'work', parseReport('<report>{"status":"done","summary":"Installed it."}</report>'), noMerge);
    assert.equal(s.getTask(run.id, task.id)!.status, 'review');
  } finally {
    done();
  }
});

test('a question in a fix round keeps the reviewer’s notes and its round count; the answer sends it back as a fix', async () => {
  const t = setup();
  try {
    const run = await t.engine.createRun({ task: 'x', providerId: 'mock', teamSize: 2 });
    const r = t.store.getRun(run.id)!;
    const task = t.store.getTasks(run.id).find((x) => x.reviewer)!;
    const agent = t.store.getAgent(run.id, task.assignee!)!;
    t.store.updateTask(run.id, task.id, { status: 'doing', attempts: 1, note: 'Make the heading bigger.' });
    applyOutcome(t.store, r, agent, t.store.getTask(run.id, task.id)!, 'fix', parseReport('<report>{"status":"done","summary":"Done.","question":"How big?"}</report>'), noMerge);
    let cur = t.store.getTask(run.id, task.id)!;
    assert.equal(cur.status, 'blocked');
    assert.equal(cur.note, 'Make the heading bigger.');
    t.engine.answerTask(run.id, task.id, '32px');
    cur = t.store.getTask(run.id, task.id)!;
    assert.equal(cur.status, 'changes');
    assert.equal(cur.attempts, 1);
    assert.equal(cur.note, 'Make the heading bigger.');
  } finally {
    await t.cleanup();
  }
});

test('only a sentence that asks counts: links and code with "?" in them do not hold a task', () => {
  assert.equal(asksSomething('Open http://localhost:5173/?tab=1 to see it.'), false);
  assert.equal(asksSomething('Use `a ?? b` for the default.'), false);
  assert.equal(asksSomething('Should the button be blue?'), true);
  assert.equal(asksSomething('**Which one?** I can do either.'), true);
  assert.equal(asksSomething('どちらにしますか？'), true);
  assert.equal(asksSomething('Which one ("small" or "large")? I can do either.'), true);
});

test('an offer to do more is not a question: a finished task with "Want me to add tests too?" goes on to review', () => {
  assert.equal(asksSomething('Done! Want me to add tests too?'), false);
  assert.equal(asksSomething('Would you like me to add a dark mode? Happy to.'), false);
  assert.equal(asksSomething('**Shall I** deploy it?'), false);
  assert.equal(asksSomething('It works. Which colour should the button be? Want me to add more?'), true, 'a real question next to an offer still asks');
  assert.equal(asksSomething('How hard should the computer be? Easy, Medium or Unbeatable?'), true, 'the demo run’s question still holds its task');
  const { s, run, task, done } = store();
  try {
    const agent = s.getAgent(run.id, 'a')!;
    s.updateTask(run.id, task.id, { status: 'doing' });
    applyOutcome(s, run, agent, s.getTask(run.id, task.id)!, 'work', parseReport('<report>{"status":"done","summary":"Built it.","messages":[{"to":"user","body":"Done! Want me to add tests too?"}]}</report>'), noMerge);
    const t = s.getTask(run.id, task.id)!;
    assert.equal(t.status, 'review');
    assert.equal(t.question, null);
  } finally {
    done();
  }
});

test('a question the person already answered (while the turn was running) is not opened again', () => {
  const { s, run, task, done } = store();
  try {
    const agent = s.getAgent(run.id, 'a')!;
    const q = 'How hard should the computer be?';
    s.updateTask(run.id, task.id, { status: 'doing', answers: [{ question: q, answer: 'Medium', at: 1 }] });
    const before = s.getMessages(run.id).length;
    applyOutcome(s, run, agent, s.getTask(run.id, task.id)!, 'work', parseReport(`<report>{"status":"done","summary":"Built it.","question":"${q}"}</report>`), noMerge);
    const t = s.getTask(run.id, task.id)!;
    assert.equal(t.status, 'review');
    assert.equal(t.question, null);
    assert.equal(s.getMessages(run.id).length, before, 'the answered question is not sent to the person again');
  } finally {
    done();
  }
});

test('answering a task blocked at the review limit starts the round count again, even with a question open', async () => {
  const t = setup();
  try {
    const run = await t.engine.createRun({ task: 'x', providerId: 'mock', teamSize: 2 });
    const max = t.store.getRun(run.id)!.settings.maxFixCycles;
    const task = t.store.getTasks(run.id).find((x) => x.reviewer)!;
    t.store.updateTask(run.id, task.id, { status: 'blocked', attempts: max + 1, question: 'Which layout?', note: 'Not approved after 3 reviews.' });
    t.engine.answerTask(run.id, task.id, 'Two columns');
    const cur = t.store.getTask(run.id, task.id)!;
    assert.equal(cur.status, 'changes');
    assert.equal(cur.attempts, 0, 'the next "changes" review must not block it again straight away');
  } finally {
    await t.cleanup();
  }
});

test('a question asked on a turn that could not move the task is still recorded and sent', async () => {
  // The person edits main/ while T1's turn runs, so the turn can't merge: its question must not be lost.
  class EditsMain extends QuestionTeam {
    override async run(req: ProviderRequest) {
      if (!/## Your turn: T1/.test(req.prompt)) return super.run(req);
      writeFileSync(join(req.cwd!, '..', '..', 'main', 'GOAL.md'), 'edited by hand\n');
      const res = await super.run(req);
      return { ...res, text: `<file path="GOAL.md">\n# Goal, by the asker\n</file>\n${res.text}` };
    }
  }
  const team = new EditsMain();
  const t = setup({ extra: [team] });
  try {
    const run = await t.engine.createRun({ task: 'tic-tac-toe', providerId: 'questions' });
    await t.engine.start(run.id);
    await t.engine.waitForLoop(run.id);
    assert.match(t.store.getTask(run.id, 'T1')!.question ?? '', /How hard/);
    assert.ok(t.store.getMessages(run.id).some((m) => m.to === 'user' && /How hard/.test(m.body)));
  } finally {
    await t.cleanup();
  }
});

test('a briefing shows the open question on the task, and every recorded answer in the run', () => {
  const { s, run, task, done } = store();
  try {
    s.updateTask(run.id, task.id, { question: 'Which colour?', answers: [{ question: 'Which size?', answer: 'Large', at: 1 }] });
    const tasks = s.getTasks(run.id);
    const b = buildBriefing({ kind: 'work', agent: s.getAgent(run.id, 'a')!, task: tasks[0], tasks, agents: s.getAgents(run.id), inbox: [], workspace: '' });
    assert.match(b, /## Answers from the person[\s\S]*T1: Which size\?\n\s*Answer: Large/);
    assert.match(b, /still waiting for the person's answer[^\n]*Which colour\?/i);
  } finally {
    done();
  }
});

test('a database from before questions were recorded opens with none', () => {
  const home = mkdtempSync(join(tmpdir(), 'oz-q-old-'));
  try {
    const db = new DatabaseSync(join(home, 'state.db'));
    db.exec(`CREATE TABLE tasks (run_id TEXT NOT NULL, id TEXT NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'work', assignee TEXT, reviewer TEXT, status TEXT NOT NULL, depends_on TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, note TEXT, created_by TEXT NOT NULL, position INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (run_id, id))`);
    db.exec(`INSERT INTO tasks VALUES ('r1','T1','t','','work',NULL,NULL,'blocked','[]',0,'old note','planner',0,0)`);
    db.close();
    const s = new Store(join(home, 'state.db'));
    const t = s.getTask('r1', 'T1')!;
    assert.equal(t.question, null);
    assert.deepEqual(t.answers, []);
    s.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('a reviewer that takes over a review is asked once too, before the task waits for the person', () => {
  const { s, run, task, done } = store();
  try {
    s.addAgent({ runId: run.id, id: 'c', name: 'C', role: '', prompt: '' } as never);
    s.updateTask(run.id, task.id, { status: 'review' });
    // B was asked about its unclear review, then left; C reviews now
    s.addEvent(run.id, 'turn.end', { kind: 'review', status: 'done', verdict: null, unclear: 'asked', ask: 'Orchez couldn’t tell...' }, { agentId: 'b', taskId: task.id });
    const unclear = parseReport('<report>{"status":"done","summary":"Hmm.","review":{"verdict":"mostly fine"}}</report>');
    const out = applyOutcome(s, run, s.getAgent(run.id, 'c')!, s.getTask(run.id, task.id)!, 'review', unclear, noMerge);
    assert.equal(out.asked, true, 'C is asked');
    assert.equal(s.getTask(run.id, task.id)!.status, 'review');
  } finally {
    done();
  }
});

test('the run report keeps each agent’s latest remark on a task', () => {
  const { s, run, task, done } = store();
  try {
    s.updateTask(run.id, task.id, { status: 'done' });
    s.addEvent(run.id, 'turn.end', { kind: 'review', status: 'done', verdict: 'approve', remark: 'Footer tight.' }, { agentId: 'b', taskId: task.id });
    s.addEvent(run.id, 'turn.end', { kind: 'review', status: 'done', verdict: 'approve', remark: 'Footer fine now.' }, { agentId: 'b', taskId: task.id });
    s.addEvent(run.id, 'turn.end', { kind: 'work', status: 'done', remark: 'Mine.' }, { agentId: 'a', taskId: task.id });
    assert.deepEqual(runReport(s, run.id).remarks.map((r) => [r.by, r.text]), [['b', 'Footer fine now.'], ['a', 'Mine.']]);
  } finally {
    done();
  }
});
