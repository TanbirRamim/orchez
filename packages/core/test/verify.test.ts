import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, closeSync, existsSync, ftruncateSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ClaudeCliProvider,
  ISOLATE_CSP,
  MockProvider,
  sweepTempDirs,
  bwrapWorks,
  checkPage,
  launchChrome,
  readBytesNoFollow,
  readFileNoFollow,
  PLANNER_MARKER,
  Store,
  Workspace,
  checkClaim,
  claudeSandboxSettings,
  codeAccessOf,
  doneNote,
  findEntryPage,
  parseReport,
  parseVerified,
  plannerAbilities,
  runReport,
  sandboxPolicy,
  secretEnvNames,
  sitePath,
  startSiteServer,
  toolchainReadPaths,
  turnAbilities,
  type PageCheck,
  type PageRenderer,
  type Provider,
  type ProviderRequest,
} from '../src/index.ts';
import { normalizePlan } from '../src/planner.ts';
import { setup } from './helpers.ts';
import { isPrivate, makeTempDir, orchezTempRoot, tempRootCandidates } from '../src/temp.ts';

const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));

// ---------------------------------------------------------------------------------- sandbox rules

test('sandbox settings: the worktree is the only place a check can read or write; no network, no secrets', { skip: process.platform === 'win32' && "Claude Code's sandbox is macOS and Linux only" }, () => {
  const home = mkdtempSync(join(tmpdir(), 'orchez-home-'));
  try {
    const h = realpathSync(home);
    const orchez = join(h, '.orchez');
    const ws = new Workspace(join(orchez, 'runs', 'r1'));
    mkdirSync(ws.worktree('tester'), { recursive: true });
    mkdirSync(join(h, '.local/share/mise/installs/node/22.14.0/bin'), { recursive: true });
    const policy = sandboxPolicy(orchez, ws, 'tester');
    const s = claudeSandboxSettings(policy, {
      home: h,
      env: {
        PATH: `${join(h, '.local/share/mise/installs/node/22.14.0/bin')}:/usr/bin:${join(h, '.ssh')}`,
        GITHUB_TOKEN: 'x',
        OPENAI_API_KEY: 'x',
        DATABASE_URL: 'postgres://me:hunter2@db/x',
        LANG: 'C',
      },
    });
    const sb = s.sandbox;
    assert.equal(sb.enabled, true);
    assert.equal(sb.failIfUnavailable, true, 'never fall back to running a command unsandboxed');
    assert.equal(sb.allowUnsandboxedCommands, false);
    assert.deepEqual(sb.network, { allowedDomains: [], strictAllowlist: true });
    // reads: the home folder and the Orchez home (other runs, state.db) are closed; the worktree is open
    assert.ok(sb.filesystem.denyRead.includes(`${h}/`));
    assert.ok(sb.filesystem.denyRead.includes(orchez));
    for (const p of ['.ssh', '.aws', '.config', 'Library/Keychains', '.claude']) assert.ok(sb.filesystem.denyRead.includes(join(h, p)), p);
    assert.ok(sb.filesystem.denyRead.includes('/Library/Keychains'));
    assert.equal(sb.filesystem.allowRead[0], realpathSync(ws.worktree('tester')));
    // the node from mise stays usable; a PATH entry can't reopen ~/.ssh (it is denied by name)
    assert.ok(sb.filesystem.allowRead.includes(join(h, '.local/share/mise/installs/node/22.14.0')));
    // writes: never the run's main folder (it holds the merged result and its .git)
    assert.deepEqual(sb.filesystem.denyWrite, [ws.repo, join(ws.worktree('tester'), '.git')]);
    // secrets in the environment don't reach the command; ordinary variables do
    assert.deepEqual(sb.credentials.envVars.map((v) => v.name), ['DATABASE_URL', 'GITHUB_TOKEN', 'OPENAI_API_KEY']);
    assert.ok(sb.credentials.envVars.every((v) => v.mode === 'deny'));
    // Claude's own file tools stay inside the worktree too
    assert.equal(s.permissions.blockReadsOutsideWorkingDirectories, true);
    assert.equal(s.permissions.blockWritesOutsideWorkingDirectories, true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('sandbox settings: no permission rule covers the worktree, even when the Orchez home is ~/.orchez', () => {
  // A Read() deny on an ancestor of the working folder makes Claude Code refuse every
  // command (seen in a real probe), so ~/.orchez must only be closed by the sandbox rules.
  const home = mkdtempSync(join(tmpdir(), 'orchez-home-'));
  try {
    const h = realpathSync(home);
    const ws = new Workspace(join(h, '.orchez', 'runs', 'r1'));
    mkdirSync(ws.worktree('tester'), { recursive: true });
    const s = claudeSandboxSettings(sandboxPolicy(join(h, '.orchez'), ws, 'tester'), { home: h, env: {} });
    assert.ok(!s.permissions.deny.some((r) => r.includes('.orchez')), s.permissions.deny.join('\n'));
    assert.ok(s.permissions.deny.includes(`Read(/${join(h, '.ssh')}/**)`));
    // a plain file is matched by its own path, not only by what's inside it
    assert.ok(s.permissions.deny.includes(`Read(/${join(h, '.netrc')})`));
    assert.ok(s.sandbox.filesystem.denyRead.includes(join(h, '.orchez')));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('secretEnvNames finds secrets by name and by value, on every system', () => {
  assert.deepEqual(
    secretEnvNames({
      AWS_SECRET_ACCESS_KEY: '1',
      NPM_TOKEN: '1',
      HOME: '/h',
      MONKEY: '1',
      REDIS_URL: 'redis://u:p@h:1',
      PUBLIC_URL: 'https://x.y',
      GITHUB_PAT: '1',
      SENTRY_DSN: '1',
      SLACK_WEBHOOK_URL: '1',
      SENTRY_URL: 'https://abc123@o1.ingest.sentry.io/1',
      PATH: '/usr/bin',
    }),
    ['AWS_SECRET_ACCESS_KEY', 'GITHUB_PAT', 'NPM_TOKEN', 'REDIS_URL', 'SENTRY_DSN', 'SENTRY_URL', 'SLACK_WEBHOOK_URL'],
  );
});

test('toolchainReadPaths', { skip: process.platform === 'win32' && "Claude Code's sandbox is macOS and Linux only" }, () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'orchez-home-')));
  try {
    for (const d of ['.cargo/bin', '.nvm/versions/node/v24.1.0/bin']) mkdirSync(join(home, d), { recursive: true });
    const got = toolchainReadPaths([join(home, '.cargo/bin'), join(home, '.nvm/versions/node/v24.1.0/bin'), '/usr/bin', 'relative/bin', home].join(':'), home);
    // a shallow folder like ~/.cargo is never opened whole; a tool's own install folder is
    assert.deepEqual(got, [join(home, '.cargo/bin'), join(home, '.nvm/versions/node/v24.1.0'), join(home, '.nvm/versions/node/v24.1.0/bin')]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------------------- claude adapter

test('claude-cli: a sandboxed check turn gets Bash and the --settings file; other turns get no Bash', () => {
  const policy = { root: '/w', denyRead: [], denyWrite: [] };
  const p = new ClaudeCliProvider(FAKE, undefined, () => true);
  const check = p.buildArgs({ system: 's', prompt: 'p', sandbox: policy }, 'sys.md', 'settings.json');
  assert.match(check[check.indexOf('--tools') + 1], /\bBash\b/);
  assert.equal(check[check.indexOf('--settings') + 1], 'settings.json');
  assert.ok(check.includes('--restricted'), 'user and project settings still never apply');
  const work = p.buildArgs({ system: 's', prompt: 'p' });
  assert.doesNotMatch(work[work.indexOf('--tools') + 1], /Bash/);
  assert.ok(!work.includes('--settings'));
  assert.equal(p.codeAccess({ allowShell: false, sandbox: true }), 'sandbox');
  assert.equal(p.codeAccess({ allowShell: false, sandbox: false }), 'none');
  assert.equal(p.codeAccess({ allowShell: true, sandbox: true }), 'unconfined');
  // without a sandbox on this machine a check can't run code, and says so: no fake "tested"
  const bare = new ClaudeCliProvider(FAKE, undefined, () => false);
  assert.equal(bare.codeAccess({ allowShell: false, sandbox: true }), 'none');
  const noSandbox = bare.buildArgs({ system: 's', prompt: 'p', sandbox: policy });
  assert.doesNotMatch(noSandbox[noSandbox.indexOf('--tools') + 1], /Bash/);
  // chat providers never run code
  assert.equal(codeAccessOf(new MockProvider(), { allowShell: true, sandbox: true }), 'none');
});

// --------------------------------------------------------------------------- honest verification

test('parseVerified reads the method agents write in several shapes', () => {
  assert.deepEqual(parseVerified({ method: 'executed', how: 'Ran node test.js: 4 passed' }), { method: 'executed', how: 'Ran node test.js: 4 passed' });
  assert.deepEqual(parseVerified('rendered: looked at the screenshot'), { method: 'rendered', how: 'looked at the screenshot' });
  assert.equal(parseVerified({ method: 'tested' })?.method, 'executed');
  assert.equal(parseVerified({ method: 'code review' })?.method, 'read');
  assert.equal(parseVerified(null), null);
  assert.equal(parseVerified({ method: 'vibes' }), null);
  const r = parseReport('<report>{"status":"done","summary":"ok","review":{"verdict":"approve","notes":""},"verified":{"method":"executed","how":"ran it"}}</report>');
  assert.deepEqual(r.verified, { method: 'executed', how: 'ran it' });
});

test('checkClaim: a claim to have run or seen something that did not happen counts as reading only', () => {
  const ran = { method: 'executed' as const, how: 'ran the tests' };
  assert.equal(checkClaim(ran, { code: 'sandbox', commandsRun: 3, pageChecked: false }).verified.method, 'executed');
  assert.equal(checkClaim(ran, { code: 'sandbox', commandsRun: 0, pageChecked: false }).verified.method, 'read');
  assert.match(checkClaim(ran, { code: 'none', pageChecked: false }).downgraded!, /could not run anything/);
  // providers that don't count commands (codex, agy) are taken at their word when they can run code
  assert.equal(checkClaim(ran, { code: 'sandbox', pageChecked: false }).verified.method, 'executed');
  const saw = { method: 'rendered' as const, how: 'the board shows' };
  assert.equal(checkClaim(saw, { code: 'none', pageChecked: true }).verified.method, 'rendered');
  assert.equal(checkClaim(saw, { code: 'none', pageChecked: false }).verified.method, 'read');
  const silent = checkClaim(null, { code: 'sandbox', commandsRun: 2, pageChecked: true });
  assert.deepEqual([silent.verified.method, silent.stated], ['read', false]);
});

test('abilities: the planner and each turn are told what agents can and cannot do', () => {
  const none = plannerAbilities({ checksRunCode: 'none', workRunsCode: 'none', pageCheck: false });
  assert.match(none, /cannot run anything/);
  assert.match(none, /Nobody can open a browser/);
  assert.match(none, /Never ask anyone to "try it in a browser"/);
  const some = plannerAbilities({ checksRunCode: 'sandbox', workRunsCode: 'none', pageCheck: true });
  assert.match(some, /Reviews and check tasks can run code .* in a sandbox/);
  assert.match(some, /Orchez itself opens a web page/);
  assert.match(turnAbilities({ code: 'none', pageCheck: 'none', verifying: true }), /Run code: no/);
  assert.match(turnAbilities({ code: 'sandbox', pageCheck: 'given', verifying: true }), /Never claim you ran or saw something you didn’t/);
});

test('the plan marks the closing check as a check task, even when the model forgot to', () => {
  const plan = normalizePlan({
    agents: [
      { id: 'maker', name: 'Maker', role: 'r' },
      { id: 'checker', name: 'Checker', role: 'r' },
    ],
    tasks: [
      { title: 'Build it', assignee: 'maker', reviewer: 'checker' },
      { title: 'Write tests', assignee: 'checker', reviewer: 'maker', check: true },
      { title: 'Final check against the job', assignee: 'checker', dependsOn: [1, 2] },
    ],
  }, 'make it').plan;
  assert.deepEqual(
    plan.tasks.map((t) => !!t.check),
    [false, true, true],
  );
});

// ---------------------------------------------------------------------------------- the finish

test('regression: a run nobody tested finishes as "Done, not tested", not a green Done', async () => {
  const t = setup({ mock: { strictReview: false } });
  try {
    const run = await t.engine.createRun({ task: 'make a page', providerId: 'mock', teamSize: 2 });
    await t.engine.start(run.id);
    await t.engine.waitForLoop(run.id);
    const done = t.store.getRun(run.id)!;
    assert.equal(done.status, 'done');
    assert.equal(done.tested, false);
    assert.match(done.statusNote ?? '', /nobody ran the work or opened the page/);
    const status = t.store.eventsAfter(run.id, 0, 9999).filter((e) => e.type === 'run.status').at(-1)!;
    assert.equal(status.data.tested, false);
    const report = runReport(t.store, run.id);
    assert.equal(report.tested, false);
    assert.equal(report.verified.length, 0);
    assert.ok(report.notVerified.every((x) => x.method === 'read'));
    // the mock's reviews say they only read the work, and the final check is a check task
    assert.equal(t.store.getTasks(run.id).at(-1)!.kind, 'check');
  } finally {
    await t.cleanup();
  }
});

test('doneNote says exactly what was tested', () => {
  assert.match(doneNote({ tested: false, notVerified: [] }), /nobody ran the work/);
  assert.match(doneNote({ tested: true, notVerified: [{} as never] }), /1 task was only read/);
  assert.match(doneNote({ tested: true, notVerified: [] }), /ran the work or opened the page/);
});

/**
 * A small scripted team: Maker builds index.html, Checker reviews it (and claims it looked
 * at the page), then runs the final check (and claims it ran code, which a chat provider
 * can't). Its requests capture every prompt it was given.
 */
class Scripted implements Provider {
  id = 'scripted';
  defaultModel = null;
  label = 'Scripted';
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
          { id: 'maker', name: 'Maker', role: 'Builds the page.' },
          { id: 'checker', name: 'Checker', role: 'Checks it.' },
        ],
        tasks: [
          { title: 'Build the page', description: 'index.html', assignee: 'maker', reviewer: 'checker' },
          { title: 'Final check', description: 'Check it all.', assignee: 'checker', reviewer: null, dependsOn: [1], check: true },
        ],
      };
      return { text: '```json\n' + JSON.stringify(plan) + '\n```' };
    }
    if (/## Your turn: REVIEW T1/.test(req.prompt)) {
      return {
        text: '<report>{"status":"done","summary":"Looks right.","review":{"verdict":"approve","notes":""},"verified":{"method":"rendered","how":"The page shows the heading and one console error."}}</report>',
      };
    }
    if (/## Your turn: T2/.test(req.prompt)) {
      return { text: '<report>{"status":"done","summary":"All good.","review":{"verdict":"approve"},"verified":{"method":"executed","how":"Ran the tests, all pass."},"messages":[{"to":"user","body":"Please try it on your phone."}]}</report>' };
    }
    return {
      text: '<file path="index.html">\n<!doctype html><title>Hi</title><h1>Hello</h1><script>console.error("boom")</script>\n</file>\n<report>{"status":"done","summary":"Built it."}</report>',
    };
  }
}

test('reviews get Orchez’s own look at the page; claims that did not happen are not believed', async () => {
  const checked: string[] = [];
  const renderer: PageRenderer = {
    async check(dir, entry): Promise<PageCheck> {
      checked.push(`${dir}|${entry}`);
      return { entry, title: 'Hi', text: 'Hello', headings: ['h1: Hello'], controls: [], imageProblems: [], errors: ['console.error: boom'], blocked: [], views: [] };
    },
  };
  const scripted = new Scripted();
  const t = setup({ extra: [scripted], renderer });
  try {
    const run = await t.engine.createRun({ task: 'make a page', providerId: 'scripted' });
    // the planner was told what agents can do (a chat provider can't run code; Orchez opens pages)
    assert.match(scripted.requests[0].prompt, /Orchez itself opens a web page/);
    assert.match(scripted.requests[0].prompt, /cannot run anything/);
    await t.engine.start(run.id);
    await t.engine.waitForLoop(run.id);
    const done = t.store.getRun(run.id)!;
    assert.equal(done.status, 'done', done.statusNote ?? '');
    // the review and the final check each got the page opened, from their own worktree
    assert.equal(checked.length, 2);
    assert.ok(checked.every((c) => c.endsWith('|index.html') && c.replace(/\\/g, '/').includes('/worktrees/checker')));
    const review = scripted.requests.find((r) => /## Your turn: REVIEW T1/.test(r.prompt))!;
    assert.match(review.prompt, /## Orchez opened index.html for you/);
    assert.match(review.prompt, /console.error: boom/);
    assert.match(review.system, /Run code: no/);
    // the build turn is not a check: no page check, no "verified"
    const build = scripted.requests.find((r) => /## Your turn: T1/.test(r.prompt))!;
    assert.doesNotMatch(build.prompt, /Orchez opened/);

    const report = runReport(t.store, run.id);
    assert.equal(report.tested, true);
    assert.deepEqual(
      report.verified.map((v) => [v.taskId, v.method]),
      [['T1', 'rendered']],
    );
    // a chat provider can't run code, so "Ran the tests" is not believed
    assert.deepEqual(
      report.notVerified.map((v) => [v.taskId, v.method]),
      [['T2', 'read']],
    );
    assert.match(report.notVerified[0].downgraded!, /could not run anything/);
    const warnings = t.store.eventsAfter(run.id, 0, 9999).filter((e) => e.type === 'run.warning').map((e) => String(e.data.message));
    assert.ok(warnings.some((w) => /counts as reading only/.test(w)));
    // the finish lists only open questions: a note to the person that asks nothing isn't one
    assert.deepEqual(report.requests, []);
    assert.ok(t.store.getMessages(run.id).some((m) => m.to === 'user' && m.body === 'Please try it on your phone.'), 'the note is still in the activity');
    assert.equal(done.tested, true);
    assert.match(done.statusNote ?? '', /1 task was only read/);
  } finally {
    await t.cleanup();
  }
});

test('with checks turned off, nothing is opened and the run says it was not tested', async () => {
  let opened = 0;
  const renderer: PageRenderer = {
    async check(_d, entry) {
      opened++;
      return { entry, title: '', text: '', headings: [], controls: [], imageProblems: [], errors: [], blocked: [], views: [] };
    },
  };
  const t = setup({ extra: [new Scripted()], renderer });
  try {
    const run = await t.engine.createRun({ task: 'make a page', providerId: 'scripted', settings: { verify: false } });
    await t.engine.start(run.id);
    await t.engine.waitForLoop(run.id);
    assert.equal(opened, 0);
    assert.equal(t.store.getRun(run.id)!.tested, false);
  } finally {
    await t.cleanup();
  }
});

// ------------------------------------------------------------------------------- store migration

test('a database from 0.1 gets the new columns and its runs and tasks keep working', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchez-db-'));
  try {
    const file = join(dir, 'state.db');
    const old = new DatabaseSync(file);
    old.exec(`CREATE TABLE runs (id TEXT PRIMARY KEY, title TEXT NOT NULL, task TEXT NOT NULL, status TEXT NOT NULL, provider_id TEXT NOT NULL, model TEXT, workspace TEXT NOT NULL, settings TEXT NOT NULL, turns_used INTEGER NOT NULL DEFAULT 0, status_note TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, owner TEXT, heartbeat_at INTEGER);
      CREATE TABLE tasks (run_id TEXT NOT NULL, id TEXT NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL, assignee TEXT, reviewer TEXT, status TEXT NOT NULL, depends_on TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, note TEXT, created_by TEXT NOT NULL, position INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (run_id, id));
      INSERT INTO runs VALUES ('r1','t','t','done','mock',NULL,'/w','{}',3,'Every task on the board is done.',1,1,NULL,NULL);
      INSERT INTO tasks VALUES ('r1','T1','x','','a',NULL,'done','[]',0,NULL,'planner',0,1);`);
    old.close();
    const store = new Store(file);
    try {
      assert.equal(store.getRun('r1')!.tested, null, 'an old finished run is not called untested');
      assert.equal(store.getTasks('r1')[0].kind, 'work');
      store.updateRun('r1', { tested: false });
      assert.equal(store.getRun('r1')!.tested, false);
      assert.equal(store.getRun('r1')!.project, null, 'an old run started from an empty folder');
      const project = { root: '/p', name: 'p', subdir: null, base: 'abc', branch: 'main', testCommand: null, envs: [], submodules: [], handback: null };
      store.updateRun('r1', { project });
      assert.deepEqual(store.getRun('r1')!.project, project);
    } finally {
      store.close();
    }
    new Store(file).close(); // opening again is a no-op
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------------------------ site server

test('findEntryPage picks the page a folder opens on', () => {
  assert.equal(findEntryPage('/nope', ['README.md', 'index.html', 'about.html']), 'index.html');
  assert.equal(findEntryPage('/nope', ['game.html', 'b.html']), 'b.html');
  assert.equal(findEntryPage('/nope', ['site/index.html', 'src/app.ts']), 'site/index.html');
  assert.equal(findEntryPage('/nope', ['README.md', 'a/b/index.html']), null);
});

test('site server: read-only, this computer only, never hidden files, links or anything outside', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'orchez-site-')));
  const outside = realpathSync(mkdtempSync(join(tmpdir(), 'orchez-outside-')));
  writeFileSync(join(root, 'index.html'), '<h1>hi</h1>');
  mkdirSync(join(root, 'sub'));
  writeFileSync(join(root, 'sub', 'index.html'), 'sub');
  mkdirSync(join(root, '.git'));
  writeFileSync(join(root, '.git', 'config'), 'secret');
  writeFileSync(join(root, '.env'), 'KEY=1');
  writeFileSync(join(outside, 'secret.txt'), 'outside');
  symlinkSync(join(outside, 'secret.txt'), join(root, 'link.txt'));
  symlinkSync(outside, join(root, 'linkdir'));
  const site = await startSiteServer(root);
  // node:http, because fetch won't send a Host header of our choosing
  const get = (path: string, init: { method?: string; host?: string } = {}) =>
    new Promise<{ status: number; headers: Record<string, unknown>; text: () => Promise<string> }>((res, rej) => {
      const r = request({ host: '127.0.0.1', port: site.port, path, method: init.method ?? 'GET', headers: { host: init.host ?? `127.0.0.1:${site.port}` } }, (m) => {
        const chunks: Buffer[] = [];
        m.on('data', (c: Buffer) => chunks.push(c));
        m.on('end', () => res({ status: m.statusCode!, headers: m.headers, text: async () => Buffer.concat(chunks).toString() }));
      });
      r.on('error', rej);
      r.end();
    });
  try {
    const ok = await get('/');
    assert.equal(ok.status, 200);
    assert.equal(await ok.text(), '<h1>hi</h1>');
    assert.equal(ok.headers['content-type'], 'text/html; charset=utf-8');
    assert.equal(ok.headers['x-content-type-options'], 'nosniff');
    assert.equal(ok.headers['cross-origin-opener-policy'], 'same-origin');
    assert.equal(await (await get('/sub')).text(), 'sub');
    assert.equal((await get('/', { host: `localhost:${site.port}` })).status, 200);
    // DNS rebinding: another name pointing at 127.0.0.1 is refused
    assert.equal((await get('/', { host: `evil.example:${site.port}` })).status, 403);
    assert.equal((await get('/', { host: '127.0.0.1:4317' })).status, 403);
    for (const method of ['POST', 'PUT', 'DELETE']) assert.equal((await get('/index.html', { method })).status, 405, method);
    for (const p of ['/.git/config', '/.env', '/sub/../.git/config', '/%2e%2e/%2e%2e/etc/passwd', '/..%2f..%2fetc/passwd', '/link.txt', '/linkdir/secret.txt', '/a%5c..%5c.env', '/index.html%00.png']) {
      const res = await get(p);
      assert.equal(res.status, 404, p);
      assert.doesNotMatch(await res.text(), /secret|outside|KEY=1|root:/, p);
    }
    assert.equal(sitePath(root, '/../../etc/passwd'), null);
  } finally {
    await site.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------------------- failure paths

test('the closing task is a check only when it checks: "Write tests" at the end is work', () => {
  const agents = [
    { id: 'maker', name: 'Maker', role: 'r' },
    { id: 'checker', name: 'Checker', role: 'r' },
  ];
  const last = (title: string) => normalizePlan({ agents, tasks: [{ title: 'Build it', assignee: 'maker', reviewer: 'checker' }, { title, assignee: 'checker' }] }, 'x').plan.tasks[1].check ?? false;
  assert.equal(last('Write tests'), false);
  assert.equal(last('Add unit tests for the parser'), false);
  assert.equal(last('Test the whole app'), true);
  assert.equal(last('Final check against the job'), true);
  assert.equal(last('Make sure the tests pass'), true);
});

test('a page check that fails: one retry for a dropped connection, none for a slow page, and the review is told', async () => {
  for (const [why, perCheck] of [
    ['Chrome closed the connection', 2],
    ['the page did not finish within 45s', 1],
  ] as const) {
    let calls = 0;
    const renderer: PageRenderer = {
      async check() {
        calls++;
        throw new Error(why);
      },
    };
    const scripted = new Scripted();
    const t = setup({ extra: [scripted], renderer });
    try {
      const run = await t.engine.createRun({ task: 'make a page', providerId: 'scripted' });
      await t.engine.start(run.id);
      await t.engine.waitForLoop(run.id);
      const done = t.store.getRun(run.id)!;
      assert.equal(done.status, 'done', 'a failed render is never a failed turn');
      assert.equal(calls, 2 * perCheck, why);
      const review = scripted.requests.find((r) => /## Your turn: REVIEW T1/.test(r.prompt))!;
      assert.match(review.prompt, /## Orchez could not open index.html/);
      assert.match(review.system, /tried to open the web page for you and could not/);
      const warnings = t.store.eventsAfter(run.id, 0, 9999).filter((e) => e.type === 'run.warning').map((e) => String(e.data.message));
      assert.ok(warnings.some((w) => w.includes(`Orchez could not open index.html for Checker: ${why}`)), warnings.join('\n'));
      // the reviewer said "rendered", but no page was opened: reading only, and not tested
      const report = runReport(t.store, run.id);
      assert.equal(report.tested, false);
      assert.match(report.notVerified.find((v) => v.taskId === 'T1')!.downgraded!, /Orchez did not open one/);
      assert.equal(done.tested, false);
    } finally {
      await t.cleanup();
    }
  }
});

test('Chrome that is missing, crashes or never starts: a clear error, and nothing left behind', { skip: process.platform === 'win32' && 'the fakes are sh scripts' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchez-fake-chrome-'));
  // Each fake Chrome writes down the profile folder it was given, to check it was removed.
  const record = 'for a in "$@"; do case "$a" in --user-data-dir=*) echo "${a#--user-data-dir=}" >> "$0.profiles";; esac; done\n';
  try {
    await assert.rejects(launchChrome({ bin: join(dir, 'nope') }), /Chrome did not start: could not be started/);
    writeFileSync(join(dir, 'crash'), `#!/bin/sh\n${record}echo "no display" >&2\nexit 3\n`, { mode: 0o755 });
    await assert.rejects(launchChrome({ bin: join(dir, 'crash') }), /Chrome did not start: exited \(3\)\nno display/);
    writeFileSync(join(dir, 'slow'), `#!/bin/sh\n${record}echo $$ > "$0.pid"\nexec sleep 30\n`, { mode: 0o755 });
    const site = join(dir, 'site');
    mkdirSync(site);
    writeFileSync(join(site, 'index.html'), '<h1>hi</h1>');
    await assert.rejects(launchChrome({ bin: join(dir, 'slow'), timeoutMs: 600 }), /Chrome did not start: no DevTools connection/);
    const pid = Number(readFileSync(join(dir, 'slow.pid'), 'utf8'));
    assert.throws(() => process.kill(pid, 0), 'the stuck Chrome was stopped');
    // Stopping the turn while Chrome is still starting doesn't wait out the start allowance.
    // Stop once the fake Chrome has really started: on a slow machine a fixed 400 ms could pass
    // before checkPage had launched it, and then nothing was starting when the turn stopped.
    const ac = new AbortController();
    const starting = () => {
      try {
        return readFileSync(join(dir, 'slow.profiles'), 'utf8').trim().split('\n').length >= 2;
      } catch {
        return false;
      }
    };
    const poll = setInterval(() => starting() && ac.abort(), 20);
    const t0 = Date.now();
    await assert.rejects(checkPage(site, 'index.html', { bin: join(dir, 'slow'), signal: ac.signal }), /^Error: Stopped$/).finally(() => clearInterval(poll));
    assert.ok(Date.now() - t0 < 5000, 'stopped promptly');
    const pid2 = Number(readFileSync(join(dir, 'slow.pid'), 'utf8'));
    assert.throws(() => process.kill(pid2, 0), 'the starting Chrome was stopped');
    const used = ['crash', 'slow'].flatMap((b) => readFileSync(join(dir, `${b}.profiles`), 'utf8').trim().split('\n'));
    assert.equal(used.length, 3);
    for (const profile of used) {
      assert.ok(profile.startsWith(join(orchezTempRoot(), 'orchez-chrome-')), profile);
      assert.ok(!existsSync(profile), `${profile} was left behind`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('claude-cli: a sandbox that cannot start is a plain, non-retryable error; other failures may be retried', { skip: process.platform === 'win32' && 'the fakes are sh scripts' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchez-fake-claude-'));
  try {
    const bin = join(dir, 'claude');
    writeFileSync(bin, '#!/bin/sh\ncat > /dev/null\necho "Error: sandbox required but unavailable: bwrap: setting up uid map: Permission denied" >&2\nexit 1\n', { mode: 0o755 });
    const policy = { root: dir, denyRead: [], denyWrite: [] };
    const p = new ClaudeCliProvider(bin, 30_000, () => true);
    await assert.rejects(p.run({ system: 's', prompt: 'p', cwd: dir, sandbox: policy }), (err: Error & { retryable?: boolean }) => {
      assert.match(err.message, /sandbox could not start, so the check did not run anything/);
      assert.match(err.message, /Permission denied/);
      assert.equal(err.retryable, false);
      return true;
    });
    // the same failure on a turn without the sandbox is not blamed on it
    await assert.rejects(p.run({ system: 's', prompt: 'p', cwd: dir }), (err: Error & { retryable?: boolean }) => {
      assert.match(err.message, /exited without a result/);
      assert.equal(err.retryable, true);
      return true;
    });
    // bubblewrap that is installed but can't run (AppArmor) means no sandbox
    writeFileSync(join(dir, 'bwrap-ok'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    writeFileSync(join(dir, 'bwrap-denied'), '#!/bin/sh\necho "bwrap: setting up uid map: Permission denied" >&2\nexit 1\n', { mode: 0o755 });
    assert.equal(bwrapWorks(join(dir, 'bwrap-ok')), true);
    assert.equal(bwrapWorks(join(dir, 'bwrap-denied')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('site server: a file over 25 MB is refused, and a folder is never read as a file', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'orchez-site-')));
  writeFileSync(join(root, 'index.html'), 'hi');
  // a sparse file: big on paper, nothing written to disk
  const fd = openSync(join(root, 'big.bin'), 'w');
  ftruncateSync(fd, 26 * 1024 * 1024);
  closeSync(fd);
  mkdirSync(join(root, 'folder.png'));
  const site = await startSiteServer(root);
  try {
    assert.equal((await fetch(`${site.origin}big.bin`)).status, 413);
    assert.equal((await fetch(`${site.origin}folder.png`)).status, 404);
    assert.equal(readBytesNoFollow(join(root, 'folder.png')), null);
    // A link is never read through, here or in a run's files: on Windows, where the open itself
    // follows links, by checking that the name is still the file that was opened.
    writeFileSync(join(root, 'real.txt'), 'secret');
    symlinkSync(join(root, 'real.txt'), join(root, 'link.txt'));
    assert.equal(readBytesNoFollow(join(root, 'link.txt')), null);
    assert.equal(readFileNoFollow(join(root, 'link.txt'), 1000), null);
    assert.equal((await fetch(`${site.origin}link.txt`)).status, 404);
    assert.equal(readBytesNoFollow(join(root, 'index.html'))?.toString(), 'hi');
    // the page check's own server keeps the page's connections at home
    const isolated = await startSiteServer(root, { isolate: true });
    try {
      assert.equal((await fetch(isolated.origin)).headers.get('content-security-policy'), ISOLATE_CSP);
      assert.match(ISOLATE_CSP, /default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:; connect-src 'self'; worker-src 'self' blob:/);
    } finally {
      await isolated.close();
    }
    assert.doesNotMatch((await fetch(site.origin)).headers.get('content-security-policy')!, /connect-src/, '"Open the page" leaves the page alone');
  } finally {
    await site.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Orchez keeps its temp files in one folder of its own, on every system', () => {
  // Windows uses it too (job cards), so it must be made there as well.
  const st = statSync(orchezTempRoot());
  assert.ok(st.isDirectory());
  if (process.platform !== 'win32') assert.equal(st.mode & 0o777, 0o700); // no file modes on Windows
});

test('sandboxed checks cannot read the temp folder', { skip: process.platform === 'win32' && "Claude Code's sandbox is macOS and Linux only" }, () => {
  const root = orchezTempRoot();
  const ws = new Workspace('/runs/r1');
  const settings = claudeSandboxSettings(sandboxPolicy('/home/o', ws, 'tester'), { env: {}, home: '/home/u' });
  assert.ok(settings.sandbox.filesystem.denyRead.includes(realpathSync(root)), settings.sandbox.filesystem.denyRead.join('\n'));
  // the worktree's .git pointer and main/ (with the run's .git) are read-only to a check
  assert.deepEqual(settings.sandbox.filesystem.denyWrite, ['/runs/r1/main', '/runs/r1/worktrees/tester/.git']);
});

test('the private temp folder: ours, 0700 and never a link, checked every time, with a fallback that is ours too', { skip: process.platform === 'win32' && 'POSIX file modes and user ids' }, () => {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'orchez-tmpcheck-')));
  const saved = { TMPDIR: process.env.TMPDIR, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR, HOME: process.env.HOME };
  try {
    process.env.TMPDIR = join(scratch, 'tmp');
    process.env.HOME = join(scratch, 'home');
    delete process.env.XDG_RUNTIME_DIR;
    mkdirSync(join(scratch, 'tmp'));
    const [usual, fallback] = tempRootCandidates();
    assert.equal(usual, join(scratch, 'tmp', `orchez-${process.getuid!()}`));
    // made on first use, 0700
    assert.equal(orchezTempRoot(), usual);
    assert.equal(statSync(usual).mode & 0o777, 0o700);
    // cleaned away while Orchez runs: made again, not an error
    rmSync(usual, { recursive: true });
    assert.ok(makeTempDir('orchez-card-').startsWith(`${usual}/orchez-card-`));
    // open to others (someone could have planted files): not trusted, the home folder is used
    chmodSync(usual, 0o777);
    assert.equal(isPrivate(usual), false);
    assert.equal(orchezTempRoot(), fallback);
    assert.ok(fallback.startsWith(join(scratch, 'home')));
    assert.equal(statSync(fallback).mode & 0o777, 0o700);
    // a link at the name is never followed
    rmSync(usual, { recursive: true });
    mkdirSync(join(scratch, 'elsewhere'), { mode: 0o700 });
    symlinkSync(join(scratch, 'elsewhere'), usual);
    assert.equal(orchezTempRoot(), fallback);
    // a file at the name: the same
    rmSync(usual);
    writeFileSync(usual, 'x');
    assert.equal(orchezTempRoot(), fallback);
    // the sandbox closes every place the folder can be
    const settings = claudeSandboxSettings({ root: '/w', denyRead: [], denyWrite: [] }, { env: {}, home: '/home/u' });
    for (const c of tempRootCandidates()) assert.ok(settings.sandbox.filesystem.denyRead.includes(c), c);
    // the start-up sweep looks in the private folders and the old place, and only at old folders
    const old = makeTempDir('orchez-chrome-');
    mkdirSync(join(scratch, 'tmp', 'orchez-card-legacy'));
    mkdirSync(join(scratch, 'tmp', 'unrelated-'));
    const removed = sweepTempDirs({ olderThanMs: -60_000 });
    assert.ok(removed.includes(basename(old)), removed.join(', '));
    assert.ok(removed.includes('orchez-card-legacy'), removed.join(', '));
    assert.ok(existsSync(join(scratch, 'tmp', 'unrelated-')));
    assert.deepEqual(sweepTempDirs({ olderThanMs: 60 * 60_000 }), [], 'new folders are left alone');
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k];
    else process.env[k] = v;
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('a check turn: the page check starts in a clean .orchez, its Chrome is recorded while it runs, and a Stop during it is a Stop', async () => {
  let seen: { stale: boolean; recorded: boolean } | null = null;
  let t: ReturnType<typeof setup>;
  // A real process standing in for Chrome, in its own group, so recording it is harmless.
  const fake = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
  const renderer: PageRenderer = {
    async check(dir, entry, o = {}) {
      o.onSpawn?.(fake.pid!);
      const runId = t.store.listRuns()[0].id;
      seen = { stale: existsSync(join(dir, '.orchez', 'stale.txt')), recorded: t.store.processes(runId).some((p) => p.pid === fake.pid) };
      return { entry, title: 'Hi', text: 'Hello', headings: [], controls: [], imageProblems: [], errors: [], blocked: [], views: [] };
    },
  };
  const scripted = new Scripted();
  t = setup({ extra: [scripted], renderer });
  try {
    const run = await t.engine.createRun({ task: 'make a page', providerId: 'scripted' });
    // something left in .orchez by an earlier turn (or planted)
    const origStart = scripted.run.bind(scripted);
    scripted.run = async (req) => {
      const out = await origStart(req);
      if (/## Your turn: T1/.test(req.prompt)) {
        const wt = await new Workspace(t.store.getRun(run.id)!.workspace).ensureWorktree('checker');
        mkdirSync(join(wt, '.orchez'), { recursive: true });
        writeFileSync(join(wt, '.orchez', 'stale.txt'), 'old');
      }
      return out;
    };
    await t.engine.start(run.id);
    await t.engine.waitForLoop(run.id);
    const warn = t.store.eventsAfter(run.id, 0, 9999).filter((e) => e.type === 'run.warning').map((e) => String(e.data.message));
    assert.deepEqual(seen, { stale: false, recorded: true }, `${t.store.getRun(run.id)!.statusNote}\n${warn.join('\n')}`);
    assert.equal(t.store.processes(run.id).length, 0, 'the record is cleared after the page check');
  } finally {
    fake.kill('SIGKILL');
    await t.cleanup();
  }

  // Stop while the page is being opened: the turn ends as stopped, with no "could not open" warning.
  const slow: PageRenderer = {
    check: (_dir, _entry, o = {}) =>
      new Promise((_, rej) => {
        o.signal?.addEventListener('abort', () => rej(new Error('Stopped')), { once: true });
      }),
  };
  const s2 = new Scripted();
  const t2 = setup({ extra: [s2], renderer: slow });
  try {
    const run = await t2.engine.createRun({ task: 'make a page', providerId: 'scripted' });
    // not awaited: it would wait for the page check, which only ends with the Stop below
    const started = t2.engine.start(run.id);
    const until = Date.now() + 10_000;
    while (!t2.store.eventsAfter(run.id, 0, 9999).some((e) => e.type === 'turn.activity' && /is opening index.html/.test(String(e.data.summary)))) {
      if (Date.now() > until) assert.fail('the page check never started');
      await new Promise((r) => setTimeout(r, 20));
    }
    t2.engine.stop(run.id);
    await started;
    await t2.engine.waitForLoop(run.id);
    assert.equal(t2.store.getRun(run.id)!.status, 'stopped');
    const warnings = t2.store.eventsAfter(run.id, 0, 9999).filter((e) => e.type === 'run.warning').map((e) => String(e.data.message));
    assert.ok(!warnings.some((w) => /could not open/.test(w)), warnings.join('\n'));
    assert.ok(!s2.requests.some((r) => /REVIEW T1/.test(r.prompt)), 'the review was not sent to the AI');
  } finally {
    await t2.cleanup();
  }
});
