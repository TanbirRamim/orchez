import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AnthropicProvider, Engine, MockProvider, ProviderRegistry, Store, git, type RunEvent } from '@orchez/core';
import { SiteServers, createApp, startDaemon } from '../src/server.ts';

function make(opts: Parameters<typeof createApp>[1] = {}) {
  const home = mkdtempSync(join(tmpdir(), 'orchez-api-'));
  const store = new Store(join(home, 'state.db'));
  const engine = new Engine({
    store,
    providers: new ProviderRegistry([new MockProvider({ latencyMs: 0 }), new AnthropicProvider({ env: {} })]),
    home,
    pollMs: 20,
    renderer: null,
    projectRoots: [tmpdir()],
  });
  const app = createApp(engine, opts);
  const req = (path: string, init: RequestInit & { json?: unknown } = {}) => {
    const headers: Record<string, string> = { host: 'localhost:4317', ...(init.headers as Record<string, string>) };
    if (init.method && init.method !== 'GET') headers['x-orchez'] ??= '1';
    if (init.json !== undefined) headers['content-type'] = 'application/json';
    return app.request(path, { ...init, headers, body: init.json !== undefined ? JSON.stringify(init.json) : init.body });
  };
  return { home, store, engine, req, done: async () => { await engine.shutdown(); store.close(); rmSync(home, { recursive: true, force: true }); } };
}

// Generous: git is several times slower on the Windows runners (a mock run there takes 12 to 19 s,
// and has taken 23). Only a failure waits this long.
const until = async (fn: () => boolean, ms = process.platform === 'win32' ? 60_000 : 20_000) => {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
};

test('create, edit, start and finish a run over the API', async () => {
  const t = make();
  try {
    const res = await t.req('/api/runs', { method: 'POST', json: { task: 'make a game', providerId: 'mock', teamSize: 2 } });
    assert.equal(res.status, 202);
    const run = await res.json();
    await until(() => t.store.getRun(run.id)!.status === 'draft');
    const snap = await (await t.req(`/api/runs/${run.id}`)).json();
    assert.equal(snap.agents.length, 2);
    assert.equal(snap.run.title, 'make a game');

    const edit = await t.req(`/api/runs/${run.id}/agents/builder`, { method: 'PATCH', json: { prompt: snap.agents[0].prompt + '\nextra rule\n' } });
    assert.equal((await edit.json()).rev, 2);
    assert.equal((await t.req(`/api/runs/${run.id}/messages`, { method: 'POST', json: { to: 'builder', body: 'hi' } })).status, 201);
    assert.equal((await t.req(`/api/runs/${run.id}/agents`, { method: 'POST', json: { name: 'Helper' } })).status, 201);
    assert.equal((await t.req(`/api/runs/${run.id}/agents/helper`, { method: 'DELETE' })).status, 200);

    const started = await (await t.req(`/api/runs/${run.id}/start`, { method: 'POST' })).json();
    assert.equal(started.status, 'running');
    await until(() => t.store.getRun(run.id)!.status === 'done');
  } finally {
    await t.done();
  }
});

test('the finish over the API: what was checked, the page, and a read-only server for it', async () => {
  const sites = new SiteServers();
  const t = make({ sites });
  try {
    const run = await (await t.req('/api/runs', { method: 'POST', json: { task: 'make a page', providerId: 'mock', teamSize: 2, settings: { maxTurns: 40 } } })).json();
    await until(() => t.store.getRun(run.id)!.status === 'draft');
    // no page yet
    assert.equal((await t.req(`/api/runs/${run.id}/site`, { method: 'POST' })).status, 404);
    await t.req(`/api/runs/${run.id}/start`, { method: 'POST' });
    await until(() => t.store.getRun(run.id)!.status === 'done');
    const report = await (await t.req(`/api/runs/${run.id}/report`)).json();
    assert.equal(report.tested, false);
    assert.equal(report.page, null);
    assert.deepEqual(report.abilities, { checksRunCode: 'none', workRunsCode: 'none', pageCheck: false });
    assert.equal((await (await t.req(`/api/runs/${run.id}`)).json()).run.tested, false);

    // a page in the result gets its own server on 127.0.0.1, separate from the app
    writeFileSync(join(run.workspace, 'main', 'index.html'), '<h1>hi</h1>');
    const site = await (await t.req(`/api/runs/${run.id}/site`, { method: 'POST' })).json();
    assert.equal(site.page, 'index.html');
    assert.match(site.url, /^http:\/\/127\.0\.0\.1:\d+\/index\.html$/);
    assert.notEqual(new URL(site.url).port, '4317');
    assert.equal(await (await fetch(site.url)).text(), '<h1>hi</h1>');
    assert.equal((await fetch(new URL('/.git/config', site.url))).status, 404);
    // the same run reuses its server; deleting the run closes it
    assert.equal((await (await t.req(`/api/runs/${run.id}/site`, { method: 'POST' })).json()).url, site.url);
    await t.req(`/api/runs/${run.id}`, { method: 'DELETE' });
    await assert.rejects(fetch(site.url));
    // the endpoint is a write: a page on another site can't trigger it
    assert.equal((await t.req(`/api/runs/${run.id}/site`, { method: 'POST', headers: { 'x-orchez': '' } })).status, 403);
  } finally {
    await sites.close();
    await t.done();
  }
});

