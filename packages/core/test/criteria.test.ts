import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClaudeCliProvider, PLANNER_READ_STEPS, acceptanceBriefing, lintCriteria, normalizePlan, parityWording, planTeam, protocolInstructions } from '../src/index.ts';
import { GOOD_CRITERIA, PlannerScript, Q1, Q2, Q4, S0_CRITERIA, planWith } from './s0b-helpers.ts';

// Acceptance criteria that name the reference and compare against it. In the S0 benchmark every
// Q1 run wrote "a deprecated argument with help is still marked", the opposite of what options
// do without help, and the checklist ticked it (benchmark/quality-after-s0/RESULTS.md).


test('parity wording: the Q1 issue asks to match options; Q2 and Q4 do not', () => {
  assert.match(parityWording(Q1)!, /in the same way that there is for options/);
  assert.equal(parityWording(Q2), null);
  assert.equal(parityWording(Q4), null);
  assert.match(parityWording('Make `--name` work just like `--title` does.')!, /just like/);
  // "Unlike" is not "like", and wishes, versions and issue numbers aren't parity (review findings).
  assert.equal(parityWording('Unlike regular parameters it is added automatically.'), null);
  for (const goal of ['I would like to have a --json flag.', 'It should behave the same as before the upgrade.', 'An error similar to #1234 shows up.', 'Keep it consistent with the docs.']) assert.equal(parityWording(goal), null, goal);
});

test('criteria are objects with a reference and a check; plain strings still work', () => {
  const { plan } = normalizePlan(
    {
      agents: [{ id: 'maker', name: 'Maker' }, { id: 'checker', name: 'Checker' }],
      tasks: [{ title: 'Do it', assignee: 'maker', reviewer: 'checker' }],
      acceptance: [
        'Arguments show their help text',
        {
          text: '  A deprecated argument shows (DEPRECATED) in its help row, with or without help text ',
          reference: 'Option.get_help_extra in src/click/core.py adds "deprecated" even when help is None',
          check: 'Declare a deprecated option and a deprecated argument, both without help; compare their rows side by side',
        },
        { criterion: 'The docs say arguments take help', how: 'read docs/arguments.md' },
        { text: '' },
      ],
    },
    'goal',
  );
  assert.deepEqual(plan.acceptance, [
    { text: 'Arguments show their help text' },
    {
      text: 'A deprecated argument shows (DEPRECATED) in its help row, with or without help text',
      reference: 'Option.get_help_extra in src/click/core.py adds "deprecated" even when help is None',
      check: 'Declare a deprecated option and a deprecated argument, both without help; compare their rows side by side',
    },
    { text: 'The docs say arguments take help', check: 'read docs/arguments.md' },
  ]);
});

