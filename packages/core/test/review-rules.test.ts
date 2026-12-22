import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseReport, type Provider, type ProviderRequest } from '../src/index.ts';
import { setup } from './helpers.ts';

function scripted(id: string, reply: (req: ProviderRequest, n: number) => string): Provider & { calls: ProviderRequest[] } {
  const calls: ProviderRequest[] = [];
  return {
    id, label: id, kind: 'chat', billing: 'none', defaultModel: null, calls,
    available: async () => ({ ok: true, detail: '' }),
    run: async (req) => {
      calls.push(req);
      return { text: reply(req, calls.length) };
    },
  };
}

test('a review with no verdict is not approval: the reviewer is asked again, then the task waits for the user', async () => {
  const p = scripted('noverdict', (req) => {
    if (/Your turn: REVIEW/.test(req.prompt)) return '<report>{"status":"done","summary":"I found three serious bugs; the board is broken."}</report>';
    return '<file path="x.txt">\nx\n</file><report>{"status":"done","summary":"built"}</report>';
  });
  const t = setup({ extra: [p] });
  try {
    const run = await t.engine.createRun({ task: 'job', providerId: 'mock', teamSize: 2 });
    t.store.updateRun(run.id, { providerId: 'noverdict' });
    await t.engine.start(run.id);
    const t1 = t.store.getTask(run.id, 'T1')!;
    assert.notEqual(t1.status, 'done', 'never approved without a verdict');
    assert.equal(t1.status, 'blocked');
    assert.match(t1.note ?? '', /review was unclear twice \(there was no verdict\)/);
    // what it said is kept for the person, whole
    assert.match(t1.note ?? '', /summary "I found three serious bugs; the board is broken\."/);
    const reviews = p.calls.filter((c) => /Your turn: REVIEW T1/.test(c.prompt));
    assert.equal(reviews.length, 2, 'asked once more, then stopped asking');
    assert.match(reviews[1].prompt, /Orchez couldn't tell what your review found: there was no verdict/);
    assert.equal(t.store.getRun(run.id)!.status, 'paused');
  } finally {
    await t.cleanup();
  }
});

test('a garbled review whose report only says "done" is not approval either', async () => {
  const p = scripted('garbled', (req) => {
    if (/Your turn: REVIEW/.test(req.prompt)) return '<report>{"status": "done", "summary": "Looks "fine" to me"}</report>';
    return '<file path="x.txt">\nx\n</file><report>{"status":"done","summary":"built"}</report>';
  });
  const t = setup({ extra: [p] });
  try {
    const run = await t.engine.createRun({ task: 'job', providerId: 'mock', teamSize: 2 });
    t.store.updateRun(run.id, { providerId: 'garbled' });
    await t.engine.start(run.id);
    assert.notEqual(t.store.getTask(run.id, 'T1')!.status, 'done');
  } finally {
    await t.cleanup();
  }
});

test('a missing verdict with notes is unclear, not approval; an empty review is none; the verdict words read as themselves', () => {
  assert.equal(parseReport('<report>{"status":"done","summary":"s","review":{"notes":"great"}}</report>').review?.verdict, 'unclear');
  assert.equal(parseReport('<report>{"status":"done","summary":"s","review":{"verdict":"","notes":"x"}}</report>').review?.verdict, 'unclear');
  assert.equal(parseReport('<report>{"status":"done","summary":"s","review":{"verdict":""}}</report>').review, null);
  assert.equal(parseReport('<report>{"status":"done","summary":"s","review":{"verdict":"approve"}}</report>').review?.verdict, 'approve');
  assert.equal(parseReport('<report>{"status":"done","summary":"s","review":{"verdict":"needs work"}}</report>').review?.verdict, 'changes');
  assert.equal(parseReport('<report>{"status":"done","summary":"s","review":{"verdict":"looks fine"}}</report>').review?.verdict, 'unclear');
});

test('removing a reviewer hands its reviews to another teammate instead of approving them', async () => {
  const t = setup();
  try {
    const run = await t.engine.createRun({ task: 'job', providerId: 'mock', teamSize: 3 });
    t.store.updateTask(run.id, 'T1', { status: 'review' });
    assert.equal(t.store.getTask(run.id, 'T1')!.reviewer, 'reviewer');
    await t.engine.removeAgent(run.id, 'reviewer');
    const t1 = t.store.getTask(run.id, 'T1')!;
    assert.equal(t1.status, 'review', 'still waiting for a review');
    assert.equal(t1.reviewer, 'tester', 'reviewed by a teammate who did not write it');
  } finally {
    await t.cleanup();
  }
});

test('removing the only possible reviewer sends the task to "Needs you", never to done', async () => {
  const t = setup();
  try {
    const run = await t.engine.createRun({ task: 'job', providerId: 'mock', teamSize: 2 });
    t.store.updateTask(run.id, 'T1', { status: 'review' });
    const rev = t.store.getTask(run.id, 'T1')!.reviewer!;
    await t.engine.removeAgent(run.id, rev);
    const t1 = t.store.getTask(run.id, 'T1')!;
    assert.equal(t1.status, 'blocked');
    assert.match(t1.note ?? '', /reviewer/i);
  } finally {
    await t.cleanup();
  }
});
