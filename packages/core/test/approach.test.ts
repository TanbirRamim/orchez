import { test } from 'node:test';
import assert from 'node:assert/strict';
import { approachBriefing, parseApproach, parseReport, suggestedApproach } from '../src/index.ts';
import { setup } from './helpers.ts';
import { Q1, Q2, Q4, Team, project } from './s0b-helpers.ts';

// The job's suggested approach is one option, not an order. In the S0 benchmark every Q4 run
// followed rich's issue literally and broke typing.get_type_hints (benchmark/quality-after-s0).


test('suggestedApproach finds the Q4 issue’s proposal and nothing in Q1 or Q2', () => {
  assert.match(suggestedApproach(Q4)!, /this can be removed by moving all the imports into type checking blocks/);
  assert.equal(suggestedApproach(Q1), null);
  assert.equal(suggestedApproach(Q2), null);
  assert.match(suggestedApproach('The crash. I suggest wrapping the call in a try block.')!, /^I suggest wrapping the call in a try block\.$/);
  assert.equal(suggestedApproach('Clicking save does nothing.'), null);
  // How to see the bug is not how to fix it (review finding).
  assert.equal(suggestedApproach('The crash can be reproduced by adding --verbose.'), null);
  assert.equal(suggestedApproach('I hit this by using pandas 2.2.'), null);
});

test('approach briefings: makers weigh alternatives and record a probe; reviews see the record and probe side effects', () => {
  const s = suggestedApproach(Q4)!;
  const make = approachBriefing(s, 'make', null);
  assert.match(make, /^## The job suggests how to do it\n"Rich currently/);
  assert.match(make, /Treat that as one option, not an order/);
  assert.match(make, /typing\.get_type_hints/);
  assert.match(make, /"approach": \{"picked": "\.\.\.", "alternatives": \["\.\.\."\], "probe"/);
  const record = parseApproach({ picked: 'a bound TypeVar for Progress.__enter__', alternatives: ['Self under TYPE_CHECKING'], probe: 'get_type_hints(Progress.__enter__) works on 3.8 and 3.13', why: 'TYPE_CHECKING-only Self makes get_type_hints raise NameError' })!;
  const review = approachBriefing(s, 'review', record);
  assert.match(review, /The maker picked: a bound TypeVar for Progress\.__enter__ \(over: Self under TYPE_CHECKING\)\./);
  assert.match(review, /It probed: get_type_hints/);
  assert.match(review, /a regression even when the job suggested that approach\. If you find one, ask for changes, naming a better option; don't approve it with a concern\./);
  assert.match(approachBriefing(s, 'review', null), /The maker did not record how it weighed this approach/);
  assert.match(approachBriefing(s, 'check', null), /report it as a blocking concern and add a task/);
});

test('parseApproach: an object, a sentence, or nothing', () => {
  assert.deepEqual(parseApproach('kept the suggested TYPE_CHECKING import'), { picked: 'kept the suggested TYPE_CHECKING import', alternatives: [], probe: '', why: '' });
  assert.deepEqual(parseApproach({ chosen: 'x', alternatives: 'y', reason: 'z' }), { picked: 'x', alternatives: ['y'], probe: '', why: 'z' });
  assert.equal(parseApproach({ alternatives: ['y'] }), null);
  assert.equal(parseApproach(['x']), null);
  assert.equal(parseApproach(undefined), null);
  assert.equal(parseReport('<report>{"status":"done","summary":"s","approach":{"picked":"TypeVar","probe":"ran it"}}</report>').approach?.picked, 'TypeVar');
});

test('in a run: the maker weighs the suggested approach, its record reaches the review, and a job without a suggestion gets no section', async () => {
  for (const [task, suggested] of [
    ['Make the app greet. This can be fixed by replacing the print with a logging call.', true],
    ['Make the app greet with hello.', false],
  ] as const) {
    const agent = new Team();
    const t = setup({ extra: [agent] });
    const p = await project();
    try {
      const run = await t.engine.createRun({ task, providerId: 'team', project: p.dir });
      assert.equal(agent.requests[0].readOnly, true, 'the planner read the project');
      await t.engine.start(run.id);
      await t.engine.waitForLoop(run.id);
      assert.equal(t.store.getRun(run.id)!.status, 'done');
      const make = agent.requests.find((r) => /## Your turn: T1/.test(r.prompt))!;
      const review = agent.requests.find((r) => /## Your turn: REVIEW/.test(r.prompt))!;
      if (suggested) {
        assert.match(make.prompt, /## The job suggests how to do it\n"This can be fixed by replacing the print with a logging call\."\nTreat that as one option/);
        assert.match(review.prompt, /The maker picked: a print call \(over: logging\)\.\nIt probed: ran it, saw hello\nWhy: simplest, no side effect/);
        const end = t.store.eventsOfType(run.id, 'turn.end').find((e) => e.data.kind !== 'review')!;
        assert.equal((end.data.approach as { picked: string }).picked, 'a print call');
      } else {
        assert.doesNotMatch(make.prompt + review.prompt, /The job suggests how to do it/);
      }
    } finally {
      await t.cleanup();
      p.done();
    }
  }
});