test('rejects foreign hosts, missing header and cross-origin writes', async () => {
  const t = make();
  try {
    assert.equal((await t.req('/api/runs', { headers: { host: 'evil.example' } })).status, 403);
    assert.equal((await t.req('/api/runs', { method: 'POST', headers: { 'x-orchez': '' }, json: { task: 'x', providerId: 'mock' } })).status, 403);
    assert.equal((await t.req('/api/runs', { method: 'POST', headers: { origin: 'https://evil.example' }, json: { task: 'x', providerId: 'mock' } })).status, 403);
    assert.equal((await t.req('/api/runs', { method: 'POST', headers: { origin: 'http://localhost:5173' }, json: { task: 'x', providerId: 'mock' } })).status, 202);
  } finally {
    await t.done();
  }
});

test('validation errors are readable', async () => {
  const t = make();
  try {
    const r = await t.req('/api/runs', { method: 'POST', json: { task: '  ', providerId: 'mock' } });
    assert.equal(r.status, 400);
    assert.match((await r.json()).error, /Describe the job/);
    assert.equal((await t.req('/api/runs', { method: 'POST', json: { task: 'x', providerId: 'nope' } })).status, 400);
    assert.equal((await t.req('/api/runs/nope')).status, 404);
  } finally {
    await t.done();
  }
});

test('the event stream replays history and follows new events', async () => {
  const t = make();
  try {
    const run = await t.engine.createRun({ task: 'job', providerId: 'mock', teamSize: 2 });
    const res = await t.req(`/api/runs/${run.id}/events?after=0`);
    assert.equal(res.headers.get('content-type')?.split(';')[0], 'text/event-stream');
    const reader = res.body!.getReader();
    const seen: RunEvent[] = [];
    let buf = '';
    t.engine.start(run.id);
    while (!seen.some((e) => e.type === 'run.status' && e.data.status === 'done')) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += new TextDecoder().decode(value);
      for (const m of buf.split('\n\n').slice(0, -1)) {
        const data = /data: (.*)/.exec(m)?.[1];
        if (data && m.includes('event: event')) seen.push(JSON.parse(data));
      }
      buf = buf.split('\n\n').at(-1)!;
    }
    await reader.cancel();
    assert.equal(seen[0].type, 'run.created');
    assert.ok(seen.some((e) => e.type === 'turn.end'));
    const seqs = seen.map((e) => e.seq);
    assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b));
  } finally {
    await t.done();
  }
});