test('the criteria self-check catches what the Q1 runs got wrong', () => {
  // What every S0 Q1 run wrote: true, ticked, and the wrong way round.
  const s0 = [{ text: 'A deprecated argument with help text is still clearly marked as deprecated.', check: 'run --help on a deprecated argument with help' }];
  const findings = lintCriteria(Q1, s0);
  assert.ok(findings.some((f) => /asks for parity \("We are now open to a PR for adding a help kwarg to arguments in the same way that there is for options/.test(f)), findings.join('\n'));

  // With the reference read from the code, the narrow wording is caught on its own.
  const narrow = [
    {
      text: 'A deprecated argument with help text is still clearly marked as deprecated.',
      reference: 'An option marked deprecated shows "(DEPRECATED)" in its help row even with no help text (Option.get_help_extra)',
      check: 'Declare a deprecated option and argument the same way and compare both help rows',
    },
  ];
  assert.deepEqual(lintCriteria(Q1, narrow), [
    'A1 covers fewer cases than its reference: the reference also covers the case without it ("An option marked deprecated shows "(DEPRECATED)" in its help row even with no help text (Option.get_help_extra)"). Take over every case.',
  ]);

  // The right way round passes.
  const right = [{ ...narrow[0], text: 'A deprecated argument shows (DEPRECATED) in its help row, with or without help text, as an option does.' }];
  assert.deepEqual(lintCriteria(Q1, right), []);

  // A reference whose check doesn't compare, and a criterion nobody could try.
  assert.deepEqual(lintCriteria('Fix the crash.', [{ text: 'It works', reference: 'Option dedents help (Option.__init__)', check: 'run the cli' }, { text: 'Nothing else breaks' }]), [
    'A1 names a reference, but its "check" doesn\'t compare the new behaviour with the reference\'s.',
    'A2 has no "check": say how to try it and what it must show.',
  ]);
  // No criteria at all is not sent back (planners without them, the demo).
  assert.deepEqual(lintCriteria(Q1, []), []);
  // "compare" alone is a comparison (review finding: `compar\b` never matched it).
  assert.deepEqual(lintCriteria('x', [{ text: 'Same dedent', reference: 'Option dedents help (Option.__init__)', check: 'declare an option and an argument with indented help and compare the output' }]), []);
});

test('a planner that can read opens the project read-only, and its prompt asks for references read from the code', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oz-plan-read-'));
  try {
    const p = new PlannerScript([planWith(GOOD_CRITERIA)]);
    const res = await planTeam(p, Q1, { project: 'Python project: click', projectDir: dir });
    assert.equal(p.requests.length, 1);
    const req = p.requests[0];
    assert.equal(req.readOnly, true);
    assert.equal(req.textOnly, undefined);
    assert.equal(req.cwd, dir);
    assert.equal(req.maxSteps, PLANNER_READ_STEPS);
    assert.match(req.prompt, /You can open the project's files yourself \(Read, Grep, Glob\)/);
    assert.match(req.prompt, new RegExp(`You have at most ${PLANNER_READ_STEPS} tool steps: stop reading well before that, and end with the JSON answer alone`));
    assert.match(req.prompt, /Give each of these a "reference": what the reference does today in exactly that case, and where \(file and function\)/);
    assert.match(req.prompt, /runs both side by side and compares what they show/);
    assert.match(req.prompt, /Write a parity criterion in the reference's direction/);
    assert.match(req.prompt, /Does each "reference" say what the code does today \(you read it\)/);
    // S0b-Q4-r1 wrote the issue's suggestion ("only inside type-checking blocks") into a criterion.
    assert.match(req.prompt, /Say what the result must do, not how to build it\. When the job suggests a way to do it .*don't copy that way into a criterion/);
    assert.deepEqual(res.plan.acceptance, GOOD_CRITERIA);
    assert.deepEqual(res.warnings.filter((w) => w.startsWith('Acceptance criteria')), []);

    // A chat provider, or a run without a project, plans text-only and says it couldn't read.
    const chat = new PlannerScript([planWith(GOOD_CRITERIA)]);
    chat.kind = 'chat';
    await planTeam(chat, Q1, { project: 'Python project: click', projectDir: dir });
    assert.equal(chat.requests[0].textOnly, true);
    assert.equal(chat.requests[0].readOnly, undefined);
    assert.match(chat.requests[0].prompt, /\(not read: the maker confirms it first\)/);
    const noProject = new PlannerScript([planWith(GOOD_CRITERIA)]);
    await planTeam(noProject, 'make a page the same way as the home page', {});
    assert.equal(noProject.requests[0].textOnly, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('criteria that fail the self-check go back to the planner once, with its own answer and the findings', async () => {
  const p = new PlannerScript([planWith(S0_CRITERIA), planWith(GOOD_CRITERIA)]);
  const res = await planTeam(p, Q1, { project: 'click' });
  assert.equal(p.requests.length, 2);
  assert.match(p.requests[1].prompt, /Your previous answer:\n\{"title":"Help for arguments"/);
  assert.match(p.requests[1].prompt, /Its acceptance criteria need another pass:\n- The job asks for parity/);
  assert.match(p.requests[1].prompt, /- A2 has no "check"/);
  assert.deepEqual(res.plan.acceptance, GOOD_CRITERIA);
  assert.deepEqual(res.warnings.filter((w) => w.startsWith('Acceptance criteria')), []);
  assert.equal(res.usage?.costUsd, 0.02, 'both calls are counted');
});

test('failure paths: criteria still weak after the retry are kept with warnings; an unreadable retry keeps the first plan', async () => {
  const twice = new PlannerScript([planWith(S0_CRITERIA)]);
  const weak = await planTeam(twice, Q1, { project: 'click' });
  assert.equal(twice.requests.length, 2, 'only one retry');
  assert.equal(weak.fallback, false);
  assert.deepEqual(weak.plan.acceptance, S0_CRITERIA.map((text) => ({ text })));
  assert.ok(weak.warnings.some((w) => w.startsWith('Acceptance criteria: The job asks for parity')));

  // A provider error on the retry keeps the first plan too, instead of failing the run.
  const erring = new PlannerScript([planWith(S0_CRITERIA)]);
  const run = erring.run.bind(erring);
  erring.run = async (req) => {
    if (erring.requests.length === 1) {
      erring.requests.push(req);
      throw new Error('Claude Code reported an error: overloaded');
    }
    return run(req);
  };
  const survived = await planTeam(erring, Q1, { project: 'click' });
  assert.equal(survived.fallback, false);
  assert.equal(survived.plan.title, 'Help for arguments');
  assert.ok(survived.warnings.some((w) => w.startsWith('Acceptance criteria: The job asks for parity')));
  // A retry that comes back worse (its criteria gone) doesn't replace the first plan.
  const worse = await planTeam(new PlannerScript([planWith(S0_CRITERIA), planWith([])]), Q1, { project: 'click' });
  assert.deepEqual(worse.plan.acceptance, S0_CRITERIA.map((text) => ({ text })));

  const garbled = new PlannerScript([planWith(S0_CRITERIA), 'Sorry, here is my thinking but no JSON']);
  const kept = await planTeam(garbled, Q1, { project: 'click' });
  assert.equal(kept.fallback, false, 'not the generic two-person team');
  assert.equal(kept.plan.title, 'Help for arguments');
  assert.ok(kept.warnings.some((w) => w.startsWith('Acceptance criteria:')));
});

test('Claude Code plans with read-only tools: no Write, Edit or Bash, and no accepted edits', () => {
  const args = new ClaudeCliProvider('claude').buildArgs({ system: 's', prompt: 'p', readOnly: true, cwd: '/tmp/x', maxSteps: 30 });
  const tools = args[args.indexOf('--tools') + 1];
  assert.equal(tools, 'Read,Glob,Grep');
  assert.ok(args.includes('--restricted'));
  assert.ok(!args.includes('acceptEdits'));
  assert.ok(!args.includes('--allowedTools'));
  assert.equal(args[args.indexOf('--max-turns') + 1], '30');
  // textOnly still wins: no tools at all.
  const text = new ClaudeCliProvider('claude').buildArgs({ system: 's', prompt: 'p', readOnly: true, textOnly: true });
  assert.equal(text[text.indexOf('--tools') + 1], '');
});

test('briefings show each reference and check; makers confirm the reference in the code, checks compare side by side', () => {
  const criteria = [
    { id: 'A1', text: 'Arguments show help', check: 'run --help' },
    { id: 'A2', ...GOOD_CRITERIA[1] },
  ];
  const make = acceptanceBriefing(criteria, 'make');
  assert.match(make, /- A2: A deprecated argument shows \(DEPRECATED\).*\n {2}Reference today: Option\.get_help_extra .*\n {2}Check: declare a deprecated option/);
  assert.match(make, /read the code of each reference above and confirm what it does today in each case/);
  for (const role of ['review', 'check'] as const) {
    const b = acceptanceBriefing(criteria, role);
    assert.match(b, /run the new thing and the reference set up the same way, side by side, in every case the reference covers \(with and without the optional values\)/);
    assert.doesNotMatch(b, /confirm what it does today/);
  }
  // Without a reference there is nothing to compare: the briefing stays as it was.
  const plain = acceptanceBriefing([{ id: 'A1', text: 'Arguments show help' }], 'review');
  assert.doesNotMatch(plain, /Reference today|side by side/);
});


test('a read-only planner\'s answer is its final reply, not its narration (review finding)', async () => {
  const fake = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), 'oz-narrate-'));
  process.env.FAKE_CLAUDE_MODE = 'narrate';
  try {
    const p = new ClaudeCliProvider(fake, 30_000, () => false);
    const read = await p.run({ system: 's', prompt: 'p', readOnly: true, cwd: dir, maxSteps: 30 });
    assert.equal(read.text, '{"title": "Final plan"}');
    // A work turn keeps every text block, as before (its report may come before a last remark).
    const work = await p.run({ system: 's', prompt: 'p', cwd: dir });
    assert.match(work.text, /^Looking at/);
  } finally {
    delete process.env.FAKE_CLAUDE_MODE;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a final check given to an agent the plan never defined gets that agent, not the maker’s own eyes (S0b-Q4-r1)', () => {
  // What the S0b-Q4-r1 planner returned: one builder, and a final check for a "checker" it didn't define.
  const { plan, warnings } = normalizePlan(
    {
      agents: [{ id: 'builder', name: 'Builder', role: 'Removes the dependency.' }],
      tasks: [
        { title: 'Remove the runtime dependency', assignee: 'builder' },
        { title: 'Check the whole result', assignee: 'checker', check: true, dependsOn: [1] },
      ],
    },
    'goal',
  );
  assert.deepEqual(plan.agents.map((a) => a.id), ['builder', 'checker']);
  assert.equal(plan.tasks[1].assignee, 'checker');
  assert.ok(warnings.some((w) => /added Checker/.test(w)), warnings.join('\n'));
  // A plain work task with an unknown owner still goes to a teammate, as before.
  const work = normalizePlan({ agents: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }], tasks: [{ title: 'Build', assignee: 'nobody' }] }, 'goal');
  assert.deepEqual(work.plan.agents.map((a) => a.id), ['a', 'b']);
});

// A turn that can't run code (Windows without the Claude Code sandbox, Linux without bubblewrap,
// checks turned off) can't see a criterion work. Reading alone never ticks it met (met means a
// check saw it work, report.ts), and not being able to run it never makes it not met: it stays
// open, which the report shows as "No check confirmed".
test('a check that can’t run code leaves open what only running could confirm, and the system prompt and the briefing say the same', () => {
  const criteria = [{ id: 'A1', text: 'The bar shows 50% at half way' }];
  const system = protocolInstructions('agentic', { verifying: true, acceptance: true, canRunCode: false });
  assert.match(system, /reading alone never makes a criterion met/);
  assert.match(system, /Leave out every criterion only running could confirm: it stays open for the person/);
  assert.doesNotMatch(system, /otherwise false/, 'no rule that turns an unrun criterion into "not met"');
  for (const role of ['review', 'check'] as const) {
    const blind = acceptanceBriefing(criteria, role, { canRunCode: false });
    assert.match(blind, /Leave out of "acceptance" each one only running could confirm: it stays open for the person/);
    assert.match(blind, /Mark one not met only when the code or its tests clearly don’t do it, never only because you couldn’t run it/);
    assert.doesNotMatch(blind, /tick each criterion from reading|with what you ran and saw|Approve only when every criterion this task covers is met/);
    assert.doesNotMatch(acceptanceBriefing(criteria, role, { canRunCode: true }), /can’t run code/);
  }
  assert.match(acceptanceBriefing(criteria, 'review', { canRunCode: false }), /Go through each criterion this task covers by reading the code and its tests\. Approve when that shows the code does what each criterion this task covers asks/);
  assert.doesNotMatch(acceptanceBriefing(criteria, 'make', { canRunCode: false }), /can’t run code/);
  // A criterion with a reference is compared by reading, not by running both.
  const parity = [{ id: 'A1', text: 'Options show (deprecated) like arguments', reference: 'click/core.py Option.get_help_record' }];
  const read = acceptanceBriefing(parity, 'check', { canRunCode: false });
  assert.match(read, /read the new code and the reference’s code side by side/);
  assert.doesNotMatch(read, /run the new thing and the reference/);
  assert.match(acceptanceBriefing(parity, 'check', { canRunCode: true }), /run the new thing and the reference/);
  // The example shows a criterion met from a recorded run, not only a "not met" to copy.
  assert.match(system, /"acceptance": \[\{"id": "A1", "met": true/);
  // The page Orchez opened is seen work: a criterion it shows is met, in both texts.
  const paged = protocolInstructions('agentic', { verifying: true, acceptance: true, canRunCode: false, pageShown: true });
  assert.match(paged, /"met" is true only when a run Orchez recorded on exactly this code, or the page Orchez opened for you at the start of this turn, shows it work/);
  // The page is a snapshot from the start of the turn: a fix made after it isn't on it.
  assert.match(paged, /not a criterion whose code you changed after/);
  assert.doesNotMatch(system, /page Orchez opened for you at the start of this turn/);
  for (const role of ['review', 'check'] as const) {
    const page = acceptanceBriefing(criteria, role, { canRunCode: false, pageShown: true });
    assert.match(page, /Tick met a criterion that page shows working and whose code you didn’t change afterwards/);
    assert.match(page, /Leave out of "acceptance" each one only running could confirm/);
    assert.doesNotMatch(acceptanceBriefing(criteria, role, { canRunCode: false }), /page shows/);
  }
  // A turn that can run code keeps the rule as it was.
  for (const canRunCode of [true, undefined]) {
    const runs = protocolInstructions('agentic', { verifying: true, acceptance: true, canRunCode });
    assert.match(runs, /"met" is true only when you saw it work on this turn or in a run Orchez recorded on exactly this code; otherwise false/);
    assert.doesNotMatch(runs, /reading alone never makes a criterion met/);
  }
});
