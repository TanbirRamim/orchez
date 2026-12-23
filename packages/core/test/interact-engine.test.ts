import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { PLANNER_MARKER, Workspace, runReport, type PageCheck, type PageRenderer, type PageTry, type Provider, type ProviderRequest, type Step } from '../src/index.ts';
import { setup } from './helpers.ts';
import { WORDINGS } from './wordings.ts';

/**
 * Maker builds index.html (T1), Checker reviews it and runs the final check (T2). Both of
 * Checker's turns ask Orchez to try the page. `replies` decides what each turn says.
 */
class Team implements Provider {
  id = 'team';
  label = 'Team';
  kind = 'agentic' as const;
  billing = 'none' as const;
  defaultModel = null;
  readonly requests: ProviderRequest[] = [];
  /** What the fix turn found in its folder. */
  readonly sawShot: boolean[] = [];
  constructor(
    private replies: { review?: (n: number) => string; check?: (n: number, req: ProviderRequest) => string | Promise<string> } = {},
    /** The plan's tasks; by default T1 has a reviewer and T2 is the final check. */
    private tasks?: unknown[],
  ) {}
  async available() {
    return { ok: true, detail: '' };
  }
  private n = { review: 0, check: 0 };
  async run(req: ProviderRequest) {
    this.requests.push(req);
    if (req.system.includes(PLANNER_MARKER)) {
      const plan = {
        agents: [
          { id: 'maker', name: 'Maker', role: 'Builds the page.' },
          { id: 'checker', name: 'Checker', role: 'Checks it.' },
          { id: 'writer', name: 'Writer', role: 'Writes the help.' },
        ],
        tasks: this.tasks ?? [
          { title: 'Build the grid', description: 'index.html', assignee: 'maker', reviewer: 'checker' },
          { title: 'Final check', description: 'Try it.', assignee: 'checker', reviewer: null, dependsOn: [1], check: true },
        ],
      };
      return { text: '```json\n' + JSON.stringify(plan) + '\n```' };
    }
    if (/## Your turn: REVIEW T1/.test(req.prompt)) return { text: this.replies.review?.(this.n.review++) ?? approve };
    if (/This is a check task/.test(req.prompt)) return { text: (await this.replies.check?.(this.n.check++, req)) ?? checked };
    if (/## Your turn: FIX T1/.test(req.prompt)) this.sawShot.push(existsSync(join(req.cwd!, '.orchez', 'failed-step.jpg')));
    if (/Details: help\.md/.test(req.prompt)) writeFileSync(join(req.cwd!, 'help.md'), '# How to play\n');
    else if (/Details: app\.js/.test(req.prompt)) writeFileSync(join(req.cwd!, 'app.js'), `// keys\n// ${this.requests.length}\n`);
    else if (/Details: index\.html and app\.js/.test(req.prompt)) {
      writeFileSync(join(req.cwd!, 'index.html'), '<!doctype html><title>Grid</title><nav><a href="about.html">About</a></nav><div id="grid"></div><script src="app.js"></script>');
      writeFileSync(join(req.cwd!, 'app.js'), '// keys\n');
    } else if (/Details: about\.html/.test(req.prompt)) writeFileSync(join(req.cwd!, 'about.html'), '<p>About</p>');
    else if (/Details: data\.json/.test(req.prompt)) writeFileSync(join(req.cwd!, 'data.json'), '{"n": 3}');
    else if (/Details: remove app\.js/.test(req.prompt)) rmSync(join(req.cwd!, 'app.js'), { force: true });
    else if (/Details: logo\.png/.test(req.prompt)) {
      writeFileSync(join(req.cwd!, 'logo.png'), 'png');
      writeFileSync(join(req.cwd!, 'favicon.ico'), 'ico');
    }
    else if (/Details: footer/.test(req.prompt)) writeFileSync(join(req.cwd!, 'index.html'), '<!doctype html><title>Grid</title><div id="grid"></div><footer>(c)</footer>');
    else writeFileSync(join(req.cwd!, 'index.html'), '<!doctype html><title>Grid</title><div id="grid"></div><script src="app.js"></script>');
    return { text: '<report>{"status":"done","summary":"Built it."}</report>' };
  }
}

const STEPS = [{ press: 'ArrowRight' }, { expect: { selector: '#cell-1', state: 'focused' } }];
const approve = `<report>{"status":"done","summary":"Works.","review":{"verdict":"approve","notes":""},"verified":{"method":"interacted","how":"Arrow keys move the cursor."},"interact":${JSON.stringify(STEPS)}}</report>`;
const checked = `<report>{"status":"done","summary":"All good.","review":{"verdict":"approve"},"verified":{"method":"interacted","how":"Pressed keys."},"interact":${JSON.stringify(STEPS)}}</report>`;

const view = { entry: 'index.html', title: 'Grid', text: '', headings: [], controls: [], imageProblems: [], errors: [], blocked: [], views: [] } satisfies PageCheck;

/** A renderer whose tries pass or fail as `outcomes` says, one per call, writing real files for the screenshots. */
function renderer(outcomes: PageTry['outcome'][] | ((steps: Step[], n: number) => PageTry['outcome'])) {
  const calls: { dir: string; entry: string; steps: Step[]; shotsDir?: string }[] = [];
  const r: PageRenderer = {
    async check() {
      return view;
    },
    async tryPage(dir, entry, steps, opts = {}) {
      calls.push({ dir, entry, steps, shotsDir: opts.shotsDir });
      const outcome = (typeof outcomes === 'function' ? outcomes(steps, calls.length - 1) : outcomes[calls.length - 1]) ?? 'passed';
      if (opts.shotsDir) {
        mkdirSync(opts.shotsDir, { recursive: true });
        for (let i = 0; i <= steps.length; i++) writeFileSync(join(opts.shotsDir, `${i}.jpg`), 'jpeg');
      }
      const fail = outcome === 'failed';
      return {
        entry,
        outcome,
        steps: [
          { n: 0, label: 'Open index.html', ok: outcome !== 'error', shot: '0.jpg' },
          ...(outcome === 'error' ? [] : [{ n: 1, label: 'Press ArrowRight', ok: true, shot: '1.jpg' }, { n: 2, label: 'Expect #cell-1 to be focused', ok: !fail, shot: '2.jpg', ...(fail ? { error: '#cell-1 is not focused (focus is on the page)' } : {}) }]),
        ],
        skipped: outcome === 'error' ? steps.length : 0,
        error: outcome === 'error' ? 'Chrome stopped while Orchez was trying the page' : null,
        errors: [],
        blocked: [],
        ms: 5,
      };
    },
  };
  return { r, calls };
}

const warnings = (t: ReturnType<typeof setup>, runId: string) => t.store.eventsAfter(runId, 0, 9999).filter((e) => e.type === 'run.warning').map((e) => String(e.data.message));

test('steps that pass make the check count as tried, and the run ends Tested', async () => {
  const team = new Team();
  const { r, calls } = renderer(['passed', 'passed']);
  const t = setup({ extra: [team], renderer: r });
  try {
    const run = await t.engine.createRun({ task: 'a keyboard grid', providerId: 'team' });
    // the planner hears Orchez can press keys for the checkers
    assert.match(team.requests[0].prompt, /click, type and press keys/);
    await t.engine.start(run.id);
    await t.engine.waitForLoop(run.id);
    const done = t.store.getRun(run.id)!;
    assert.equal(done.status, 'done', done.statusNote ?? '');
    // the checker was told how to ask
    const review = team.requests.find((q) => /## Your turn: REVIEW T1/.test(q.prompt))!;
    assert.match(review.system, /"interact"/);
    // Orchez tried the steps on the checker's own worktree, after its turn
    assert.equal(calls.length, 2);
    assert.ok(calls[0].dir.endsWith(join('worktrees', 'checker')));
    assert.deepEqual(calls[0].steps, [
      { do: 'press', key: 'ArrowRight', times: 1 },
      { do: 'expect', selector: '#cell-1', state: 'focused', timeoutMs: 2000 },
    ]);
    // screenshots live in the run folder, outside every worktree
    assert.ok(calls[0].shotsDir!.startsWith(join(done.workspace, 'checks') + sep), calls[0].shotsDir);
    const report = runReport(t.store, run.id);
    assert.equal(report.tested, true);
    assert.deepEqual(report.notVerified, []);
    assert.deepEqual(
      report.verified.map((v) => [v.taskId, v.method]),
      [
        ['T1', 'interacted'],
        ['T2', 'interacted'],
      ],
    );
    const tried = report.verified[0].interaction!;
    assert.equal(tried.outcome, 'passed');
    assert.deepEqual(
      tried.steps.map((s) => [s.n, s.ok, s.shot]),
      [
        [0, true, '0.jpg'],
        [1, true, '1.jpg'],
        [2, true, '2.jpg'],
      ],
    );
    assert.ok(existsSync(join(done.workspace, 'checks', tried.id!, '2.jpg')));
    assert.match(done.statusNote ?? '', /checks ran the work or opened the page|tried/);
  } finally {
    await t.cleanup();
  }
});

test('an approved review whose step fails sends the work back with the step and its screenshot', async () => {
  const team = new Team();
  const { r, calls } = renderer(['failed', 'passed', 'passed']);
  const t = setup({ extra: [team], renderer: r });
  try {
    const run = await t.engine.createRun({ task: 'a keyboard grid', providerId: 'team' });
    await t.engine.start(run.id);
    await t.engine.waitForLoop(run.id);
    const done = t.store.getRun(run.id)!;
    assert.equal(done.status, 'done', done.statusNote ?? '');
    assert.equal(calls.length, 3);
    // the first review approved, but T1 went back to Maker with the failing step
    const back = t.store.eventsAfter(run.id, 0, 9999).find((e) => e.type === 'task.updated' && e.taskId === 'T1' && e.data.status === 'changes')!;
    assert.ok(back, 'T1 was sent back');
    assert.match(String(back.data.note), /step 2 failed: Expect #cell-1 to be focused\. #cell-1 is not focused/);
    assert.ok(warnings(t, run.id).some((w) => /Checker approved T1, but a step Orchez tried on the page failed/.test(w)));
    // the fix turn found the screenshot of the failed step, and was told where it is
    assert.deepEqual(team.sawShot, [true]);
    const fix = team.requests.find((q) => /## Your turn: FIX T1/.test(q.prompt))!;
    assert.match(fix.prompt, /\.orchez\/failed-step\.jpg/);
    assert.match(fix.prompt, /The reviewer asked for these changes:\nOrchez tried the page as Checker asked/);
    // the fixer may push back when the step, not the page, was wrong
    assert.match(fix.prompt, /If the page is right and the step expected the wrong thing/);
    // the next review was shown the steps it asked for, to ask again
    const second = team.requests.filter((q) => /## Your turn: REVIEW T1/.test(q.prompt))[1];
    assert.match(second.prompt, /Last time, Orchez tried these steps/);
    assert.match(second.prompt, /"key":"ArrowRight"/);
    // the turn that failed records the try, with the failing step's screenshot
    const failedEnd = t.store.eventsOfType(run.id, 'turn.end').find((e) => (e.data.interaction as { outcome?: string } | undefined)?.outcome === 'failed')!;
    assert.equal(failedEnd.data.verdict, 'changes');
    // T1 counts as tried: the review that approved it had passing steps
    const report = runReport(t.store, run.id);
    assert.deepEqual(
      report.verified.map((v) => [v.taskId, v.method]),
      [
        ['T1', 'interacted'],
        ['T2', 'interacted'],
      ],
    );
    // the failed try is in the report too, under T1's tries
    assert.deepEqual(
      report.tries.filter((x) => x.taskId === 'T1').map((x) => x.outcome),
      ['failed', 'passed'],
    );
    // nothing was left in the worktree
    assert.ok(!existsSync(join(done.workspace, 'worktrees', 'maker', '.orchez')));
  } finally {
    await t.cleanup();
  }
});

/** run6-broken-final: the build task has no reviewer, so only the final check can catch a bug in it. */
const UNREVIEWED = [
  { title: 'Build the grid', description: 'index.html', assignee: 'maker', reviewer: null },
  { title: 'Final check', description: 'Try it.', assignee: 'checker', reviewer: null, dependsOn: [1], check: true },
];
/** What the checker said in run6 while the bug was there: still working on it, messaging the builder. */
const stillChecking = `<report>{"status":"in_progress","summary":"The arrow keys don't reach the game.","messages":[{"to":"maker","body":"Please remove the capture-phase key handler."}],"verified":{"method":"read","how":"Read it."},"interact":${JSON.stringify(STEPS)}}</report>`;
const taskEvents = (t: ReturnType<typeof setup>, runId: string, id: string) => t.store.eventsAfter(runId, 0, 9999).filter((e) => e.type === 'task.updated' && e.taskId === id);

test('a failing final check sends the finished build task back to its owner, and passes after the fix', async () => {
  const team = new Team({ check: (n) => (n === 0 ? stillChecking : checked) }, UNREVIEWED);
  const { r, calls } = renderer(['failed', 'passed']);
  const t = setup({ extra: [team], renderer: r });
  try {
    const run = await t.engine.createRun({ task: 'a keyboard grid', providerId: 'team' });
    await t.engine.start(run.id);
    await t.engine.waitForLoop(run.id);
    const done = t.store.getRun(run.id)!;
    // no human step: the run finishes on its own, and the check tried the page
    assert.equal(done.status, 'done', done.statusNote ?? '');
    assert.equal(calls.length, 2);
    assert.equal(done.tested, true);
    // T1 was done, and the check reopened it for Maker as a fix round, with the failing step
    const back = taskEvents(t, run.id, 'T1').find((e) => e.data.status === 'changes')!;
    assert.ok(back, 'T1 was sent back');
    assert.equal(back.data.assignee, 'maker');
    assert.match(String(back.data.note), /Checker's check \(T2\) sent T1 back/);
    assert.match(String(back.data.note), /step 2 failed: Expect #cell-1 to be focused\. #cell-1 is not focused/);
    // the fix round counts on the check, not on the build task's review rounds
    assert.equal(t.store.getTask(run.id, 'T2')!.attempts, 1);
    assert.equal(t.store.getTask(run.id, 'T1')!.attempts, 0);
    // the fix turn found the screenshot of the failed step
    assert.deepEqual(team.sawShot, [true]);
    const fix = team.requests.find((q) => /## Your turn: FIX T1/.test(q.prompt))!;
    assert.match(fix.prompt, /\.orchez\/failed-step\.jpg/);
    // the check waited for the fix, then asked again with the steps from last time
    assert.ok(taskEvents(t, run.id, 'T2').some((e) => e.data.status === 'todo' && /Sent T1 back to Maker/.test(String(e.data.note))));
    const again = team.requests.filter((q) => /## Your turn: (FIX )?T2/.test(q.prompt))[1];
    assert.match(again.prompt, /Last time, Orchez tried these steps/);
    // nothing waited for the person
    assert.ok(!t.store.eventsAfter(run.id, 0, 9999).some((e) => e.type === 'task.updated' && e.data.status === 'blocked'));
    assert.deepEqual(runReport(t.store, run.id).requests, []);
    // the try that sent T1 back is recorded on T2's turn
    const sent = t.store.eventsOfType(run.id, 'turn.end').find((e) => e.data.sentBack === 'T1');
    assert.ok(sent, 'turn.end says what it sent back');
  } finally {
    await t.cleanup();
  }
});

test('a final check that keeps failing stops within the run’s fix rounds, under Needs you', async () => {
  const team = new Team({ check: () => stillChecking }, UNREVIEWED);
  const { r, calls } = renderer(['failed', 'failed', 'failed', 'failed', 'failed']);
  const t = setup({ extra: [team], renderer: r });
  try {
    const run = await t.engine.createRun({ task: 'a keyboard grid', providerId: 'team', settings: { maxFixCycles: 1 } });
    await t.engine.start(run.id);
    await t.engine.waitForLoop(run.id);
    // one fix round (the limit), then the second failure waits for the person
    assert.equal(calls.length, 2);
    assert.equal(t.store.getTask(run.id, 'T1')!.status, 'done');
    const t2 = t.store.getTask(run.id, 'T2')!;
    assert.equal(t2.status, 'blocked');
    assert.equal(t2.attempts, 2);
    assert.match(t2.note ?? '', /step 2 failed/);
    assert.match(t2.note ?? '', /T2 already sent work back 1 time \(this run allows 1 fix round\)/);
    assert.equal(t.store.getRun(run.id)!.status, 'paused');
  } finally {
    await t.cleanup();
  }
});

test('a failing final check also sends back reviewed work, and the review sees the steps that failed', async () => {
  const team = new Team();
  const { r, calls } = renderer(['passed', 'failed', 'passed', 'passed']);
  const t = setup({ extra: [team], renderer: r });
  try {
    const run = await t.engine.createRun({ task: 'a keyboard grid', providerId: 'team' });
    await t.engine.start(run.id);
    await t.engine.waitForLoop(run.id);
    const done = t.store.getRun(run.id)!;
    assert.equal(done.status, 'done', done.statusNote ?? '');
    assert.equal(calls.length, 4);
    assert.ok(taskEvents(t, run.id, 'T1').some((e) => e.data.status === 'changes' && /sent T1 back/.test(String(e.data.note))));
    // the fix went through its review again, and that review was shown the final check's steps
    const reviews = team.requests.filter((q) => /## Your turn: REVIEW T1/.test(q.prompt));
    assert.equal(reviews.length, 2);
    assert.match(reviews[1].prompt, /Last time, Orchez tried these steps/);
    // one round sent back by the check, counted on the check
    assert.equal(t.store.getTask(run.id, 'T2')!.attempts, 1);
  } finally {
    await t.cleanup();
  }
});

test('a check task with nobody else to send to goes back to its checker', async () => {
  // The checker built the page itself, so the fix is its own.
  const team = new Team({ check: (n) => (n === 0 ? checked : checked) }, [
    { title: 'Build the grid', description: 'index.html', assignee: 'checker', reviewer: null },
    { title: 'Final check', description: 'Try it.', assignee: 'checker', reviewer: null, dependsOn: [1], check: true },
  ]);
  const { r, calls } = renderer(['failed', 'passed']);
  const t = setup({ extra: [team], renderer: r });
  try {
    const run = await t.engine.createRun({ task: 'a keyboard grid', providerId: 'team' });
    await t.engine.start(run.id);
    await t.engine.waitForLoop(run.id);
    assert.equal(t.store.getRun(run.id)!.status, 'done', t.store.getRun(run.id)!.statusNote ?? '');
    assert.equal(calls.length, 2);
    assert.ok(!taskEvents(t, run.id, 'T1').some((e) => e.data.status === 'changes'));
    const back = taskEvents(t, run.id, 'T2').find((e) => e.data.status === 'changes');
    assert.match(String(back?.data.note), /step 2 failed/);
    assert.equal(t.store.getTask(run.id, 'T2')!.attempts, 1);
  } finally {
    await t.cleanup();
  }
});

test('a check task can send work back by reading, naming the task, without a try', async () => {
  const plan = [
    { title: 'Build the grid', description: 'index.html', assignee: 'maker', reviewer: null },
    { title: 'Write the help text', description: 'help.md', assignee: 'maker', reviewer: null },
    { title: 'Final check', description: 'Try it.', assignee: 'checker', reviewer: null, dependsOn: [1, 2], check: true },
  ];
  const readOnly = (n: number) =>
    n === 0
      ? '<report>{"status":"done","summary":"The grid swallows the arrow keys.","review":{"verdict":"changes"},"sendBack":{"task":"T1","notes":"Remove the capture-phase keydown handler at the end of index.html."},"verified":{"method":"read","how":"Read it."}}</report>'
      : checked;
  for (const [name, reply] of [
    ['sendBack field', readOnly],
    // run6: the checker said "changes" in a review block on its check task
    ['review verdict on a check task', (n: number) => (n === 0 ? '<report>{"status":"in_progress","summary":"Bug in T1.","review":{"verdict":"changes","notes":"Remove the capture-phase keydown handler (T1)."},"sendBack":"T1"}</report>' : checked)],
  ] as const) {
    const team = new Team({ check: reply }, plan);
    const { r } = renderer(['passed']);
    const t = setup({ extra: [team], renderer: r });
    try {
      const run = await t.engine.createRun({ task: 'a keyboard grid', providerId: 'team' });
      await t.engine.start(run.id);
      await t.engine.waitForLoop(run.id);
      assert.equal(t.store.getRun(run.id)!.status, 'done', `${name}: ${t.store.getRun(run.id)!.statusNote}`);
      const back = taskEvents(t, run.id, 'T1').find((e) => e.data.status === 'changes');
      assert.match(String(back?.data.note), /Remove the capture-phase keydown handler/, name);
      // only the named task went back: not the help text, and the check didn't keep it for itself
      assert.ok(!taskEvents(t, run.id, 'T2').some((e) => e.data.status === 'changes'), name);
      assert.ok(!taskEvents(t, run.id, 'T3').some((e) => e.data.status === 'changes'), name);
      assert.ok(taskEvents(t, run.id, 'T3').some((e) => e.data.status === 'todo' && /Sent T1 back to Maker/.test(String(e.data.note))), name);
    } finally {
      await t.cleanup();
    }
  }
});

test('a failing check with several possible tasks sends back the one that last changed the page', async () => {
  const plan = [
    { title: 'Build the grid', description: 'index.html', assignee: 'maker', reviewer: null },
    { title: 'Write the help text', description: 'help.md', assignee: 'writer', reviewer: null },
    { title: 'Final check', description: 'Try it.', assignee: 'checker', reviewer: null, dependsOn: [1, 2], check: true },
  ];
  const team = new Team({ check: (n) => (n === 0 ? stillChecking : checked) }, plan);
  const { r } = renderer(['failed', 'passed']);
  const t = setup({ extra: [team], renderer: r });
  try {
    const run = await t.engine.createRun({ task: 'a keyboard grid', providerId: 'team' });
    await t.engine.start(run.id);
    await t.engine.waitForLoop(run.id);
    assert.equal(t.store.getRun(run.id)!.status, 'done', t.store.getRun(run.id)!.statusNote ?? '');
    // T1 and T2 both finished before the check, but only T1 changed index.html
    assert.ok(taskEvents(t, run.id, 'T1').some((e) => e.data.status === 'changes'));
    assert.ok(!taskEvents(t, run.id, 'T2').some((e) => e.data.status === 'changes'));
    assert.ok(!taskEvents(t, run.id, 'T3').some((e) => e.data.status === 'changes'));
  } finally {
    await t.cleanup();
  }
});

test('steps Orchez could not run never send work back, and the claim to have tried is not believed', async () => {
  for (const [name, review, outcomes, warn] of [
    ['invalid steps', approve.replace(JSON.stringify(STEPS), '[{"eval":"alert(1)"}]'), [] as PageTry['outcome'][], /asked Orchez to try the page, but step 1 has an unknown action/],
    ['Chrome died', approve, ['error', 'passed'] as PageTry['outcome'][], /Could not try index.html: Chrome stopped/],
  ] as const) {
    const team = new Team({ review: () => review });
    const { r } = renderer([...outcomes]);
    const t = setup({ extra: [team], renderer: r });
    try {
      const run = await t.engine.createRun({ task: 'a keyboard grid', providerId: 'team' });
      await t.engine.start(run.id);
      await t.engine.waitForLoop(run.id);
      assert.equal(t.store.getRun(run.id)!.status, 'done', name);
      assert.ok(!t.store.eventsAfter(run.id, 0, 9999).some((e) => e.type === 'task.updated' && e.taskId === 'T1' && e.data.status === 'changes'), `${name}: nothing sent back`);
      assert.ok(warnings(t, run.id).some((w) => warn.test(w)), `${name}: ${warnings(t, run.id).join(' | ')}`);
      const report = runReport(t.store, run.id);
      const t1 = report.verified.find((v) => v.taskId === 'T1');
      // "interacted" without a passing try: what's left is the page Orchez opened
      assert.equal(t1?.method, 'rendered', name);
      assert.match(t1!.downgraded ?? '', /did not try the page/);
    } finally {
      await t.cleanup();
    }
  }
});

test('a try that only looked (expect, no click, type or key) does not count as trying the page', async () => {
  const look = `<report>{"status":"done","summary":"Fine.","review":{"verdict":"approve","notes":""},"verified":{"method":"read","how":"read it"},"interact":[{"expect":{"text":"Grid"}}]}</report>`;
  const team = new Team({ review: () => look });
  const { r, calls } = renderer(['passed', 'passed']);
  const t = setup({ extra: [team], renderer: r });
  try {
    const run = await t.engine.createRun({ task: 'a keyboard grid', providerId: 'team' });
    await t.engine.start(run.id);
    await t.engine.waitForLoop(run.id);
    assert.equal(calls.length, 2, 'the steps still ran');
    const review = t.store.eventsOfType(run.id, 'turn.end').find((e) => e.taskId === 'T1' && e.data.kind === 'review')!;
    assert.equal((review.data.verified as { method: string }).method, 'read');
    // the final check pressed a key after it, so it covers the build
    const report = runReport(t.store, run.id);
    assert.deepEqual(report.verified.map((v) => [v.taskId, v.method, v.inFinalCheck ?? null]), [['T1', 'interacted', 'T2'], ['T2', 'interacted', null]]);
  } finally {
    await t.cleanup();
  }
});

test('with checks off, steps are not tried', async () => {
  const team = new Team();
  const { r, calls } = renderer([]);
  const t = setup({ extra: [team], renderer: r });
  try {
    const run = await t.engine.createRun({ task: 'a keyboard grid', providerId: 'team', settings: { verify: false } });
    await t.engine.start(run.id);
    await t.engine.waitForLoop(run.id);
    assert.equal(calls.length, 0);
    assert.ok(warnings(t, run.id).some((w) => /checks are turned off/.test(w)));
  } finally {
    await t.cleanup();
  }
});

test('the screenshots of a try are not in the result the team merges', async () => {
  const team = new Team();
  const { r } = renderer(['passed', 'passed']);
  const t = setup({ extra: [team], renderer: r });
  try {
    const run = await t.engine.createRun({ task: 'a keyboard grid', providerId: 'team' });
    await t.engine.start(run.id);
    await t.engine.waitForLoop(run.id);
    const ws = t.store.getRun(run.id)!.workspace;
    assert.ok(!existsSync(join(ws, 'main', 'checks')));
    assert.ok(readFileSync(join(ws, 'main', 'index.html'), 'utf8').includes('Grid'));
  } finally {
    await t.cleanup();
  }
});

test('a how-to-play note with no reviewer is covered by the final check, so the run is Tested', async () => {
  // run5-final: the planner gave the note no reviewer, and the run ended "Partly tested".
  const plan = [
    { title: 'Build the grid', description: 'index.html', assignee: 'maker', reviewer: 'checker' },
    { title: 'Write how to play', description: 'help.md', assignee: 'writer', reviewer: null },
    { title: 'Final check', description: 'Try it.', assignee: 'checker', reviewer: null, dependsOn: [1], check: true },
  ];
  const team = new Team({}, plan);
  const { r } = renderer(['passed', 'passed']);
  const t = setup({ extra: [team], renderer: r });
  try {
    const run = await t.engine.createRun({ task: 'a keyboard grid', providerId: 'team' });
    // the planner's final check now waits for the note too
    assert.deepEqual(t.store.getTask(run.id, 'T3')!.dependsOn, ['T1', 'T2']);
    await t.engine.start(run.id);
    await t.engine.waitForLoop(run.id);
    const done = t.store.getRun(run.id)!;
    assert.equal(done.status, 'done', done.statusNote ?? '');
    const report = runReport(t.store, run.id);
    assert.deepEqual(report.notVerified, []);
    const note = report.verified.find((v) => v.taskId === 'T2')!;
    assert.equal(note.method, 'interacted');
    assert.equal(note.inFinalCheck, 'T3');
    assert.equal(note.by, 'checker');
    assert.match(done.statusNote ?? '', /checks ran the work or opened the page/);
    // reviewed work still counts by its own review
    assert.equal(report.verified.find((v) => v.taskId === 'T1')!.inFinalCheck ?? null, null);
  } finally {
    await t.cleanup();
  }
});

test('the final check covers only what it ran after, and only as well as it checked', async () => {
  // A final check that only read: the note it covers counts as read too.
  const plan = [
    { title: 'Build the grid', description: 'index.html', assignee: 'maker', reviewer: 'checker' },
    { title: 'Write how to play', description: 'help.md', assignee: 'writer', reviewer: null },
    { title: 'Final check', description: 'Try it.', assignee: 'checker', reviewer: null, dependsOn: [1, 2], check: true },
  ];
  const team = new Team({ check: () => '<report>{"status":"done","summary":"Read it all.","review":{"verdict":"approve"},"verified":{"method":"read","how":"Read the files."}}</report>' }, plan);
  const { r } = renderer(['passed']);
  const t = setup({ extra: [team], renderer: r });
  try {
    const run = await t.engine.createRun({ task: 'a keyboard grid', providerId: 'team' });
    await t.engine.start(run.id);
    await t.engine.waitForLoop(run.id);
    const report = runReport(t.store, run.id);
    assert.deepEqual(report.notVerified.map((v) => [v.taskId, v.method, v.inFinalCheck ?? null]).sort(), [
      ['T2', 'read', 'T3'],
      ['T3', 'read', null],
    ]);
    // a note changed after the check isn't covered by it: it was done by hand, nobody checked it
    t.store.updateTask(run.id, 'T2', { status: 'changes' });
    t.store.addEvent(run.id, 'turn.end', { kind: 'fix', status: 'done', summary: 'Rewrote it.' }, { taskId: 'T2', agentId: 'writer' });
    t.store.updateTask(run.id, 'T2', { status: 'done' });
    const after = runReport(t.store, run.id).notVerified.find((v) => v.taskId === 'T2')!;
    assert.equal(after.inFinalCheck ?? null, null);
    assert.equal(after.method, 'none');
  } finally {
    await t.cleanup();
  }
});

test('work approved by reading counts as tried when the final check tried the page after it', async () => {
  const readOnly = '<report>{"status":"done","summary":"Read it.","review":{"verdict":"approve","notes":""},"verified":{"method":"read","how":"Read index.html."}}</report>';
  const team = new Team({ review: () => readOnly });
  const { r } = renderer(() => 'passed');
  const t = setup({ extra: [team], renderer: r });
  try {
    const run = await t.engine.createRun({ task: 'a keyboard grid', providerId: 'team' });
    await t.engine.start(run.id);
    await t.engine.waitForLoop(run.id);
    const report = runReport(t.store, run.id);
    const t1 = report.verified.find((v) => v.taskId === 'T1');
    assert.ok(t1, `T1 is not only read: ${JSON.stringify(report.notVerified)}`);
    assert.equal(t1.method, 'interacted');
    assert.equal(t1.inFinalCheck, 'T2');
    assert.deepEqual(report.notVerified, []);
  } finally {
    await t.cleanup();
  }
});

test('when the fault may be the checker’s own work, nothing of anyone else’s is reopened', async () => {
  // The checker built the page (T1); Maker only wrote the help (T2). A failing step is in T1.
  const plan = [
    { title: 'Build the grid', description: 'index.html', assignee: 'checker', reviewer: null },
    { title: 'Write the help text', description: 'help.md', assignee: 'maker', reviewer: null },
    { title: 'Final check', description: 'Try it.', assignee: 'checker', reviewer: null, dependsOn: [1, 2], check: true },
  ];
  for (const [name, first] of [
    ['a failing try', checked],
    ['naming its own task', '<report>{"status":"done","summary":"Broken.","sendBack":{"task":"T1","notes":"The arrows do nothing."}}</report>'],
  ] as const) {
    const team = new Team({ check: (n) => (n === 0 ? first : checked) }, plan);
    const { r } = renderer(['failed', 'passed']);
    const t = setup({ extra: [team], renderer: r });
    try {
      const run = await t.engine.createRun({ task: 'a keyboard grid', providerId: 'team' });
      await t.engine.start(run.id);
      await t.engine.waitForLoop(run.id);
      assert.equal(t.store.getRun(run.id)!.status, 'done', `${name}: ${t.store.getRun(run.id)!.statusNote}`);
      assert.ok(!taskEvents(t, run.id, 'T2').some((e) => e.data.status === 'changes'), `${name}: Maker's help was not reopened`);
      assert.ok(taskEvents(t, run.id, 'T3').some((e) => e.data.status === 'changes'), `${name}: the check went back to its checker`);
    } finally {
      await t.cleanup();
    }
  }
});

test('a check that ended blocked and was marked done by hand vouches for nothing', async () => {
  const team = new Team({ check: () => stillChecking.replace('"in_progress"', '"done"') }, UNREVIEWED);
  const { r } = renderer(['failed', 'failed', 'failed']);
  const t = setup({ extra: [team], renderer: r });
  try {
    const run = await t.engine.createRun({ task: 'a keyboard grid', providerId: 'team', settings: { maxFixCycles: 1 } });
    await t.engine.start(run.id);
    await t.engine.waitForLoop(run.id);
    assert.equal(t.store.getTask(run.id, 'T2')!.status, 'blocked');
    // the person follows the note: "mark T2 done if the check is wrong"
    t.store.updateTask(run.id, 'T2', { status: 'done' });
    const report = runReport(t.store, run.id);
    assert.deepEqual(report.verified, []);
    assert.deepEqual(report.notVerified.map((v) => [v.taskId, v.method, v.inFinalCheck ?? null]).sort(), [
      ['T1', 'none', null],
      ['T2', 'none', null],
    ]);
    assert.equal(report.tested, false);
  } finally {
    await t.cleanup();
  }
});

test('a check with a question for the person waits for the answer instead of sending work back', async () => {
  const ask = `<report>{"status":"done","summary":"Arrows broken?","question":"Should the cursor wrap around the edges?","sendBack":{"task":"T1","notes":"The cursor stops at the edge."}}</report>`;
  const team = new Team({ check: () => ask }, UNREVIEWED);
  const { r } = renderer([]);
  const t = setup({ extra: [team], renderer: r });
  try {
    const run = await t.engine.createRun({ task: 'a keyboard grid', providerId: 'team' });
    await t.engine.start(run.id);
    await t.engine.waitForLoop(run.id);
    const t2 = t.store.getTask(run.id, 'T2')!;
    assert.equal(t2.status, 'blocked');
    assert.match(t2.question ?? '', /wrap around/);
    assert.ok(!taskEvents(t, run.id, 'T1').some((e) => e.data.status === 'changes'));
    assert.equal(t.store.getRun(run.id)!.status, 'paused');
  } finally {
    await t.cleanup();
  }
});

test('a check whose turn could not merge (unsaved changes in main/) keeps its failed try for the next turn', async () => {
  const team = new Team({ check: (n) => (n === 0 ? stillChecking : checked) }, UNREVIEWED);
  const { r, calls } = renderer(['failed', 'passed']);
  let main = '';
  // During the check's turn, the person leaves a file in main/ that the checker also wrote.
  const tryPage = r.tryPage!.bind(r);
  r.tryPage = async (dir, entry, steps, opts) => {
    if (calls.length === 0) {
      writeFileSync(join(dir, 'notes.md'), 'checker notes\n');
      writeFileSync(join(main, 'notes.md'), 'my own notes\n');
    }
    return tryPage(dir, entry, steps, opts);
  };
  const t = setup({ extra: [team], renderer: r });
  try {
    const run = await t.engine.createRun({ task: 'a keyboard grid', providerId: 'team' });
    main = join(run.workspace, 'main');
    await t.engine.start(run.id);
    await t.engine.waitForLoop(run.id);
    assert.equal(t.store.getRun(run.id)!.status, 'paused');
    const end = t.store.eventsOfType(run.id, 'turn.end').filter((e) => e.taskId === 'T2').at(-1)!;
    assert.equal((end.data.interaction as { outcome: string }).outcome, 'failed');
    // the person moves the file away and resumes: the check runs again with the steps that failed
    rmSync(join(main, 'notes.md'));
    await t.engine.start(run.id);
    await t.engine.waitForLoop(run.id);
    const again = team.requests.filter((q) => /This is a check task/.test(q.prompt))[1];
    assert.match(again.prompt, /Last time, Orchez tried these steps/);
  } finally {
    await t.cleanup();
  }
});

/** A check turn that reports done after a passing try, with `extra` in its report. */
const doneWith = (extra: string, summary = 'Tried it.') => `<report>{"status":"done","summary":${JSON.stringify(summary)},"verified":{"method":"interacted","how":"Pressed keys."},"interact":${JSON.stringify(STEPS)},${extra}}</report>`;
/** A check turn with these report fields; `tried` null asks Orchez to try nothing. */
const checkReply = (fields: Record<string, unknown>, tried: 'passed' | 'failed' | 'error' | null = 'passed', status = 'done') =>
  `<report>${JSON.stringify({ status, summary: 'Tried it.', verified: { method: tried ? 'interacted' : 'read', how: 'Pressed keys.' }, ...(tried ? { interact: STEPS } : {}), ...fields })}</report>`;

/** Runs UNREVIEWED with the check's replies, every try passing; returns the run's ending. */
async function checkRun(check: (n: number) => string, outcomes: PageTry['outcome'][] | ((steps: Step[], n: number) => PageTry['outcome']) = () => 'passed') {
  const team = new Team({ check }, UNREVIEWED);
  const { r } = renderer(outcomes);
  const t = setup({ extra: [team], renderer: r });
  const run = await t.engine.createRun({ task: 'a keyboard grid', providerId: 'team' });
  await t.engine.start(run.id);
  await t.engine.waitForLoop(run.id);
  const ends = t.store.eventsOfType(run.id, 'turn.end').filter((e) => e.taskId === 'T2');
  return { t, team, run: t.store.getRun(run.id)!, t1: taskEvents(t, run.id, 'T1'), t2: taskEvents(t, run.id, 'T2'), ends, check: t.store.getTask(run.id, 'T2')!, report: runReport(t.store, run.id), warnings: warnings(t, run.id) };
}

/** Every free text a report gave: the verdict as written unless it is one of the verdict words, and its notes. */
function saidIn(w: { report: Record<string, unknown>; verdict: string | null }): string[] {
  const out: string[] = [];
  const rv = w.report.review as { verdict?: string; notes?: string } | undefined;
  if (rv?.verdict && w.verdict === 'unclear') out.push(rv.verdict);
  if (rv?.notes) out.push(rv.notes);
  return out;
}

test('every wording through the engine: a clean pass reopens nothing and uses no round, unclear is asked once and reopens nothing, and nothing said is dropped', async () => {
  // The checker says the same on every turn: the worst case. A row whose try fails is a finding by
  // the try alone and has tests of its own below.
  const rows = WORDINGS.filter((w) => w.tried !== 'failed');
  for (const w of rows) {
    const x = await checkRun(() => checkReply(w.report, w.tried));
    try {
      const name = `${w.name} (${w.decision})`;
      const reopened = x.t1.some((e) => e.data.status === 'changes');
      const asks = x.t2.filter((e) => /Orchez couldn't tell what your check found/.test(String(e.data.note ?? '')));
      if (w.decision === 'clean') {
        assert.equal(x.run.status, 'done', `${name}: ${x.run.statusNote}`);
        assert.ok(!reopened, `${name}: nothing reopened`);
        assert.ok(!x.t2.some((e) => e.data.status === 'changes'), `${name}: the check was not sent back`);
        assert.equal(x.check.attempts, 0, `${name}: no round`);
        // only "approve" vouches; a check that said nothing reopens nothing but doesn't vouch
        if (w.tried === 'passed') assert.equal(x.report.tested, w.vouches, name);
        // notes beside the approval are a remark the person sees
        for (const s of saidIn(w)) assert.ok(x.report.remarks.some((r) => r.text === s && r.taskId === 'T2'), `${name}: remark "${s}" shown`);
      } else if (w.decision === 'unclear') {
        assert.equal(x.run.status, 'done', `${name}: ${x.run.statusNote}`);
        assert.ok(!reopened, `${name}: nothing of anyone else's reopened`);
        assert.equal(asks.length, 1, `${name}: asked exactly once`);
        assert.equal(x.check.attempts, 0, `${name}: no round`);
        assert.ok(x.ends.every((e) => e.data.found === true), `${name}: never vouches`);
        assert.equal(x.report.tested, false, name);
        // everything it said is quoted in the warning, whole
        const warning = x.warnings.find((m) => /was unclear again/.test(m));
        assert.ok(warning, `${name}: a warning`);
        for (const s of saidIn(w)) assert.ok(warning!.includes(JSON.stringify(s)), `${name}: "${s}" in ${warning}`);
        // and so is every sendBack entry, as it was written
        const sb = w.report.sendBack;
        if (w.problems && sb !== undefined && !Array.isArray(sb)) assert.ok(warning!.includes(JSON.stringify(typeof sb === 'string' ? sb : JSON.stringify(sb))), `${name}: the entry in ${warning}`);
      } else {
        // a "changes" verdict: a finding every time, so the check ends under Needs you, with what it said
        const notes = [...x.t1, ...x.t2].map((e) => String(e.data.note ?? '')).join('\n');
        for (const s of saidIn(w)) assert.ok(notes.includes(s), `${name}: "${s}" reached a note`);
        assert.equal(reopened, w.to === 'T1', `${name}: T1 reopened only when named`);
        assert.ok(x.ends.every((e) => e.data.found === true), name);
      }
    } finally {
      await x.t.cleanup();
    }
  }
});

test('a check that is unclear says it, once: the ask quotes what it sent and says exactly what to send', async () => {
  const x = await checkRun((n) => (n === 0 ? checkReply({ review: { verdict: 'approve', notes: '' }, sendBack: { task: 'T9', notes: 'Score lost' } }) : checked));
  try {
    assert.equal(x.run.status, 'done', x.run.statusNote ?? '');
    const asked = x.t2.find((e) => e.data.status === 'changes');
    const note = String(asked?.data.note);
    assert.match(note, /it approved and also listed problems\. You sent/);
    assert.match(note, /sendBack "\{\\"task\\":\\"T9\\",\\"notes\\":\\"Score lost\\"\}"/);
    // a task id the board doesn't have is explained
    assert.match(note, /There is no task T9 on the board/);
    assert.match(note, /"review": \{"verdict": "approve"\} and no "sendBack"/);
    assert.match(note, /"review": \{"verdict": "changes"\} and one "sendBack" entry per problem/);
    // the fix turn shows it as the check coming back, not as a reviewer's request
    const fix = x.team.requests.filter((q) => /This is a check task/.test(q.prompt))[1];
    // Orchez's question, once, and not framed as a reviewer's or the check's own notes
    assert.equal(fix.prompt.split("Orchez couldn't tell what your check found").length, 2);
    assert.doesNotMatch(fix.prompt, /Your check came back to you:\nOrchez/);
    assert.equal(x.check.attempts, 0);
    assert.equal(x.report.tested, true, 'the clean answer counts');
  } finally {
    await x.t.cleanup();
  }
});

test('a real finding with a "changes" verdict reopens the task it names, with every problem listed', async () => {
  const x = await checkRun((n) => (n === 0 ? checkReply({ review: { verdict: 'changes' }, sendBack: [{ task: 'T1', notes: 'Score lost on reload.' }, { T1: 'Reset does nothing.' }] }) : checked));
  try {
    assert.equal(x.run.status, 'done', x.run.statusNote ?? '');
    const back = x.t1.find((e) => e.data.status === 'changes');
    assert.match(String(back?.data.note), /Score lost on reload\.\nReset does nothing\./);
    assert.equal(x.check.attempts, 1, 'a finding uses a round');
    assert.equal(x.ends[0].data.found, true);
  } finally {
    await x.t.cleanup();
  }
  // a "changes" verdict with no task goes back to the checker, with its notes or the summary
  const y = await checkRun((n) => (n === 0 ? checkReply({ review: { verdict: 'changes', notes: 'The arrows do nothing.' } }) : checked));
  try {
    assert.ok(!y.t1.some((e) => e.data.status === 'changes'));
    assert.match(String(y.t2.find((e) => e.data.status === 'changes')?.data.note), /The arrows do nothing/);
  } finally {
    await y.t.cleanup();
  }
  // a task Orchez can't read goes back to the checker, who is told why
  const z = await checkRun((n) => (n === 0 ? checkReply({ review: { verdict: 'changes' }, sendBack: { task: 'T1, T2', notes: 'Score lost.' } }) : checked));
  try {
    assert.ok(!z.t1.some((e) => e.data.status === 'changes'));
    const back = String(z.t2.find((e) => e.data.status === 'changes')?.data.note);
    assert.match(back, /could not read which task you meant \("T1, T2"\)/);
    assert.match(back, /Score lost/);
  } finally {
    await z.t.cleanup();
  }
});

test('a check asks at most once per run of unclear turns, finished or not, and an unfinished one that stays unclear uses rounds', async () => {
  const unclear = (status: string) => checkReply({ review: { verdict: 'approve' }, sendBack: { task: 'T1', notes: 'Score lost.' } }, 'passed', status);
  const x = await checkRun(() => unclear('in_progress'));
  try {
    const asks = x.t2.filter((e) => /Orchez couldn't tell/.test(String(e.data.note ?? '')));
    assert.equal(asks.length, 1, 'asked once');
    assert.ok(!x.t1.some((e) => e.data.status === 'changes'));
    // after the ask, every unclear turn is "again": a round each, so it ends under Needs you
    assert.ok(x.ends.slice(1).every((e) => e.data.unclear === 'again'), JSON.stringify(x.ends.map((e) => e.data.unclear)));
    assert.equal(x.check.status, 'blocked');
    assert.equal(x.run.status, 'paused');
  } finally {
    await x.t.cleanup();
  }
});

test('a check that gave no verdict reopens nothing and uses no round, but does not vouch; answering an ask without one is unclear again', async () => {
  const plainCheck = `<report>{"status":"done","summary":"Tried it.","verified":{"method":"interacted","how":"Pressed keys."},"interact":${JSON.stringify(STEPS)}}</report>`;
  const x = await checkRun(() => plainCheck);
  try {
    assert.equal(x.run.status, 'done', x.run.statusNote ?? '');
    assert.equal(x.check.attempts, 0);
    assert.ok(!x.t2.some((e) => e.data.status === 'changes'), 'not asked');
    assert.equal(x.ends[0].data.vouches, false);
    assert.equal(x.report.tested, false, 'only an approval vouches');
  } finally {
    await x.t.cleanup();
  }
  // asked (top-level notes beside no verdict), then answered with prose only: unclear again
  const y = await checkRun((n) => (n === 0 ? checkReply({ notes: 'Reset does nothing.' }) : `<report>{"status":"done","summary":"still broken"}</report>`));
  try {
    assert.equal(y.ends[1].data.unclear, 'again');
    assert.ok(y.warnings.some((w) => /unclear again \(it still gave no verdict\)/.test(w) && /still broken/.test(w)), y.warnings.join('\n'));
    assert.equal(y.report.tested, false);
    assert.ok(!y.t1.some((e) => e.data.status === 'changes'));
    // the second turn heard the question as Orchez's, not as its own notes
    const second = y.team.requests.filter((q) => /This is a check task/.test(q.prompt))[1];
    assert.match(second.prompt, /\nOrchez couldn't tell what your check found/);
    assert.doesNotMatch(second.prompt, /Your notes from your last turn on this task: Orchez/);
  } finally {
    await y.t.cleanup();
  }
});

test('a copy a crashed try left behind is taken away when the run goes on', async () => {
  const x = await checkRun(() => checkReply({ review: { verdict: 'approve' }, sendBack: { task: 'T1', notes: 'Score lost.' } }, 'passed', 'in_progress'));
  try {
    assert.equal(x.run.status, 'paused');
    const ws = new Workspace(x.run.workspace);
    const copy = await ws.checkoutCopy('checker', 'HEAD');
    assert.ok(existsSync(copy));
    await x.t.engine.start(x.run.id, { addTurns: 1 });
    await x.t.engine.waitForLoop(x.run.id);
    assert.ok(!existsSync(copy), 'the copy is gone');
    const list = await new Promise<string>((res) => {
      const p = spawn('git', ['worktree', 'list'], { cwd: join(x.run.workspace, 'main') });
      let out = '';
      p.stdout.on('data', (d) => (out += d));
      p.on('close', () => res(out));
    });
    assert.doesNotMatch(list, /tries/);
  } finally {
    await x.t.cleanup();
  }
});

test('the ask counts as asked only once it went out: a blocked check that was unclear is asked next time', async () => {
  const unclear = (status: string) => checkReply({ review: { verdict: 'approve' }, sendBack: { task: 'T1', notes: 'Score lost.' } }, 'passed', status);
  // blocked and unclear (the question goes to the person, not the ask); then unclear again, then clean
  const x = await checkRun((n) => (n === 0 ? unclear('blocked') : n === 1 ? unclear('done') : checked));
  try {
    assert.equal(x.ends[0].data.unclear, undefined, 'not recorded as asked');
    assert.equal(x.check.status, 'blocked');
    x.t.engine.answerTask(x.run.id, 'T2', 'Go on.');
    await x.t.engine.start(x.run.id);
    await x.t.engine.waitForLoop(x.run.id);
    const ends = x.t.store.eventsOfType(x.run.id, 'turn.end').filter((e) => e.taskId === 'T2');
    assert.equal(ends[1].data.unclear, 'asked', 'the next unclear turn is asked, not taken as unclear again');
    assert.ok(!warnings(x.t, x.run.id).some((w) => /unclear again/.test(w)));
    assert.equal(x.t.store.getRun(x.run.id)!.status, 'done', x.t.store.getRun(x.run.id)!.statusNote ?? '');
  } finally {
    await x.t.cleanup();
  }
});

test('the final check waits for reviewed work too, and a failing try goes to the task that changed the page', async () => {
  // The planner gave the final check no dependencies; the build is reviewed, the help is not.
  const plan = [
    { title: 'Build the grid', description: 'index.html', assignee: 'maker', reviewer: 'checker' },
    { title: 'Write the help text', description: 'help.md', assignee: 'writer', reviewer: null },
    { title: 'Final check', description: 'Try it.', assignee: 'checker', reviewer: null, dependsOn: [], check: true },
  ];
  const CHECK_STEPS = [{ press: 'Enter' }, { expect: { selector: '#cell-1', state: 'checked' } }];
  const checkOnce = `<report>{"status":"done","summary":"Tried it.","verified":{"method":"interacted","how":"Pressed Enter."},"interact":${JSON.stringify(CHECK_STEPS)}}</report>`;
  const team = new Team({ check: () => checkOnce }, plan);
  // The check's first try fails; every other try passes.
  let checks = 0;
  const { r } = renderer((steps) => (steps[0].do === 'press' && steps[0].key === 'Enter' && checks++ === 0 ? 'failed' : 'passed'));
  const t = setup({ extra: [team], renderer: r });
  try {
    const run = await t.engine.createRun({ task: 'a keyboard grid', providerId: 'team' });
    assert.deepEqual(t.store.getTask(run.id, 'T3')!.dependsOn, ['T1', 'T2']);
    await t.engine.start(run.id);
    await t.engine.waitForLoop(run.id);
    assert.equal(t.store.getRun(run.id)!.status, 'done', t.store.getRun(run.id)!.statusNote ?? '');
    // the check ran only after the build was approved
    const approved = t.store.eventsOfType(run.id, 'turn.end').findIndex((e) => e.taskId === 'T1' && e.data.verdict === 'approve');
    const firstCheck = t.store.eventsOfType(run.id, 'turn.end').findIndex((e) => e.taskId === 'T3');
    assert.ok(approved >= 0 && approved < firstCheck, 'the build was approved before the check ran');
    // the build went back to Maker, not the help text to Writer
    assert.ok(taskEvents(t, run.id, 'T1').some((e) => e.data.status === 'changes' && /sent T1 back/.test(String(e.data.note))));
    assert.ok(!taskEvents(t, run.id, 'T2').some((e) => e.data.status === 'changes'));
  } finally {
    await t.cleanup();
  }
});

test('a failing try reopens nothing that never touched the page: the check goes back to its checker', async () => {
  // The person put the page in themselves; the only finished work is Writer's help text.
  const plan = [
    { title: 'Write the help text', description: 'help.md', assignee: 'writer', reviewer: null },
    { title: 'Final check', description: 'Try it.', assignee: 'checker', reviewer: null, dependsOn: [1], check: true },
  ];
  const team = new Team({}, plan);
  const { r } = renderer(['failed', 'passed']);
  const t = setup({ extra: [team], renderer: r });
  try {
    const run = await t.engine.createRun({ task: 'a keyboard grid', providerId: 'team' });
    await new Workspace(run.workspace).commitToMain([{ path: 'index.html', content: '<!doctype html><title>Grid</title><div id="grid"></div>' }], 'Add the page');
    await t.engine.start(run.id);
    await t.engine.waitForLoop(run.id);
    assert.ok(!taskEvents(t, run.id, 'T1').some((e) => e.data.status === 'changes'), 'the help text was not reopened');
    assert.ok(taskEvents(t, run.id, 'T2').some((e) => e.data.status === 'changes'), 'the check went back to its checker');
  } finally {
    await t.cleanup();
  }
});

/** A renderer whose tries wait until `ready()` before they answer, so the team can finish other work meanwhile. */
function waitingRenderer(base: PageRenderer, ready: () => boolean): PageRenderer {
  return {
    check: base.check,
    async tryPage(dir, entry, steps, opts) {
      for (let i = 0; i < 200 && !ready(); i++) await new Promise((res) => setTimeout(res, 25));
      return base.tryPage!(dir, entry, steps, opts);
    },
  };
}

test('a failing try goes to the task that changed a file the page loads, not only the page itself', async () => {
  // Maker builds the page, which loads app.js; Writer then adds the keys in app.js only.
  const plan = [
    { title: 'Build the page', description: 'index.html', assignee: 'maker', reviewer: null },
    { title: 'Add the keys', description: 'app.js', assignee: 'writer', reviewer: null, dependsOn: [1] },
    { title: 'Final check', description: 'Try it.', assignee: 'checker', reviewer: null, dependsOn: [1, 2], check: true },
  ];
  const team = new Team({}, plan);
  const { r } = renderer(['failed', 'passed']);
  const t = setup({ extra: [team], renderer: r });
  try {
    const run = await t.engine.createRun({ task: 'a keyboard grid', providerId: 'team' });
    await t.engine.start(run.id);
    await t.engine.waitForLoop(run.id);
    assert.equal(t.store.getRun(run.id)!.status, 'done', t.store.getRun(run.id)!.statusNote ?? '');
    assert.ok(taskEvents(t, run.id, 'T2').some((e) => e.data.status === 'changes' && /sent T2 back/.test(String(e.data.note))), 'the keys went back to Writer');
    assert.ok(!taskEvents(t, run.id, 'T1').some((e) => e.data.status === 'changes'), 'the page was not reopened');
  } finally {
    await t.cleanup();
  }
});

test('a failing try never blames a page the entry only links to', async () => {
  // Maker builds the game (index.html + app.js); Writer then adds an about page the nav links to.
  const plan = [
    { title: 'Build the game', description: 'index.html and app.js', assignee: 'maker', reviewer: null },
    { title: 'Write the about page', description: 'about.html', assignee: 'writer', reviewer: null, dependsOn: [1] },
    { title: 'Final check', description: 'Try it.', assignee: 'checker', reviewer: null, dependsOn: [1, 2], check: true },
  ];
  const team = new Team({}, plan);
  const { r } = renderer(['failed', 'passed']);
  const t = setup({ extra: [team], renderer: r });
  try {
    const run = await t.engine.createRun({ task: 'a keyboard grid', providerId: 'team' });
    await t.engine.start(run.id);
    await t.engine.waitForLoop(run.id);
    assert.equal(t.store.getRun(run.id)!.status, 'done', t.store.getRun(run.id)!.statusNote ?? '');
    assert.ok(taskEvents(t, run.id, 'T1').some((e) => e.data.status === 'changes' && /sent T1 back/.test(String(e.data.note))), 'the game went back to Maker');
    assert.ok(!taskEvents(t, run.id, 'T2').some((e) => e.data.status === 'changes'), 'the about page was not reopened');
  } finally {
    await t.cleanup();
  }
});

test('a failing try blames by the files the page really loaded, such as data it fetched', async () => {
  const plan = [
    { title: 'Build the game', description: 'index.html and app.js', assignee: 'maker', reviewer: null },
    { title: 'Add the levels', description: 'data.json', assignee: 'writer', reviewer: null, dependsOn: [1] },
    { title: 'Final check', description: 'Try it.', assignee: 'checker', reviewer: null, dependsOn: [1, 2], check: true },
  ];
  const team = new Team({}, plan);
  const base = renderer(['failed', 'passed']);
  const r: PageRenderer = {
    check: base.r.check,
    async tryPage(dir, entry, steps, opts) {
      return { ...(await base.r.tryPage!(dir, entry, steps, opts)), served: ['index.html', 'app.js', 'data.json'] };
    },
  };
  const t = setup({ extra: [team], renderer: r });
  try {
    const run = await t.engine.createRun({ task: 'a keyboard grid', providerId: 'team' });
    await t.engine.start(run.id);
    await t.engine.waitForLoop(run.id);
    assert.equal(t.store.getRun(run.id)!.status, 'done', t.store.getRun(run.id)!.statusNote ?? '');
    assert.ok(taskEvents(t, run.id, 'T2').some((e) => e.data.status === 'changes' && /sent T2 back/.test(String(e.data.note))), 'the levels went back to Writer');
  } finally {
    await t.cleanup();
  }
});

test('when the last change to the page is by work that can’t take it back now, the check goes to its checker', async () => {
  // T2 changed app.js last; the person blocks T2 while the check tries the page, and the try fails.
  const plan = [
    { title: 'Build the page', description: 'index.html', assignee: 'maker', reviewer: null },
    { title: 'Add the keys', description: 'app.js', assignee: 'writer', reviewer: null, dependsOn: [1] },
    { title: 'Final check', description: 'Try it.', assignee: 'checker', reviewer: null, dependsOn: [1, 2], check: true },
  ];
  const team = new Team({}, plan);
  let block = () => {};
  const { r } = renderer((_, n) => {
    if (n === 0) block();
    return n === 0 ? 'failed' : 'passed';
  });
  const t = setup({ extra: [team], renderer: r });
  try {
    const run = await t.engine.createRun({ task: 'a keyboard grid', providerId: 'team' });
    block = () => void t.store.updateTask(run.id, 'T2', { status: 'blocked', note: 'On hold.' });
    await t.engine.start(run.id);
    await t.engine.waitForLoop(run.id);
    assert.ok(!taskEvents(t, run.id, 'T1').some((e) => e.data.status === 'changes'), 'the older page work was not reopened instead');
    assert.ok(taskEvents(t, run.id, 'T3').some((e) => e.data.status === 'changes'), 'the check went back to its checker');
  } finally {
    await t.cleanup();
  }
});

test('a failing mid-plan check goes to the work it checks, not to other work that changed the page since', async () => {
  // T2 checks T1 only; Writer's footer (T3) lands on the same page while T2 runs.
  const plan = [
    { title: 'Build the page', description: 'index.html', assignee: 'maker', reviewer: null },
    { title: 'Check the page', description: 'Try it.', assignee: 'checker', reviewer: null, dependsOn: [1], check: true },
    { title: 'Add the footer', description: 'footer', assignee: 'writer', reviewer: null, dependsOn: [1] },
  ];
  const team = new Team({}, plan);
  const base = renderer(['failed', 'passed', 'passed', 'passed']);
  let runId = '';
  const r = waitingRenderer(base.r, () => !!runId && t.store.getTask(runId, 'T3')?.status === 'done');
  const t = setup({ extra: [team], renderer: r });
  try {
    const run = await t.engine.createRun({ task: 'a keyboard grid', providerId: 'team' });
    runId = run.id;
    assert.deepEqual(t.store.getTask(run.id, 'T2')!.dependsOn, ['T1']);
    await t.engine.start(run.id);
    await t.engine.waitForLoop(run.id);
    assert.equal(t.store.getRun(run.id)!.status, 'done', t.store.getRun(run.id)!.statusNote ?? '');
    assert.ok(taskEvents(t, run.id, 'T1').some((e) => e.data.status === 'changes' && /sent T1 back/.test(String(e.data.note))), 'the page went back to Maker');
    assert.ok(!taskEvents(t, run.id, 'T3').some((e) => e.data.status === 'changes'), 'the footer was not reopened');
  } finally {
    await t.cleanup();
  }
});

test('a failing try on a page the checker changed itself is tried again without its changes, to see whose it is', async () => {
  for (const mainToo of [false, true]) {
    const team = new Team(
      {
        check: (n, req) => {
          // the checker "fixes" the page on its own, and the try then fails
          if (n === 0) writeFileSync(join(req.cwd!, 'index.html'), '<!doctype html><title>Grid</title><div id="grid" hidden></div><script src="app.js"></script>');
          return checked;
        },
      },
      UNREVIEWED,
    );
    // the first try (in the checker's folder) fails; without its changes it fails too, or passes
    const x = renderer((_, n) => (n === 0 || (n === 1 && mainToo) ? 'failed' : 'passed'));
    const t = setup({ extra: [team], renderer: x.r });
    try {
      const run = await t.engine.createRun({ task: 'a keyboard grid', providerId: 'team' });
      await t.engine.start(run.id);
      await t.engine.waitForLoop(run.id);
      assert.equal(t.store.getRun(run.id)!.status, 'done', t.store.getRun(run.id)!.statusNote ?? '');
      assert.ok(!x.calls[1].dir.endsWith(`${sep}main`) && !x.calls[1].dir.includes(`${sep}worktrees${sep}`), 'tried again on a copy, not on main/ or a worktree');
      assert.equal(x.calls[1].shotsDir, undefined, 'no screenshots for the second try');
      if (mainToo) {
        // the page fails without the checker's changes too: Maker's page goes back
        assert.ok(taskEvents(t, run.id, 'T1').some((e) => e.data.status === 'changes'), 'T1 went back');
      } else {
        assert.ok(!taskEvents(t, run.id, 'T1').some((e) => e.data.status === 'changes'), "Maker's page was not reopened");
        assert.ok(taskEvents(t, run.id, 'T2').some((e) => e.data.status === 'changes'), 'the check went back to its checker');
      }
    } finally {
      await t.cleanup();
    }
  }
});

test('fix rounds a check sends back do not use up the build task’s review rounds', async () => {
  // One fix round allowed. The review asks for changes once, then approves; then the final check fails once.
  const team = new Team({ review: (n) => (n === 0 ? '<report>{"status":"done","summary":"Not yet.","review":{"verdict":"changes","notes":"Add the grid."},"verified":{"method":"read","how":"Read it."}}</report>' : approve), check: (n) => (n === 0 ? stillChecking : checked) });
  let checks = 0;
  const { r } = renderer(() => (team.requests.at(-1)!.prompt.includes('This is a check task') && checks++ === 0 ? 'failed' : 'passed'));
  const t = setup({ extra: [team], renderer: r });
  try {
    const run = await t.engine.createRun({ task: 'a keyboard grid', providerId: 'team', settings: { maxFixCycles: 1 } });
    await t.engine.start(run.id);
    await t.engine.waitForLoop(run.id);
    const done = t.store.getRun(run.id)!;
    assert.equal(done.status, 'done', done.statusNote ?? '');
    assert.ok(taskEvents(t, run.id, 'T1').some((e) => e.data.status === 'changes' && /sent T1 back/.test(String(e.data.note))), 'the check sent T1 back');
    assert.ok(!t.store.eventsAfter(run.id, 0, 9999).some((e) => e.type === 'task.updated' && e.data.status === 'blocked'));
  } finally {
    await t.cleanup();
  }
});

test('a failing check whose task is already being fixed waits for the fix, without using a round', async () => {
  const team = new Team({}, UNREVIEWED);
  // The person reopens T1 while Orchez is trying the page; that try fails.
  let reopen = () => {};
  const { r } = renderer((_, n) => {
    if (n === 0) reopen();
    return n === 0 ? 'failed' : 'passed';
  });
  const t = setup({ extra: [team], renderer: r });
  try {
    const run = await t.engine.createRun({ task: 'a keyboard grid', providerId: 'team', settings: { maxFixCycles: 1 } });
    reopen = () => void t.store.updateTask(run.id, 'T1', { status: 'changes', note: 'The person wants a bigger grid.' });
    await t.engine.start(run.id);
    await t.engine.waitForLoop(run.id);
    assert.equal(t.store.getRun(run.id)!.status, 'done', t.store.getRun(run.id)!.statusNote ?? '');
    // the check didn't go back to its checker, and used none of its rounds
    assert.ok(!taskEvents(t, run.id, 'T2').some((e) => e.data.status === 'changes' || e.data.status === 'blocked'), 'the check waited instead');
    assert.ok(taskEvents(t, run.id, 'T2').some((e) => e.data.status === 'todo' && /T1/.test(String(e.data.note))), 'the check says what it waits for');
    assert.equal(t.store.getTask(run.id, 'T2')!.attempts, 0);
    assert.ok(t.store.getTask(run.id, 'T2')!.dependsOn.includes('T1'));
  } finally {
    await t.cleanup();
  }
});

test('stopping the run while Orchez tries the page puts the check back to do, with no process left', async () => {
  const team = new Team({}, UNREVIEWED);
  const { r } = renderer([]);
  let spawned = 0;
  let stop = () => {};
  r.tryPage = (_dir, _entry, _steps, opts = {}) =>
    new Promise((_res, rej) => {
      // Stands in for Chrome: a process that runs until the try is stopped.
      const child = spawn('sleep', ['30'], { stdio: 'ignore' });
      spawned = child.pid!;
      opts.onSpawn?.(child.pid!);
      opts.signal!.addEventListener('abort', () => {
        child.kill('SIGKILL');
        rej(new Error('Stopped'));
      });
      stop();
    });
  const t = setup({ extra: [team], renderer: r });
  try {
    const run = await t.engine.createRun({ task: 'a keyboard grid', providerId: 'team' });
    stop = () => {
      assert.equal(t.store.getTask(run.id, 'T2')!.status, 'doing');
      assert.equal(t.store.processes(run.id).length, 1, 'the try is recorded like an agent process');
      t.engine.stop(run.id);
    };
    await t.engine.start(run.id);
    await t.engine.waitForLoop(run.id);
    assert.ok(spawned > 0, 'the try started');
    assert.equal(t.store.getRun(run.id)!.status, 'stopped');
    const t2 = t.store.getTask(run.id, 'T2')!;
    assert.equal(t2.status, 'todo');
    assert.deepEqual(t.store.processes(run.id), []);
    assert.ok(!taskEvents(t, run.id, 'T1').some((e) => e.data.status === 'changes'), 'nothing was sent back');
  } finally {
    await t.cleanup();
  }
});

test('a review decides by its verdict word: approve approves, changes sends back, anything else is asked once and then waits for the person', async () => {
  const reviewWith = (fields: Record<string, unknown>) => `<report>${JSON.stringify({ status: 'done', summary: 'Looked.', verified: { method: 'interacted', how: 'Pressed keys.' }, interact: STEPS, ...fields })}</report>`;
  const runWith = async (review: (n: number) => string) => {
    const team = new Team({ review });
    const { r } = renderer(() => 'passed');
    const t = setup({ extra: [team], renderer: r });
    const run = await t.engine.createRun({ task: 'a keyboard grid', providerId: 'team' });
    await t.engine.start(run.id);
    await t.engine.waitForLoop(run.id);
    return { t, team, run: t.store.getRun(run.id)!, t1: taskEvents(t, run.id, 'T1'), task: t.store.getTask(run.id, 'T1')!, report: runReport(t.store, run.id), warnings: warnings(t, run.id) };
  };
  // approve, with a remark: done at once, and the remark is shown, never sent back
  const ok = await runWith(() => reviewWith({ review: { verdict: 'Approved ✅', notes: 'The timer keeps running after game over.' } }));
  try {
    assert.equal(ok.run.status, 'done', ok.run.statusNote ?? '');
    assert.ok(!ok.t1.some((e) => e.data.status === 'changes'));
    assert.deepEqual(ok.report.remarks.map((r) => [r.taskId, r.by, r.text]), [['T1', 'checker', 'The timer keeps running after game over.']]);
  } finally {
    await ok.t.cleanup();
  }
  // unclear twice: never approved, never sent to the maker; the task waits for the person with all it said
  const unclear = 'Approved. The timer keeps running after game over.';
  const twice = await runWith(() => reviewWith({ review: { verdict: unclear, notes: 'See above.' } }));
  try {
    assert.ok(!twice.t1.some((e) => e.data.status === 'changes'), 'not sent to the maker');
    assert.equal(twice.task.status, 'blocked');
    assert.match(twice.task.note ?? '', /review was unclear twice/);
    assert.ok(twice.task.note!.includes(JSON.stringify(unclear)) && twice.task.note!.includes('See above.'));
    assert.ok(twice.report.requests.some((r) => r.taskId === 'T1' && r.body.includes(unclear)), 'under Needs you');
    const second = twice.team.requests.filter((q) => /## Your turn: REVIEW T1/.test(q.prompt))[1];
    assert.match(second.prompt, /Orchez couldn't tell what your review found: the verdict ".*" is neither "approve" nor "changes"/);
    assert.match(second.prompt, /"review": \{"verdict": "changes", "notes": "what must change"\}/);
    assert.ok(twice.warnings.some((w) => /unclear again/.test(w) && w.includes(JSON.stringify(unclear))));
  } finally {
    await twice.t.cleanup();
  }
  // unclear, then clear: no round used
  const settled = await runWith((n) => (n === 0 ? reviewWith({ review: { verdict: 'Approved, should be good to merge' } }) : approve));
  try {
    assert.equal(settled.run.status, 'done', settled.run.statusNote ?? '');
    assert.equal(settled.task.attempts, 0);
    assert.ok(!settled.t1.some((e) => e.data.status === 'changes'));
  } finally {
    await settled.t.cleanup();
  }
  // changes: back to the maker with the notes
  const back = await runWith((n) => (n === 0 ? reviewWith({ review: { verdict: 'changes', notes: 'Reset does nothing.' } }) : approve));
  try {
    assert.match(String(back.t1.find((e) => e.data.status === 'changes')?.data.note), /Reset does nothing/);
    assert.equal(back.task.attempts, 1);
  } finally {
    await back.t.cleanup();
  }
});

test('a review approves whatever its status says, unless it is blocked', async () => {
  for (const status of ['in_progress', 'finished', '']) {
    const reply = `<report>${JSON.stringify({ ...(status ? { status } : {}), summary: 'Looked.', review: { verdict: 'approve' }, verified: { method: 'interacted', how: 'Pressed keys.' }, interact: STEPS })}</report>`;
    const team = new Team({ review: () => reply });
    const { r } = renderer(() => 'passed');
    const t = setup({ extra: [team], renderer: r });
    try {
      const run = await t.engine.createRun({ task: 'a keyboard grid', providerId: 'team' });
      await t.engine.start(run.id);
      await t.engine.waitForLoop(run.id);
      assert.equal(t.store.getRun(run.id)!.status, 'done', `${status}: ${t.store.getRun(run.id)!.statusNote}`);
      assert.equal(t.store.getTask(run.id, 'T1')!.status, 'done', status);
      assert.equal(t.store.eventsOfType(run.id, 'run.warning').filter((e) => /unclear/.test(String(e.data.message))).length, 0, status);
    } finally {
      await t.cleanup();
    }
  }
});

test('an approved review whose try fails sends back the step and the approval notes too', async () => {
  const team = new Team({ review: (n) => (n === 0 ? approve.replace('"notes":""', '"notes":"Also the footer overlaps on mobile."') : approve) });
  const { r } = renderer(['failed', 'passed', 'passed']);
  const t = setup({ extra: [team], renderer: r });
  try {
    const run = await t.engine.createRun({ task: 'a keyboard grid', providerId: 'team' });
    await t.engine.start(run.id);
    await t.engine.waitForLoop(run.id);
    const back = taskEvents(t, run.id, 'T1').find((e) => e.data.status === 'changes');
    assert.match(String(back?.data.note), /Orchez tried the page[\s\S]*footer overlaps on mobile/);
  } finally {
    await t.cleanup();
  }
});

function servingRenderer(outcomes: Parameters<typeof renderer>[0], served: string[], media: string[] = []) {
  const base = renderer(outcomes);
  const r: PageRenderer = {
    check: base.r.check,
    async tryPage(dir, entry, steps, opts) {
      return { ...(await base.r.tryPage!(dir, entry, steps, opts)), served, media };
    },
  };
  return { r, calls: base.calls };
}

test('a failing try is blamed on a check task whose change to the page is the newest, not on older work', async () => {
  // T1 builds the game; T2, a mid-plan check by Checker, rewrites app.js as a small fix and passes;
  // T3, the final check by Writer, then fails.
  const plan = [
    { title: 'Build the game', description: 'index.html and app.js', assignee: 'maker', reviewer: null },
    { title: 'Check the game', description: 'Try it.', assignee: 'checker', reviewer: null, dependsOn: [1], check: true },
    { title: 'Final check', description: 'Try it.', assignee: 'writer', reviewer: null, dependsOn: [1, 2], check: true },
  ];
  const team = new Team(
    {
      check: (_, req) => {
        if (/## Your turn: (?:FIX )?T2/.test(req.prompt) && !existsSync(join(req.cwd!, 'fixed'))) {
          writeFileSync(join(req.cwd!, 'app.js'), '// keys, fixed by the checker\n');
          writeFileSync(join(req.cwd!, 'fixed'), '');
        }
        return checked;
      },
    },
    plan,
  );
  let writerTries = 0;
  const x = servingRenderer((_, n) => (x.calls[n].dir.endsWith(`${sep}writer`) && writerTries++ === 0 ? 'failed' : 'passed'), ['index.html', 'app.js']);
  const t = setup({ extra: [team], renderer: x.r });
  try {
    const run = await t.engine.createRun({ task: 'a keyboard grid', providerId: 'team' });
    await t.engine.start(run.id);
    await t.engine.waitForLoop(run.id);
    assert.equal(t.store.getRun(run.id)!.status, 'done', t.store.getRun(run.id)!.statusNote ?? '');
    assert.ok(!taskEvents(t, run.id, 'T1').some((e) => e.data.status === 'changes'), 'the older build was not reopened');
    assert.ok(taskEvents(t, run.id, 'T2').some((e) => e.data.status === 'changes' && /sent T2 back/.test(String(e.data.note))), 'the check that changed app.js went back to Checker');
  } finally {
    await t.cleanup();
  }
});

test('a failing try after the final check’s own earlier change to the page goes back to that checker', async () => {
  const team = new Team(
    {
      check: (n, req) => {
        // its first round changes app.js and isn't finished; its second changes nothing and the try fails
        if (n === 0) {
          writeFileSync(join(req.cwd!, 'app.js'), '// changed by the checker\n');
          return stillChecking;
        }
        return checked;
      },
    },
    [
      { title: 'Build the game', description: 'index.html and app.js', assignee: 'maker', reviewer: null },
      { title: 'Final check', description: 'Try it.', assignee: 'checker', reviewer: null, dependsOn: [1], check: true },
    ],
  );
  const x = servingRenderer(['passed', 'failed', 'passed'], ['index.html', 'app.js']);
  const t = setup({ extra: [team], renderer: x.r });
  try {
    const run = await t.engine.createRun({ task: 'a keyboard grid', providerId: 'team' });
    await t.engine.start(run.id);
    await t.engine.waitForLoop(run.id);
    assert.equal(t.store.getRun(run.id)!.status, 'done', t.store.getRun(run.id)!.statusNote ?? '');
    assert.ok(!taskEvents(t, run.id, 'T1').some((e) => e.data.status === 'changes'), 'the build was not reopened');
    assert.ok(taskEvents(t, run.id, 'T2').some((e) => e.data.status === 'changes'), 'the check went back to its checker');
  } finally {
    await t.cleanup();
  }
});

test('a failing try blames code before images, and a favicon never', async () => {
  // T1 builds the game; T2 then adds a logo and a favicon. Chrome fetched favicon.ico by itself.
  const plan = [
    { title: 'Build the game', description: 'index.html and app.js', assignee: 'maker', reviewer: null },
    { title: 'Add the logo', description: 'logo.png', assignee: 'writer', reviewer: null, dependsOn: [1] },
    { title: 'Final check', description: 'Try it.', assignee: 'checker', reviewer: null, dependsOn: [1, 2], check: true },
  ];
  for (const [name, served, media] of [
    ['a logo the page shows', ['index.html', 'app.js'], ['logo.png']],
    ['the favicon, listed by an older Orchez', ['index.html', 'app.js', 'favicon.ico'], []],
  ] as const) {
    const team = new Team({}, plan);
    const x = servingRenderer(['failed', 'passed'], [...served], [...media]);
    const t = setup({ extra: [team], renderer: x.r });
    try {
      const run = await t.engine.createRun({ task: 'a keyboard grid', providerId: 'team' });
      await t.engine.start(run.id);
      await t.engine.waitForLoop(run.id);
      assert.equal(t.store.getRun(run.id)!.status, 'done', `${name}: ${t.store.getRun(run.id)!.statusNote}`);
      assert.ok(taskEvents(t, run.id, 'T1').some((e) => e.data.status === 'changes' && /sent T1 back/.test(String(e.data.note))), `${name}: the game went back to Maker`);
      assert.ok(!taskEvents(t, run.id, 'T2').some((e) => e.data.status === 'changes'), `${name}: the logo was not reopened`);
    } finally {
      await t.cleanup();
    }
  }
});

test('a failing try blames the scripts the page ran before a later change to the page itself, and an image only when the failure names it', async () => {
  // T1 builds the page and its script; T2 then only rewrites the page's footer.
  const plan = [
    { title: 'Build the game', description: 'index.html and app.js', assignee: 'maker', reviewer: null },
    { title: 'Add a footer', description: 'footer', assignee: 'writer', reviewer: null, dependsOn: [1] },
    { title: 'Final check', description: 'Try it.', assignee: 'checker', reviewer: null, dependsOn: [1, 2], check: true },
  ];
  const team = new Team({}, plan);
  const x = servingRenderer(['failed', 'passed'], ['index.html', 'app.js']);
  const t = setup({ extra: [team], renderer: x.r });
  try {
    const run = await t.engine.createRun({ task: 'a keyboard grid', providerId: 'team' });
    await t.engine.start(run.id);
    await t.engine.waitForLoop(run.id);
    assert.ok(taskEvents(t, run.id, 'T1').some((e) => e.data.status === 'changes'), 'the script went back to Maker');
    assert.ok(!taskEvents(t, run.id, 'T2').some((e) => e.data.status === 'changes'), 'the footer was not reopened');
  } finally {
    await t.cleanup();
  }
  // Only an image was changed by the team (the page came from the person): a failing key press
  // isn't the image's fault, so the check comes back to its checker; a failure that names it is.
  const logoPlan = [
    { title: 'Add the logo', description: 'logo.png', assignee: 'writer', reviewer: null },
    { title: 'Final check', description: 'Try it.', assignee: 'checker', reviewer: null, dependsOn: [1], check: true },
  ];
  for (const [name, error, blamed] of [
    ['a key press', '#cell-1 is not focused (focus is on the page)', false],
    ['the logo', 'logo.png did not load: the image is broken', true],
  ] as const) {
    const base = servingRenderer(['failed', 'passed'], ['index.html'], ['logo.png']);
    const r: PageRenderer = {
      check: base.r.check,
      async tryPage(dir, entry, steps, opts) {
        const t0 = await base.r.tryPage!(dir, entry, steps, opts);
        return { ...t0, steps: t0.steps.map((st) => (st.ok ? st : { ...st, error })) };
      },
    };
    const t2 = setup({ extra: [new Team({}, logoPlan)], renderer: r });
    try {
      const run = await t2.engine.createRun({ task: 'a keyboard grid', providerId: 'team' });
      await new Workspace(run.workspace).commitToMain([{ path: 'index.html', content: '<!doctype html><title>Grid</title><img src="logo.png"><div id="grid"></div>' }], 'The person\'s page');
      await t2.engine.start(run.id);
      await t2.engine.waitForLoop(run.id);
      assert.equal(taskEvents(t2, run.id, 'T1').some((e) => e.data.status === 'changes'), blamed, name);
      if (!blamed) assert.ok(taskEvents(t2, run.id, 'T2').some((e) => e.data.status === 'changes'), `${name}: back to the checker`);
    } finally {
      await t2.cleanup();
    }
  }
});

test('a failing try is blamed on the task that deleted a file the page still asks for', async () => {
  const plan = [
    { title: 'Build the game', description: 'index.html and app.js', assignee: 'maker', reviewer: null },
    { title: 'Tidy up', description: 'remove app.js', assignee: 'writer', reviewer: null, dependsOn: [1] },
    { title: 'Final check', description: 'Try it.', assignee: 'checker', reviewer: null, dependsOn: [1, 2], check: true },
  ];
  for (const served of [['index.html', 'app.js'], []]) {
    // with the list from the try (app.js came back 404), and without it (the markup still loads app.js)
    const team = new Team({}, plan);
    const x = servingRenderer(['failed', 'passed'], served);
    const t = setup({ extra: [team], renderer: x.r });
    try {
      const run = await t.engine.createRun({ task: 'a keyboard grid', providerId: 'team' });
      await t.engine.start(run.id);
      await t.engine.waitForLoop(run.id);
      assert.equal(t.store.getRun(run.id)!.status, 'done', t.store.getRun(run.id)!.statusNote ?? '');
      assert.ok(taskEvents(t, run.id, 'T2').some((e) => e.data.status === 'changes' && /sent T2 back/.test(String(e.data.note))), `${served.length ? 'served' : 'markup'}: the deletion went back to Writer`);
      assert.ok(!taskEvents(t, run.id, 'T1').some((e) => e.data.status === 'changes'), 'the game was not reopened');
    } finally {
      await t.cleanup();
    }
  }
});

test('when the try without the checker’s changes can’t run, the check goes back to its checker once without a round, and blames nobody', async () => {
  const team = new Team(
    {
      check: (n, req) => {
        if (n === 0) writeFileSync(join(req.cwd!, 'index.html'), '<!doctype html><title>Grid</title><div id="grid" hidden></div><script src="app.js"></script>');
        return checked;
      },
    },
    UNREVIEWED,
  );
  // the first try fails; the second, on the copy, is Chrome giving up; then the check passes
  const { r } = renderer(['failed', 'error', 'passed', 'passed']);
  const t = setup({ extra: [team], renderer: r });
  try {
    const run = await t.engine.createRun({ task: 'a keyboard grid', providerId: 'team' });
    await t.engine.start(run.id);
    await t.engine.waitForLoop(run.id);
    assert.equal(t.store.getRun(run.id)!.status, 'done', t.store.getRun(run.id)!.statusNote ?? '');
    assert.ok(!taskEvents(t, run.id, 'T1').some((e) => e.data.status === 'changes'), 'nobody else blamed');
    const back = taskEvents(t, run.id, 'T2').find((e) => e.data.status === 'changes');
    assert.match(String(back?.data.note), /could not try the page again without your own changes/);
    assert.equal(t.store.getTask(run.id, 'T2')!.attempts, 0, 'no round used');
  } finally {
    await t.cleanup();
  }
});

test('the try without the checker’s changes runs on a fixed copy of what it started from, and counts only a failure at the same step', async () => {
  for (const [name, mainStep, t1Back] of [
    ['fails at the same step', 2, true],
    ['fails at another step', 1, false],
  ] as const) {
    let workspace = '';
    const team = new Team(
      {
        check: async (n, req) => {
          if (n === 0) {
            // the checker "fixes" the page, and while it works, other work lands on main
            writeFileSync(join(req.cwd!, 'index.html'), '<!doctype html><title>Grid</title><div id="grid" hidden></div><script src="app.js"></script>');
            await new Workspace(workspace).commitToMain([{ path: 'later.js', content: '// merged later' }], 'T9: later work');
          }
          return checked;
        },
      },
      UNREVIEWED,
    );
    const copies: { dir: string; html: string; later: boolean }[] = [];
    const base = renderer(['failed', 'passed', 'passed', 'passed']);
    const r: PageRenderer = {
      check: base.r.check,
      async tryPage(dir, entry, steps, opts) {
        const n = base.calls.length;
        const out = await base.r.tryPage!(dir, entry, steps, opts);
        if (n !== 1) return out;
        copies.push({ dir, html: readFileSync(join(dir, 'index.html'), 'utf8'), later: existsSync(join(dir, 'later.js')) });
        // without the checker's changes the page fails too, at `mainStep`
        return { ...out, outcome: 'failed', steps: out.steps.map((st) => (st.n === mainStep ? { ...st, ok: false, error: 'not focused' } : { ...st, ok: st.n < mainStep })) };
      },
    };
    const t = setup({ extra: [team], renderer: r });
    try {
      const run = await t.engine.createRun({ task: 'a keyboard grid', providerId: 'team' });
      workspace = run.workspace;
      await t.engine.start(run.id);
      await t.engine.waitForLoop(run.id);
      assert.equal(t.store.getRun(run.id)!.status, 'done', `${name}: ${t.store.getRun(run.id)!.statusNote}`);
      assert.equal(copies.length, 1, name);
      const copy = copies[0];
      assert.ok(!copy.dir.startsWith(join(run.workspace, 'main')) && !copy.dir.includes(`${sep}worktrees${sep}`), `${name}: a copy, not main/ or a worktree: ${copy.dir}`);
      assert.doesNotMatch(copy.html, /hidden/, `${name}: without the checker's change`);
      assert.equal(copy.later, false, `${name}: without work merged after the checker started`);
      assert.ok(!existsSync(copy.dir), `${name}: the copy is gone afterwards`);
      assert.equal(taskEvents(t, run.id, 'T1').some((e) => e.data.status === 'changes'), t1Back, `${name}: T1 went back only for the same step`);
      assert.equal(taskEvents(t, run.id, 'T2').some((e) => e.data.status === 'changes'), !t1Back, `${name}: else the checker did`);
    } finally {
      await t.cleanup();
    }
  }
});