test('the daemon listens on 127.0.0.1 and resumes interrupted runs on start', async () => {
  const home = mkdtempSync(join(tmpdir(), 'orchez-d-'));
  const providers = new ProviderRegistry([new MockProvider({ latencyMs: 0 })]);
  let d: Awaited<ReturnType<typeof startDaemon>> | null = null;
  try {
    // A run left "running" by a crashed process.
    const store = new Store(join(home, 'state.db'));
    const pre = new Engine({ store, providers, home, renderer: null });
    const run = await pre.createRun({ task: 'job', providerId: 'mock', teamSize: 2 });
    store.updateRun(run.id, { status: 'running' });
    store.close();

    d = await startDaemon({ home, port: 0, providers, quiet: true }).catch(() => null);
    assert.ok(d);
    assert.equal(d.host, '127.0.0.1', 'bound to loopback only');
    assert.ok(d.port > 0);
    assert.equal((await fetch(`http://127.0.0.1:${d.port}/api/health`)).status, 200);
    // A project's tests, run in Orchez's sandbox, may never reach this API.
    assert.ok(d.engine.closedPorts().includes(d.port));
    // So may the tests of a run another Orchez process drives on the same home (`orchez run`):
    // the daemon says where it listens, and every engine there closes that port.
    const cli = new Engine({ store: d.engine.store, providers, home, renderer: null });
    assert.ok(cli.closedPorts().includes(d.port), `${cli.closedPorts()} lacks ${d.port}`);
    await until(() => d!.engine.store.getRun(run.id)!.status === 'done');
    const port = d.port;
    await d.close();
    d = null;
    assert.ok(!cli.closedPorts().includes(port) || port === Number(process.env.ORCHEZ_PORT ?? 4317), 'not once it has stopped');
  } finally {
    // A failed wait must not leave the daemon listening: the test file would never exit.
    await d?.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('a stopping daemon keeps its ports announced until it no longer listens', async () => {
  const home = mkdtempSync(join(tmpdir(), 'orchez-d-'));
  const d = await startDaemon({ home, port: 0, providers: new ProviderRegistry([new MockProvider({ latencyMs: 0 })]), quiet: true, webDist: null });
  const announced = join(home, 'ports', `${process.pid}.json`);
  try {
    assert.ok(existsSync(announced));
    const closing = d.close();
    // Still listening while it shuts down: a test run starting now must still be kept off its port.
    assert.ok(existsSync(announced), 'announced while it still listens');
    await closing;
    assert.ok(!existsSync(announced), 'taken back once it has stopped');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('page servers say which ports they listen on while they are up, so test runs can be kept off them', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchez-site-'));
  const sites = new SiteServers();
  try {
    writeFileSync(join(dir, 'index.html'), '<p>hi</p>');
    const s = await sites.open('r1', dir);
    assert.deepEqual(sites.ports(), [s.port]);
    await sites.close('r1');
    assert.deepEqual(sites.ports(), []);
  } finally {
    await sites.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('run settings are validated: wrong types, out-of-range values and unknown keys are refused', async () => {
  const t = make();
  try {
    const post = (settings: unknown, extra: Record<string, unknown> = {}) => t.req('/api/runs', { method: 'POST', json: { task: 'x', providerId: 'mock', settings, ...extra } });
    for (const bad of [{ maxTurns: 'lots' }, { parallel: 500 }, { agentMaxSteps: -1 }, { maxFixCycles: 1.5 }, { maxTurns: null }, { verify: 'yes' }, { bogus: 1 }, 'nope', [1]]) {
      const r = await post(bad);
      assert.equal(r.status, 400, JSON.stringify(bad));
      assert.ok((await r.json()).error);
    }
    assert.equal((await post({}, { teamSize: 1000 })).status, 400);
    assert.equal((await post({}, { teamSize: 'big' })).status, 400);
    const ok = await post({ maxTurns: 10, parallel: 3, agentMaxSteps: 20, maxFixCycles: 1 }, { teamSize: 2 });
    assert.equal(ok.status, 202);
    const run = await ok.json();
    assert.deepEqual(run.settings, { maxTurns: 10, maxFixCycles: 1, parallel: 3, agentMaxSteps: 20, allowShell: false, verify: true });
    await until(() => t.store.getRun(run.id)!.status === 'draft');
    const patch = await t.req(`/api/runs/${run.id}`, { method: 'PATCH', json: { settings: { maxFixCycles: 'abc' } } });
    assert.equal(patch.status, 400);
    assert.equal(t.store.getRun(run.id)!.settings.maxFixCycles, 1);
    // a valid change is applied and announced, so open windows update
    const good = await t.req(`/api/runs/${run.id}`, { method: 'PATCH', json: { settings: { maxTurns: 30 } } });
    assert.equal(good.status, 200);
    assert.equal(t.store.getRun(run.id)!.settings.maxTurns, 30);
    assert.ok(t.store.eventsAfter(run.id, 0, 999).some((e) => e.type === 'run.updated' && (e.data.settings as { maxTurns: number }).maxTurns === 30));
  } finally {
    await t.done();
  }
});

test('shell access cannot be turned on over the API unless the daemon was started with --allow-shell', async () => {
  const t = make();
  try {
    assert.equal((await (await t.req('/api/health')).json()).allowShell, false);
    const r = await t.req('/api/runs', { method: 'POST', json: { task: 'x', providerId: 'mock', settings: { allowShell: true } } });
    assert.equal(r.status, 403);
    assert.match((await r.json()).error, /--allow-shell/);
    assert.equal(t.store.listRuns().length, 0);
    const run = await (await t.req('/api/runs', { method: 'POST', json: { task: 'x', providerId: 'mock' } })).json();
    await until(() => t.store.getRun(run.id)!.status === 'draft');
    for (const v of [true, 'yes', 1]) {
      const p = await t.req(`/api/runs/${run.id}`, { method: 'PATCH', json: { settings: { allowShell: v } } });
      assert.ok(p.status === 403 || p.status === 400, String(v));
    }
    assert.equal(t.store.getRun(run.id)!.settings.allowShell, false);
  } finally {
    await t.done();
  }
  const s = make({ allowShell: true });
  try {
    assert.equal((await (await s.req('/api/health')).json()).allowShell, true);
    const r = await s.req('/api/runs', { method: 'POST', json: { task: 'x', providerId: 'mock', settings: { allowShell: true } } });
    assert.equal(r.status, 202);
    assert.equal((await r.json()).settings.allowShell, true);
  } finally {
    await s.done();
  }
});

test('a finished run can be deleted with its folder; a running one cannot', async () => {
  const slowMock = new MockProvider({ id: 'slow', latencyMs: 300 });
  const home = mkdtempSync(join(tmpdir(), 'orchez-api-'));
  const store = new Store(join(home, 'state.db'));
  const engine = new Engine({ store, providers: new ProviderRegistry([new MockProvider({ latencyMs: 0 }), slowMock]), home, pollMs: 20, renderer: null });
  const app = createApp(engine);
  const req = (path: string, method = 'GET') => app.request(path, { method, headers: { host: 'localhost:4317', ...(method !== 'GET' ? { 'x-orchez': '1' } : {}) } });
  try {
    const done = await engine.createRun({ task: 'job', providerId: 'mock', teamSize: 2 });
    await engine.start(done.id);
    assert.ok(existsSync(done.workspace));
    const del = await req(`/api/runs/${done.id}`, 'DELETE');
    assert.equal(del.status, 200);
    assert.equal((await req(`/api/runs/${done.id}`)).status, 404);
    assert.ok(!existsSync(done.workspace), 'the run folder is gone');
    assert.equal(store.eventsAfter(done.id).length, 0);

    const live = await engine.createRun({ task: 'job', providerId: 'mock', teamSize: 2 });
    store.updateRun(live.id, { providerId: 'slow' });
    const loop = engine.start(live.id);
    const r = await req(`/api/runs/${live.id}`, 'DELETE');
    assert.equal(r.status, 409);
    assert.match((await r.json()).error, /Stop/);
    assert.ok(existsSync(live.workspace));
    engine.stop(live.id);
    await loop;
    assert.equal((await req(`/api/runs/${live.id}`, 'DELETE')).status, 200);
    assert.equal((await req(`/api/runs/nope`, 'DELETE')).status, 404);
  } finally {
    await engine.shutdown();
    store.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('the result can be listed, previewed and opened from the app, and only the result', async () => {
  const opened: string[] = [];
  const t = make({ opener: async (p: string) => void opened.push(p) });
  try {
    const run = await t.engine.createRun({ task: 'job', providerId: 'mock', teamSize: 2 });
    await t.engine.start(run.id);
    const files = (await (await t.req(`/api/runs/${run.id}/files`)).json()) as { path: string; size: number }[];
    const paths = files.map((f) => f.path);
    assert.ok(paths.includes('work/T1.md'));
    assert.ok(paths.includes('GOAL.md'));
    assert.ok(!paths.some((p) => p.startsWith('.git/') || p === '.git'));
    const file = await (await t.req(`/api/runs/${run.id}/file?path=work/T1.md`)).json();
    assert.match(file.text, /Written by builder/);
    for (const bad of ['../../state.db', '.git/config', '.GIT/HEAD', '/etc/passwd', 'nope.txt', 'work']) {
      const r = await t.req(`/api/runs/${run.id}/file?path=${encodeURIComponent(bad)}`);
      assert.ok(r.status === 400 || r.status === 404, `${bad} -> ${r.status}`);
    }
    const open = await t.req(`/api/runs/${run.id}/open`, { method: 'POST' });
    assert.equal(open.status, 200);
    assert.deepEqual(opened, [join(run.workspace, 'main')]);
  } finally {
    await t.done();
  }
});

test('unknown API routes answer 404 in JSON, and /assets/ is not a server error', async () => {
  const dist = mkdtempSync(join(tmpdir(), 'orchez-dist-'));
  mkdirSync(join(dist, 'assets'));
  writeFileSync(join(dist, 'index.html'), '<!doctype html><title>Orchez</title>');
  writeFileSync(join(dist, 'assets', 'app.js'), 'console.log(1)');
  const t = make({ webDist: dist });
  try {
    const r = await t.req('/api/nope');
    assert.equal(r.status, 404);
    assert.ok((await r.json()).error);
    assert.equal((await t.req('/api/nope', { method: 'POST' })).status, 404);
    assert.equal((await t.req('/assets/')).status, 404);
    assert.equal((await t.req('/assets/app.js')).status, 200);
    assert.match(await (await t.req('/run/abc')).text(), /<title>Orchez/);
  } finally {
    await t.done();
    rmSync(dist, { recursive: true, force: true });
  }
});

test('saving a job card that changed elsewhere since it was opened is refused, not silently overwritten', async () => {
  const t = make();
  try {
    const run = await t.engine.createRun({ task: 'job', providerId: 'mock', teamSize: 2 });
    const a = t.store.getAgent(run.id, 'builder')!;
    const first = await t.req(`/api/runs/${run.id}/agents/builder`, { method: 'PATCH', json: { rev: a.rev, prompt: a.prompt + '\nfrom the CLI\n' } });
    assert.equal(first.status, 200);
    const stale = await t.req(`/api/runs/${run.id}/agents/builder`, { method: 'PATCH', json: { rev: a.rev, prompt: a.prompt + '\nfrom the browser\n' } });
    assert.equal(stale.status, 409);
    assert.match((await stale.json()).error, /changed elsewhere/);
    assert.match(t.store.getAgent(run.id, 'builder')!.prompt, /from the CLI/);
  } finally {
    await t.done();
  }
});

test('Test connection: reports a missing key without failing, 404 for unknown providers, needs the write header', async () => {
  const t = make();
  try {
    const list = await (await t.req('/api/providers')).json();
    const anthropic = list.find((p: { id: string }) => p.id === 'anthropic');
    assert.equal(anthropic.testable, true);
    assert.equal(anthropic.availability.ok, false);
    const res = await t.req('/api/providers/anthropic/test', { method: 'POST' });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, false);
    assert.match(body.detail, /ANTHROPIC_API_KEY/);
    assert.equal((await (await t.req('/api/providers/mock/test', { method: 'POST' })).json()).ok, true);
    assert.equal((await t.req('/api/providers/nope/test', { method: 'POST' })).status, 404);
    assert.equal((await t.req('/api/providers/anthropic/test', { method: 'POST', headers: { 'x-orchez': '' } })).status, 403);
  } finally {
    await t.done();
  }
});

test('a run whose planning failed can be planned again over the API; Start explains why it cannot run', async () => {
  const home = mkdtempSync(join(tmpdir(), 'orchez-api-'));
  const store = new Store(join(home, 'state.db'));
  const engine = new Engine({ store, providers: new ProviderRegistry([new MockProvider({ latencyMs: 0, failOnCalls: [1] })]), home, pollMs: 20, renderer: null });
  const app = createApp(engine);
  const req = (path: string, method = 'GET') => app.request(path, { method, headers: { host: 'localhost:4317', ...(method !== 'GET' ? { 'x-orchez': '1' } : {}) } });
  try {
    const run = await engine.createRun({ task: 'job', providerId: 'mock', teamSize: 2, wait: false });
    await until(() => store.getRun(run.id)!.status === 'failed');
    const start = await req(`/api/runs/${run.id}/start`, 'POST');
    assert.equal(start.status, 409);
    assert.match((await start.json()).error, /Plan it again/);
    const plan = await req(`/api/runs/${run.id}/plan`, 'POST');
    assert.equal(plan.status, 202);
    assert.equal((await plan.json()).status, 'planning');
    await until(() => store.getRun(run.id)!.status === 'draft');
    assert.equal((await req(`/api/runs/${run.id}/plan`, 'POST')).status, 409, 'a run with a team is not planned twice');
  } finally {
    await engine.shutdown();
    store.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('the daemon sweeps job-card folders a killed daemon left in the temp folder when it starts', async () => {
  const { utimesSync } = await import('node:fs');
  const home = mkdtempSync(join(tmpdir(), 'orchez-sweep-home-'));
  const tmp = mkdtempSync(join(tmpdir(), 'orchez-sweep-tmp-'));
  // os.tmpdir() reads TMPDIR on POSIX and TEMP/TMP on Windows
  const saved = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP };
  process.env.TMPDIR = process.env.TEMP = process.env.TMP = tmp;
  const stale = join(tmp, 'orchez-card-left-by-kill9');
  mkdirSync(stale);
  writeFileSync(join(stale, 'system.md'), 'the whole job card');
  const old = (Date.now() - 2 * 60 * 60_000) / 1000;
  utimesSync(stale, old, old);
  const d = await startDaemon({ home, port: 0, quiet: true, providers: new ProviderRegistry([new MockProvider({ latencyMs: 0 })]) });
  try {
    assert.equal(existsSync(stale), false);
  } finally {
    await d.close();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(home, { recursive: true, force: true });
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('an agent can\'t be renamed to nothing, messages must go to someone on the team, and a model name can\'t look like an option', async () => {
  const t = make();
  try {
    const run = await (await t.req('/api/runs', { method: 'POST', json: { task: 'make a game', providerId: 'mock', teamSize: 2 } })).json();
    await until(() => t.store.getRun(run.id)!.status === 'draft');
    const patch = (json: unknown) => t.req(`/api/runs/${run.id}/agents/builder`, { method: 'PATCH', json });
    const err = async (res: Response, status: number, re: RegExp) => {
      assert.equal(res.status, status);
      assert.match((await res.json()).error, re);
    };

    await err(await patch({ name: '' }), 400, /Give the agent a name/);
    await err(await patch({ name: '   ' }), 400, /Give the agent a name/);
    assert.equal(t.store.getAgent(run.id, 'builder')!.name, 'Builder');
    assert.equal((await (await patch({ name: '  Maker  ' })).json()).name, 'Maker', 'names are trimmed');

    const msg = (to: string) => t.req(`/api/runs/${run.id}/messages`, { method: 'POST', json: { to, body: 'hello' } });
    await err(await msg('ghost'), 400, /There is no agent "ghost" on this team/);
    assert.equal((await msg('builder')).status, 201);
    assert.equal((await msg('all')).status, 201);
    assert.equal((await t.req(`/api/runs/${run.id}/agents/tester`, { method: 'DELETE' })).status, 200);
    await err(await msg('tester'), 400, /no agent "tester" on this team/);
    assert.ok(t.store.getMessages(run.id).every((m) => m.to === 'builder' || m.to === 'all'), 'nothing was stored for nobody');

    await err(await patch({ model: '--dangerously-skip-permissions' }), 400, /is not a model name/);
    await err(await patch({ model: 'x'.repeat(201) }), 400, /too long/);
    await err(await patch({ model: 'sonnet --yolo' }), 400, /is not a model name/);
    assert.equal(t.store.getAgent(run.id, 'builder')!.model, null);
    assert.equal((await (await patch({ model: 'qwen2.5:7b' })).json()).model, 'qwen2.5:7b');
    await err(await t.req('/api/runs', { method: 'POST', json: { task: 'x', providerId: 'mock', model: '-m' } }), 400, /is not a model name/);
  } finally {
    await t.done();
  }
});

test('start with more turns: a whole number from 1 to 1000 in a JSON object, never while running, and never past 1000', async () => {
  const t = make();
  try {
    const run = await t.engine.createRun({ task: 'x', providerId: 'mock', teamSize: 2, settings: { maxTurns: 1 } });
    const start = (init: RequestInit & { json?: unknown } = {}) => t.req(`/api/runs/${run.id}/start`, { method: 'POST', ...init });
    for (const bad of [{ addTurns: '5' }, { addTurns: 0 }, { addTurns: 1.5 }, { addTurns: 1001 }, null, [1], 5]) {
      const r = await start({ json: bad });
      assert.equal(r.status, 400, JSON.stringify(bad));
      assert.match((await r.json()).error, /whole number from 1 to 1000|JSON object/, JSON.stringify(bad));
    }
    assert.equal((await start({ body: '{oops', headers: { 'content-type': 'application/json' } })).status, 400);
    assert.equal(t.store.getRun(run.id)!.status, 'draft', 'nothing started on a bad request');
    // an empty body just starts, whatever the content type says
    assert.equal((await start({ body: '', headers: { 'content-type': 'application/json' } })).status, 200);
    await t.engine.waitForLoop(run.id);
    assert.equal(t.store.getRun(run.id)!.status, 'stopped');
    // used up: add exactly what was asked for
    const ok = await start({ json: { addTurns: 3 } });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).settings.maxTurns, 4);
    await t.engine.waitForLoop(run.id);
    // while running, more turns are refused rather than ignored
    t.store.updateRun(run.id, { status: 'running' });
    const busy = await start({ json: { addTurns: 2 } });
    assert.equal(busy.status, 409);
    assert.match((await busy.json()).error, /already running/);
    // the budget never goes above 1000
    t.store.updateRun(run.id, { status: 'stopped', turnsUsed: 1000, settings: { ...t.store.getRun(run.id)!.settings, maxTurns: 1000 } });
    const full = await start({ json: { addTurns: 5 } });
    assert.equal(full.status, 409);
    assert.match((await full.json()).error, /largest budget there is \(1000 turns\)/);
    assert.equal(t.store.getRun(run.id)!.settings.maxTurns, 1000);
  } finally {
    await t.done();
  }
});

test('a bundled host passes its own web folder and version: /api/health reports it and the folder is served', async () => {
  const home = mkdtempSync(join(tmpdir(), 'orchez-opts-'));
  const web = join(home, 'web');
  mkdirSync(join(web, 'assets'), { recursive: true });
  writeFileSync(join(web, 'index.html'), '<!doctype html><title>bundled</title>');
  writeFileSync(join(web, 'assets', 'a.js'), 'console.log(1)');
  try {
    const d = await startDaemon({ home, port: 0, providers: new ProviderRegistry([new MockProvider({ latencyMs: 0 })]), quiet: true, webDist: web, version: '9.8.7' });
    try {
      const h = await (await fetch(`http://127.0.0.1:${d.port}/api/health`)).json();
      assert.equal(h.version, '9.8.7');
      assert.equal(d.hasWeb, true);
      assert.match(await (await fetch(`http://127.0.0.1:${d.port}/`)).text(), /bundled/);
      assert.equal((await fetch(`http://127.0.0.1:${d.port}/assets/a.js`)).status, 200);
    } finally {
      await d.close();
    }
    // null: the API only, and no web app is claimed.
    const api = await startDaemon({ home, port: 0, providers: new ProviderRegistry([new MockProvider({ latencyMs: 0 })]), quiet: true, webDist: null });
    try {
      assert.equal(api.hasWeb, false);
      assert.match(await (await fetch(`http://127.0.0.1:${api.port}/`)).text(), /web UI is not built/);
    } finally {
      await api.close();
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('a daemon that cannot take its port closes the database it opened', async () => {
  const home = mkdtempSync(join(tmpdir(), 'orchez-port-'));
  const providers = new ProviderRegistry([new MockProvider({ latencyMs: 0 })]);
  const first = await startDaemon({ home, port: 0, providers, quiet: true, webDist: null });
  const realClose = Store.prototype.close;
  let closed = 0;
  Store.prototype.close = function (this: Store) {
    closed++;
    return realClose.call(this);
  };
  try {
    // The desktop host tries one port after another; each miss must not leave a database open.
    await assert.rejects(startDaemon({ home, port: first.port, providers, quiet: true, webDist: null }), /EADDRINUSE/);
    assert.equal(closed, 1);
  } finally {
    Store.prototype.close = realClose;
    await first.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('closing the daemon does not wait for an open event stream (a run page left open)', async () => {
  const home = mkdtempSync(join(tmpdir(), 'orchez-sse-'));
  const d = await startDaemon({ home, port: 0, providers: new ProviderRegistry([new MockProvider({ latencyMs: 0 })]), quiet: true, webDist: null });
  let closed = false;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const run = await d.engine.createRun({ task: 'job', providerId: 'mock', teamSize: 2 });
    const res = await fetch(`http://127.0.0.1:${d.port}/api/runs/${run.id}/events?after=0`);
    assert.equal(res.headers.get('content-type')?.split(';')[0], 'text/event-stream');
    reader = res.body!.getReader();
    await reader.read(); // the stream is open and has said something
    const t = Date.now();
    const timeout = new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), 3000).unref());
    const outcome = await Promise.race([d.close().then(() => 'closed' as const), timeout]);
    assert.equal(outcome, 'closed', 'close() finished with the stream still open');
    closed = true;
    assert.ok(Date.now() - t < 3000);
    // The client sees the stream end instead of hanging on a dead daemon.
    const r = reader;
    await r.read().then(
      async function drain(x): Promise<void> {
        if (!x.done) return r.read().then(drain);
      },
      () => undefined,
    );
  } finally {
    if (!closed) {
      await reader?.cancel().catch(() => undefined);
      await d.close();
    }
    rmSync(home, { recursive: true, force: true });
  }
});

test('many open run pages add no listener per stream to one shared signal (no MaxListenersExceededWarning)', async () => {
  const home = mkdtempSync(join(tmpdir(), 'orchez-sse-many-'));
  const d = await startDaemon({ home, port: 0, providers: new ProviderRegistry([new MockProvider({ latencyMs: 0 })]), quiet: true, webDist: null });
  const warnings: string[] = [];
  const onWarning = (w: Error) => warnings.push(`${w.name}: ${w.message}`);
  process.on('warning', onWarning);
  const readers: ReadableStreamDefaultReader<Uint8Array>[] = [];
  let closed = false;
  try {
    const run = await d.engine.createRun({ task: 'job', providerId: 'mock', teamSize: 2 });
    for (let i = 0; i < 15; i++) {
      const res = await fetch(`http://127.0.0.1:${d.port}/api/runs/${run.id}/events?after=0`);
      const reader = res.body!.getReader();
      readers.push(reader);
      await reader.read(); // this stream's loop is running
    }
    await new Promise((r) => setTimeout(r, 50)); // warnings are emitted on a later tick
    assert.deepEqual(warnings.filter((w) => w.startsWith('MaxListenersExceededWarning')), []);
    await d.close();
    closed = true;
    // Shutting down still ends every one of them.
    for (const r of readers) {
      while (!(await r.read().catch(() => ({ done: true }))).done);
    }
  } finally {
    process.off('warning', onWarning);
    if (!closed) {
      await Promise.all(readers.map((r) => r.cancel().catch(() => undefined)));
      await d.close();
    }
    rmSync(home, { recursive: true, force: true });
  }
});

test('a run in the person’s project over the API: inspect, create, changes, a diff, the branch and the cost', async () => {
  const t = make();
  const proj = mkdtempSync(join(tmpdir(), 'orchez-api-proj-'));
  try {
    // Not a repository yet: the app shows why, and nothing is created.
    let r = await t.req('/api/projects/inspect', { method: 'POST', json: { path: proj } });
    assert.equal(r.status, 400);
    assert.match((await r.json()).error, /isn't a git repository/);
    assert.equal((await t.req('/api/runs', { method: 'POST', json: { task: 'job', providerId: 'mock', project: proj } })).status, 400);
    assert.equal(t.store.listRuns().length, 0);

    writeFileSync(join(proj, 'README.md'), '# P\n');
    await git(proj, ['init', '-q', '-b', 'main']);
    await git(proj, ['add', '-A']);
    await git(proj, ['-c', 'user.name=P', '-c', 'user.email=p@p', 'commit', '-q', '-m', 'first']);
    r = await t.req('/api/projects/inspect', { method: 'POST', json: { path: proj } });
    assert.equal(r.status, 200);
    const info = await r.json();
    assert.equal(info.branch, 'main');
    assert.equal(info.files, 1);

    const created = await (await t.req('/api/runs', { method: 'POST', json: { task: 'job', providerId: 'mock', teamSize: 2, project: proj } })).json();
    assert.equal(created.project.name, info.name);
    await until(() => t.store.getRun(created.id)!.status === 'draft');
    await t.engine.start(created.id);
    const done = t.store.getRun(created.id)!;
    assert.equal(done.status, 'done', done.statusNote ?? '');

    const changes = await (await t.req(`/api/runs/${created.id}/changes`)).json();
    assert.ok(changes.files.some((f: { path: string }) => f.path === 'work/T1.md'));
    assert.ok(!changes.files.some((f: { path: string }) => f.path.startsWith('.team')));
    assert.match(changes.handback.branch, /^orchez\//);
    assert.match(changes.steps.join('\n'), /git (-C .+ )?merge orchez\//);
    const diff = await (await t.req(`/api/runs/${created.id}/diff?path=work/T1.md`)).json();
    assert.match(diff.diff, /^\+.*Written by builder/m);
    assert.equal((await t.req(`/api/runs/${created.id}/diff?path=README.md`)).status, 400);
    assert.equal((await t.req(`/api/runs/${created.id}/handback`, { method: 'POST' })).status, 200);

    const recent = await (await t.req('/api/projects/recent')).json();
    assert.equal(recent[0].name, info.name);
    const usage = await (await t.req(`/api/runs/${created.id}/usage`)).json();
    assert.ok(usage.turns > 0);
    assert.equal(usage.costUsd, 0);

    // A run without a project has no changes view.
    const plain = await t.engine.createRun({ task: 'job', providerId: 'mock', teamSize: 2 });
    assert.equal((await t.req(`/api/runs/${plain.id}/changes`)).status, 404);
  } finally {
    await t.done();
    rmSync(proj, { recursive: true, force: true });
  }
});

test('the screenshots of a page try are served read-only, by strict names only', async () => {
  const t = make();
  try {
    const run = await (await t.req('/api/runs', { method: 'POST', json: { task: 'make a page', providerId: 'mock', teamSize: 2 } })).json();
    await until(() => t.store.getRun(run.id)!.status === 'draft');
    const ws = t.store.getRun(run.id)!.workspace;
    mkdirSync(join(ws, 'checks', 't1-abc123'), { recursive: true });
    writeFileSync(join(ws, 'checks', 't1-abc123', '2.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
    writeFileSync(join(ws, 'checks', 't1-abc123', '100.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
    writeFileSync(join(ws, 'secret.txt'), 'no');
    symlinkSync(join(ws, 'secret.txt'), join(ws, 'checks', 't1-abc123', '3.jpg'));
    const ok = await t.req(`/api/runs/${run.id}/checks/t1-abc123/2.jpg`);
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('content-type'), 'image/jpeg');
    assert.equal(ok.headers.get('x-content-type-options'), 'nosniff');
    assert.deepEqual([...new Uint8Array(await ok.arrayBuffer())], [0xff, 0xd8, 0xff, 0xe0]);
    assert.equal((await t.req(`/api/runs/${run.id}/checks/t1-abc123/100.jpg`)).status, 200, 'the 100th step');
    for (const bad of ['t1-abc123/1000.jpg', 't1-abc123/9.jpg', 't1-abc123/3.jpg', 't1-abc123/2.png', 'T1-ABC/2.jpg', '..%2F..%2Fsecret.txt/2.jpg', 't1-abc123/..%2F..%2Fsecret.txt', '.git/2.jpg']) {
      const res = await t.req(`/api/runs/${run.id}/checks/${bad}`);
      assert.equal(res.status, 404, bad);
    }
    assert.equal((await t.req(`/api/runs/nope/checks/t1-abc123/2.jpg`)).status, 404);
  } finally {
    await t.done();
  }
});
