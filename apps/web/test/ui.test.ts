/**
 * Browser tests for the app: a real daemon, a real build of the web app and headless Chrome,
 * driven over the DevTools protocol. They check what the person sees: layout and controls.
 *
 * Skipped (with a message) when Chrome is not installed; set ORCHEZ_CHROME to its path.
 */
import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { AnthropicProvider, MockProvider, OPENAI_PRESETS, OpenAIChatProvider, ProviderRegistry, findChrome, killTree, moreTurns, type Provider, type ProviderAvailability } from '@orchez/core';
import { startDaemon, type DaemonHandle } from '../../daemon/src/server.ts';

// The same lookup the page check uses, so Windows (Chrome or Edge) runs these too.
const CHROME = process.env.ORCHEZ_CHROME ?? findChrome() ?? undefined;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class Page {
  private id = 0;
  private waiting = new Map<number, { res: (v: any) => void; rej: (e: Error) => void }>();
  private constructor(private ws: WebSocket) {
    ws.addEventListener('message', (m) => {
      const msg = JSON.parse(String(m.data));
      const w = msg.id && this.waiting.get(msg.id);
      if (!w) return;
      this.waiting.delete(msg.id);
      if (msg.error) w.rej(new Error(msg.error.message));
      else w.res(msg.result);
    });
  }
  static async open(url: string) {
    const ws = new WebSocket(url);
    await new Promise((res, rej) => {
      ws.addEventListener('open', res, { once: true });
      ws.addEventListener('error', () => rej(new Error('could not connect to Chrome')), { once: true });
    });
    return new Page(ws);
  }
  send(method: string, params: Record<string, unknown> = {}): Promise<any> {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((res, rej) => this.waiting.set(id, { res, rej }));
  }
  async eval<T = unknown>(expression: string): Promise<T> {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(`in page: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
    return r.result.value as T;
  }
  async until<T>(expression: string, what: string, ms = 8000): Promise<T> {
    const end = Date.now() + ms;
    for (;;) {
      const v = await this.eval<T>(expression).catch(() => null);
      if (v) return v;
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
      await sleep(50);
    }
  }
  /** Click the visible button whose text is exactly `text`, the way a person would (real mouse events). */
  async click(text: string, scope = 'document') {
    const box = await this.until<{ x: number; y: number }>(
      `(() => { const b = [...${scope}.querySelectorAll('button')].find((b) => b.textContent.trim() === ${JSON.stringify(text)} && b.offsetParent && !b.disabled);
        if (!b) return null; b.scrollIntoView({ block: 'nearest' }); const r = b.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`,
      `a "${text}" button`,
    );
    await this.clickAt(box.x, box.y);
  }
  /** Press a key the way a keyboard would. `mods`: 1 Alt, 2 Ctrl, 4 Meta, 8 Shift. */
  async press(key: string, mods = 0) {
    const code = key.length === 1 ? (/[a-z]/i.test(key) ? `Key${key.toUpperCase()}` : key === '?' ? 'Slash' : /\d/.test(key) ? `Digit${key}` : '') : key;
    const vk = key === 'Escape' ? 27 : key === 'Enter' ? 13 : key === 'Tab' ? 9 : key === 'ArrowDown' ? 40 : key === 'ArrowUp' ? 38 : key === 'ArrowRight' ? 39 : key === 'ArrowLeft' ? 37 : key === '?' ? 191 : key.toUpperCase().charCodeAt(0);
    const text = key.length === 1 && !(mods & 6) ? key : undefined;
    await this.send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', key, code, windowsVirtualKeyCode: vk, modifiers: mods, text });
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk, modifiers: mods });
  }
  async clickAt(x: number, y: number) {
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
      await this.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
    }
  }
  async goto(url: string) {
    await this.send('Page.navigate', { url });
    await this.until('document.readyState === "complete" && !!document.querySelector(".app")', 'the app to load');
  }
  /** With ORCHEZ_UI_SHOTS=<folder>, save what the page looks like (for checking by eye). */
  async shot(name: string) {
    const dir = process.env.ORCHEZ_UI_SHOTS;
    if (!dir) return;
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(join(dir, `${name}.png`), Buffer.from(data, 'base64'));
  }
  close() {
    this.ws.close();
  }
}

/** Stands in for an installed subscription CLI in a given sign-in state; it never runs. */
function fakeCli(id: string, label: string, availability: ProviderAvailability): Provider {
  return {
    id,
    label,
    kind: 'agentic',
    billing: 'subscription-cli',
    defaultModel: null,
    available: async () => availability,
    run: async () => {
      throw new Error('not used');
    },
  };
}

let daemon: DaemonHandle;
let models: Server;
let chrome: ChildProcess;
let page: Page;
/** Fails its first call: a run planned with it fails. Set `broken.calls = 0` to fail the next one. */
const broken = new MockProvider({ id: 'broken', latencyMs: 0, failOnCalls: [1] });
let home: string;
let profile: string;
const opened: string[] = [];

before(async () => {
  if (!CHROME) return;
  home = mkdtempSync(join(tmpdir(), 'orchez-ui-'));
  profile = mkdtempSync(join(tmpdir(), 'orchez-chrome-'));
  // An OpenAI-compatible server that only lists models, for "Test connection".
  models = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url?.endsWith('/models')) return res.end(JSON.stringify({ object: 'list', data: [{ id: 'local-model', object: 'model' }] }));
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise<void>((r) => models.listen(0, '127.0.0.1', r));
  const modelsUrl = `http://127.0.0.1:${(models.address() as AddressInfo).port}/v1`;
  const setup = { steps: ['Run `fake login` in a terminal'], docsUrl: 'https://example.com/setup' };
  daemon = await startDaemon({
    home,
    port: 0,
    quiet: true,
    providers: new ProviderRegistry([
      new MockProvider({ latencyMs: 0 }),
      new MockProvider({ id: 'slow', latencyMs: 4000 }),
      broken,
      fakeCli('fake-ready', 'Claude Code (your subscription)', { ok: true, state: 'ready', detail: 'Signed in with subscription (max)' }),
      fakeCli('fake-signed-out', 'Codex (your ChatGPT plan)', { ok: false, state: 'signed-out', detail: 'Codex CLI is installed but not signed in.', setup }),
      fakeCli('fake-missing', 'Antigravity (your Google AI plan)', { ok: false, state: 'not-installed', detail: 'Antigravity CLI is not installed.', setup }),
      new AnthropicProvider({ env: {} }),
      new OpenAIChatProvider(OPENAI_PRESETS.compatible, { env: { ORCHEZ_OPENAI_COMPAT_BASE_URL: modelsUrl } }),
    ]),
    opener: async (p) => {
      opened.push(p);
    },
    // Test projects live in the temp folder.
    projectRoots: [tmpdir()],
  });
  const launched = Date.now();
  chrome = spawn(
    CHROME,
    ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--window-size=1440,900', '--no-first-run', '--no-default-browser-check', '--disable-gpu', 'about:blank'],
    { stdio: ['ignore', 'ignore', 'pipe'], detached: true },
  );
  // Keep the end of Chrome's own output, so a failed start says why.
  let chromeLog = '';
  let chromeExit: string | null = null;
  chrome.stderr!.on('data', (d: Buffer) => (chromeLog = (chromeLog + d.toString()).slice(-4000)));
  chrome.once('exit', (code, signal) => (chromeExit = `exited (${signal ?? code})`));
  chrome.once('error', (e) => (chromeExit = `could not be started (${e.message})`));
  const portFile = join(profile, 'DevToolsActivePort');
  // A cold Chrome on a busy CI runner (the daemon and CLI suites run at the same time) has taken
  // more than 15 seconds to open its DevTools port, so allow a minute.
  const end = launched + 60_000;
  while (!existsSync(portFile) || !readFileSync(portFile, 'utf8').includes('\n')) {
    if (chromeExit || Date.now() > end) throw new Error(`Chrome did not start: ${chromeExit ?? 'no DevTools port after 60s'}\n${chromeLog.trim()}`);
    await sleep(50);
  }
  const took = Date.now() - launched;
  if (process.env.CI || took > 5000) console.log(`Chrome started in ${took} ms${took > 5000 ? `\n${chromeLog.trim()}` : ''}`);
  const port = readFileSync(portFile, 'utf8').split('\n')[0];
  const targets = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as { type: string; webSocketDebuggerUrl: string }[];
  page = await Page.open(targets.find((t) => t.type === 'page')!.webSocketDebuggerUrl);
  await page.send('Page.enable');
  await page.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  // clipboard writes need a focused, permitted page; not needed for these checks
});

after(async () => {
  page?.close();
  // Only the Chrome we started, and its helpers. On Windows that's taskkill /T: process.kill(-pid)
  // isn't there, and a browser left running kept this test process alive until CI's timeout.
  if (chrome?.pid) killTree(chrome.pid, 'SIGKILL');
  chrome?.stderr?.destroy();
  await daemon?.close();
  models?.close();
  if (home) rmSync(home, { recursive: true, force: true });
  // A renderer can hold profile files for a moment after Windows ends the tree.
  if (profile) rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const skip = CHROME ? false : 'Chrome not found (set ORCHEZ_CHROME)';
const base = () => `http://127.0.0.1:${daemon.port}`;
const api = async (path: string, init: RequestInit = {}) => {
  const res = await fetch(base() + path, { ...init, headers: { 'content-type': 'application/json', 'x-orchez': '1' } });
  return { status: res.status, body: await res.json().catch(() => null) };
};
async function draftRun(providerId = 'mock', teamSize = 4) {
  const run = await daemon.engine.createRun({ task: 'Write a one-page study guide on photosynthesis for a ninth-grade class.', providerId: 'mock', teamSize });
  if (providerId !== 'mock') daemon.engine.store.updateRun(run.id, { providerId });
  return run;
}

test('the board columns never overlap, even with a long blocked task', { skip }, async () => {
  const run = await draftRun();
  const store = daemon.engine.store;
  store.updateTask(run.id, 'T1', {
    status: 'blocked',
    attempts: 2,
    note: 'Still not approved after 2 fix rounds. Last notes: add a short summary line at the end, and a much longer explanation_without_any_spaces_that_could_wrap_nicely_in_a_narrow_column.',
  });
  store.updateRun(run.id, { status: 'paused', statusNote: 'Waiting for you: T1 is blocked.' });
  await page.goto(`${base()}/#/run/${run.id}`);
  await page.click('Board0/4');
  await page.until('document.querySelectorAll(".card.task").length === 4', 'four task cards');
  const r = await page.eval<{ overlaps: string[]; clipped: string[] }>(`(() => {
    const pane = document.querySelector('.pane').getBoundingClientRect();
    const cards = [...document.querySelectorAll('.card.task')].map((c) => ({ id: c.querySelector('.task-top span').textContent, r: c.getBoundingClientRect(), c }));
    const overlaps = [];
    for (let i = 0; i < cards.length; i++) for (let j = i + 1; j < cards.length; j++) {
      const a = cards[i].r, b = cards[j].r;
      if (a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1) overlaps.push(cards[i].id + ' over ' + cards[j].id);
    }
    // nothing inside a card may stick out of it, and every card is visible in the pane
    const clipped = [];
    for (const { id, r, c } of cards) {
      if (r.left < pane.left - 1 || r.right > pane.right + 1) clipped.push(id + ' outside the pane');
      for (const el of c.querySelectorAll('*')) {
        const e = el.getBoundingClientRect();
        if (e.width && (e.right > r.right + 1 || e.left < r.left - 1)) { clipped.push(id + ' content sticks out'); break; }
      }
    }
    return { overlaps, clipped };
  })()`);
  await page.shot('board-blocked');
  assert.deepEqual(r.overlaps, [], 'task cards overlap');
  assert.deepEqual(r.clipped, [], 'task cards are cut off or spill over');
  // the blocked task offers its way out
  assert.ok(await page.eval('[...document.querySelectorAll("button")].some((b) => b.textContent === "Try again")'));
});

test('Stop does not land where Start was, and needs a second click', { skip }, async () => {
  const run = await draftRun('slow', 2);
  await page.goto(`${base()}/#/run/${run.id}`);
  const start = await page.until<{ x: number; y: number; w: number }>(
    `(() => { const b = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Start the team');
      if (!b) return null; const r = b.getBoundingClientRect(); return { x: r.x, y: r.y + r.height / 2, w: r.width }; })()`,
    'the Start button',
  );
  await page.clickAt(start.x + start.w / 2, start.y);
  await page.until(`!![...document.querySelectorAll('button')].find((b) => b.textContent === 'Pause')`, 'the run to start');
  // A double-click anywhere on Start must not hit Stop with its second click.
  const under = await page.eval<string[]>(
    `[0.05, 0.25, 0.5, 0.75, 0.95].map((f) => document.elementFromPoint(${start.x} + f * ${start.w}, ${start.y})?.closest('button')?.textContent ?? '')`,
  );
  assert.ok(!under.includes('Stop'), `Stop sits where Start was (${under.join(', ')})`);
  await sleep(800); // let the action cooldown pass, as a person would
  await page.click('Stop');
  await sleep(300);
  assert.equal((await api(`/api/runs/${run.id}`)).body.run.status, 'running', 'one click on Stop does not stop the run');
  await page.shot('stop-armed');
  await page.click('Click again to stop');
  const end = Date.now() + 8000;
  while ((await api(`/api/runs/${run.id}`)).body.run.status === 'running') {
    if (Date.now() > end) assert.fail('the run did not stop');
    await sleep(50);
  }
  assert.equal((await api(`/api/runs/${run.id}`)).body.run.status, 'stopped');
});

test('the turn budget: the meter changes it, and Continue asks how many more turns instead of adding a whole budget', { skip }, async () => {
  const run = await draftRun('mock', 2);
  const store = daemon.engine.store;
  await page.goto(`${base()}/#/run/${run.id}`);
  // The meter on a draft: it shows the estimate, and setting a number changes the budget.
  await page.until(`!!document.querySelector('.meter-btn')`, 'the turn meter');
  await page.eval(`document.querySelector('.meter-btn').click()`);
  const note = await page.until<string>(`document.querySelector('.budget-pop .budget-note')?.textContent`, 'the budget popover');
  assert.match(note, /The open tasks need at least \d+ more turns, about \d+ if reviews ask for fixes\./);
  assert.equal(await page.eval(`document.querySelector('.budget-pop').getAttribute('role')`), 'dialog');
  // Escape closes it and gives focus back to the meter
  await page.eval(`document.querySelector('.budget-pop input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  await page.until(`!document.querySelector('.budget-pop') && document.activeElement === document.querySelector('.meter-btn')`, 'Escape to close the popover and refocus the meter');
  await page.eval(`document.querySelector('.meter-btn').click()`);
  await page.until(`!!document.querySelector('.budget-pop input')`, 'the budget popover again');
  await page.eval(setField('.budget-pop input', '2'));
  await page.click('Set the budget to 2');
  await page.until(`!document.querySelector('.budget-pop')`, 'the popover to close');
  assert.equal(store.getRun(run.id)!.settings.maxTurns, 2);
  // Run out of turns, then continue: the suggestion is what the open tasks need, and that is what is added.
  await daemon.engine.start(run.id);
  await daemon.engine.waitForLoop(run.id);
  assert.equal(store.getRun(run.id)!.status, 'stopped');
  const suggested = moreTurns(store.getTasks(run.id));
  await page.click('Continue…');
  const value = await page.until<string>(`document.querySelector('.budget-pop input')?.value`, 'the Continue popover');
  assert.equal(value, String(suggested));
  await page.eval(setField('.budget-pop input', '0'));
  await page.until(`!![...document.querySelectorAll('.budget-note.bad')].find((n) => n.textContent.includes('A whole number from 1 to 998'))`, 'a bad number to be refused');
  await page.eval(setField('.budget-pop input', '3'));
  await page.click('Continue with 3 more turns');
  await page.until(`!document.querySelector('.budget-pop')`, 'the popover to close');
  assert.equal(store.getRun(run.id)!.settings.maxTurns, 5, '2 used + 3 more, not 2 + 24');
  await daemon.engine.waitForLoop(run.id);
});

test('a run can be deleted from the app, after a confirmation', { skip }, async () => {
  const run = await draftRun();
  await page.goto(`${base()}/#/run/${run.id}`);
  await page.until(`!!document.querySelector('[aria-label="More actions"]')`, 'the actions menu');
  // goto only changes the hash, so the sidebar may still show the list from before this run was made.
  // Count only once the new run is in it (it is the active item).
  const listed = await page.until<number>(`!!document.querySelector('.run-item.active') && document.querySelectorAll('.run-item').length`, 'the new run in the sidebar');
  await page.eval(`document.querySelector('[aria-label="More actions"]').click()`);
  await page.click('Delete run');
  await sleep(200);
  await page.shot('delete-armed');
  assert.equal((await api(`/api/runs/${run.id}`)).status, 200, 'one click does not delete');
  assert.ok(existsSync(run.workspace));
  await page.click('Click again to delete');
  await page.until(`location.hash === '#/new'`, 'the app to leave the deleted run');
  assert.equal((await api(`/api/runs/${run.id}`)).status, 404);
  assert.ok(!existsSync(run.workspace), 'the run folder is gone');
  await page.until(`document.querySelectorAll('.run-item').length === ${listed - 1}`, 'the run to leave the sidebar');
});

test('the result can be seen from the app: its files, a preview, and a button that opens the folder', { skip }, async () => {
  const run = await draftRun('mock', 2);
  await daemon.engine.start(run.id);
  assert.equal(daemon.engine.store.getRun(run.id)!.status, 'done');
  await page.goto(`${base()}/#/run/${run.id}`);
  await page.click('Result');
  await page.until(`[...document.querySelectorAll('.file-list button')].some((b) => b.textContent.includes('work/T1.md'))`, 'the file list');
  await page.click(
    (await page.eval<string>(`[...document.querySelectorAll('.file-list button')].find((b) => b.textContent.includes('work/T1.md')).textContent.trim()`)),
  );
  await page.until(`document.querySelector('.file-preview pre')?.textContent.includes('Written by builder')`, 'the file preview');
  await page.shot('result');
  opened.length = 0;
  await page.click('Open result folder');
  const end = Date.now() + 3000;
  while (!opened.length && Date.now() < end) await sleep(50);
  assert.deepEqual(opened, [join(run.workspace, 'main')]);
});

test('the app uses the Orchez mark (three arcs around a dot) in the sidebar and as the favicon', { skip }, async () => {
  await page.goto(`${base()}/#/new`);
  const mark = await page.eval<{ arcs: number; dots: number }>(`(() => {
    const svg = document.querySelector('.brand svg');
    return { arcs: (svg?.querySelector('path')?.getAttribute('d') ?? '').split('M').length - 1, dots: svg?.querySelectorAll('circle').length ?? 0 };
  })()`);
  assert.deepEqual(mark, { arcs: 3, dots: 1 });
  const href = await page.eval<string>(`document.querySelector('link[rel="icon"]').href`);
  const res = await fetch(href);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /svg/);
  const icon = await res.text();
  assert.equal((/ d="([^"]+)"/.exec(icon)?.[1] ?? '').split('M').length - 1, 3);
  assert.match(icon, /<circle/);
});

/** Pairs of the given elements whose boxes overlap, and any that stick out of `within`. */
const layoutCheck = (selectors: string, within: string) => `(() => {
  const outer = document.querySelector(${JSON.stringify(within)}).getBoundingClientRect();
  // Only what is on screen: a closed <details> keeps its children's boxes.
  const els = [...document.querySelectorAll(${JSON.stringify(selectors)})].filter((e) => e.checkVisibility ? e.checkVisibility() : e.offsetParent);
  const name = (e) => e.getAttribute('aria-label') || e.className || e.tagName;
  const overlaps = [], outside = [];
  for (let i = 0; i < els.length; i++) {
    const a = els[i].getBoundingClientRect();
    if (a.left < outer.left - 1 || a.right > outer.right + 1 || a.top < outer.top - 1 || a.bottom > outer.bottom + 1) outside.push(name(els[i]));
    for (let j = i + 1; j < els.length; j++) {
      const b = els[j].getBoundingClientRect();
      if (a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1) overlaps.push(name(els[i]) + ' / ' + name(els[j]));
    }
  }
  return { count: els.length, overlaps, outside };
})()`;

/** Set a React-controlled field the way typing or picking would. */
const setField = (selector: string, value: string) => `(() => {
  const el = document.querySelector(${JSON.stringify(selector)});
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(value)});
  el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
  return true;
})()`;

for (const width of [1280, 1440]) {
  test(`at ${width}px the composer and the provider panels fit together: picker, model field, status, Test connection`, { skip }, async () => {
    await page.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false });
    try {
      await page.goto(`${base()}/#/new`);
      await page.until('document.querySelectorAll(".provider-row").length === 8', 'every provider in the list');

      // The real subscription CLI is picked over the mock, and its model box says it uses the CLI's default.
      assert.equal(await page.eval('document.querySelector("[aria-label=\\"AI to use\\"]").value'), 'fake-ready');
      assert.equal(await page.eval('document.querySelector("[aria-label=\\"Model\\"]").placeholder'), 'Model: default');
      await page.eval(setField('[aria-label="Job description"]', 'Write a short README for a tiny CLI tool.'));
      const foot = await page.eval<{ count: number; overlaps: string[]; outside: string[] }>(layoutCheck('.job-box-foot select, .job-box-foot input, .job-box-foot button', '.job-box'));
      assert.equal(foot.count, 4, 'AI picker, model, team size and Propose');
      assert.deepEqual(foot.overlaps, [], 'composer controls overlap');
      assert.deepEqual(foot.outside, [], 'composer controls stick out of the box');

      // An API endpoint without a default model needs one typed in before it can propose a team.
      await page.eval(setField('[aria-label="AI to use"]', 'openai-compatible'));
      await page.until('document.querySelector("[aria-label=\\"Model\\"]").placeholder === "Model id (required)"', 'the model field to ask for a model');
      const propose = 'document.querySelector(".job-box-foot .btn.primary")';
      assert.equal(await page.eval(`${propose}.disabled`), true);
      await page.eval(setField('[aria-label="Model"]', 'local-model'));
      await page.until(`!${propose}.disabled`, 'Propose to be enabled once a model is typed');
      const foot2 = await page.eval<{ overlaps: string[]; outside: string[] }>(layoutCheck('.job-box-foot select, .job-box-foot input, .job-box-foot button', '.job-box'));
      assert.deepEqual([...foot2.overlaps, ...foot2.outside], [], 'composer controls with a long provider name');

      // The providers that aren't ready wait under "More AI options"; open it to see them all.
      assert.match(await page.eval<string>('document.querySelector(".more-ai summary").textContent'), /More AI options \(\d+\)/);
      await page.eval('document.querySelector(".more-ai").open = true');
      // Status panels for the subscription CLIs, with setup steps where something is missing.
      const pills = await page.eval<string[]>('[...document.querySelectorAll(".provider-row .pill")].map((p) => p.textContent.trim())');
      for (const want of ['Signed in', 'Not signed in', 'Not installed', 'Experimental']) assert.ok(pills.includes(want), `a "${want}" pill`);
      assert.equal(await page.eval('[...document.querySelectorAll(".provider-row details.setup")].length'), 2, 'setup steps for the two CLIs that are not ready');
      const rows = await page.eval<{ overlaps: string[]; outside: string[] }>(layoutCheck('.provider-row', '.provider-list'));
      assert.deepEqual([...rows.overlaps, ...rows.outside], [], 'provider rows overlap');
      const inner = await page.eval<string[]>(`[...document.querySelectorAll('.provider-row')].flatMap((row) => {
        const r = row.getBoundingClientRect();
        const parts = [...row.children].filter((c) => c.offsetParent && c.getBoundingClientRect().width);
        const bad = parts.filter((c) => { const b = c.getBoundingClientRect(); return b.left < r.left - 1 || b.right > r.right + 1; }).map((c) => row.querySelector('.label').textContent + ': ' + c.className + ' sticks out');
        for (let i = 0; i < parts.length; i++) for (let j = i + 1; j < parts.length; j++) {
          const a = parts[i].getBoundingClientRect(), b = parts[j].getBoundingClientRect();
          if (a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1) bad.push(row.querySelector('.label').textContent + ': ' + parts[i].className + ' / ' + parts[j].className);
        }
        return bad;
      })`);
      assert.deepEqual(inner, [], 'parts of a provider row overlap');

      // Test connection: a missing key is explained; a working endpoint says so.
      const row = (label: string) => `[...document.querySelectorAll('.provider-row')].find((r) => r.querySelector('.label').textContent.startsWith(${JSON.stringify(label)}))`;
      await page.click('Test connection', row('Anthropic'));
      await page.until(`${row('Anthropic')}.querySelector('.detail').textContent.includes('ANTHROPIC_API_KEY')`, 'the missing-key explanation');
      await page.click('Test connection', row('OpenAI-compatible'));
      await page
        .until(`${row('OpenAI-compatible')}.querySelector('.detail').textContent.includes('Connected to 127.0.0.1')`, 'a passing connection test')
        .catch(async (e) => assert.fail(`${e.message}: ${await page.eval(`${row('OpenAI-compatible')}.textContent`)}`));
      assert.equal(await page.eval(`${row('OpenAI-compatible')}.querySelector('.detail.bad')`), null);
      await page.shot(`new-job-${width}`);
    } finally {
      await page.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    }
  });

  test(`at ${width}px the run header, tabs, board, Result tab and run menu don't overlap`, { skip }, async () => {
    await page.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false });
    try {
      const run = await draftRun('mock', 4);
      daemon.engine.store.updateRun(run.id, { title: 'A deliberately long run title that has to give way to the controls next to it' });
      await page.goto(`${base()}/#/run/${run.id}`);
      await page.until(`!![...document.querySelectorAll('button')].find((b) => b.textContent === 'Start the team')`, 'the Start button');
      const head = await page.eval<{ overlaps: string[]; outside: string[] }>(layoutCheck('.topbar > *', '.topbar'));
      assert.deepEqual([...head.overlaps, ...head.outside], [], 'header items overlap');
      await page.click('Board0/4');
      await page.until('document.querySelectorAll(".card.task").length === 4', 'four task cards');
      const cards = await page.eval<{ overlaps: string[]; outside: string[] }>(layoutCheck('.card.task', '.pane'));
      assert.deepEqual([...cards.overlaps, ...cards.outside], [], 'task cards overlap');
      const panes = await page.eval<{ overlaps: string[]; outside: string[] }>(layoutCheck('.workspace > *', '.workspace'));
      assert.deepEqual([...panes.overlaps, ...panes.outside], [], 'the board and the feed overlap');
      await page.click('Result');
      await page.until('!!document.querySelector(".file-list") || document.body.textContent.includes("result")', 'the Result tab');
      await page.eval(`document.querySelector('[aria-label="More actions"]').click()`);
      await page.until(`[...document.querySelectorAll('button')].some((b) => b.textContent === 'Delete run' && b.offsetParent)`, 'the run menu');
      const menu = await page.eval<{ inView: boolean; overlaps: string[] }>(`(() => {
        const items = [...document.querySelectorAll('button')].filter((b) => ['Open result folder', 'Copy folder path', 'Delete run'].includes(b.textContent.trim()) && b.offsetParent && b.closest('[role="menu"], .menu'));
        const inView = items.length > 0 && items.every((b) => { const r = b.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight; });
        const overlaps = [];
        for (let i = 0; i < items.length; i++) for (let j = i + 1; j < items.length; j++) {
          const a = items[i].getBoundingClientRect(), b = items[j].getBoundingClientRect();
          if (a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1) overlaps.push(items[i].textContent + ' / ' + items[j].textContent);
        }
        return { inView, overlaps };
      })()`);
      assert.ok(menu.inView, 'the run menu is fully on screen');
      assert.deepEqual(menu.overlaps, []);
      await page.shot(`run-${width}`);
      await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    } finally {
      await page.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    }
  });
}

test('at 390px the sidebar is hidden, opens with the menu button, closes with Escape/outside click/run selection, and page does not scroll sideways', { skip }, async () => {
  await page.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
  try {
    const run = await draftRun('mock', 4);
    await page.goto(`${base()}/#/new`);
    await page.until('!!document.querySelector(".menu-btn")', 'the menu button');

    // Sidebar starts hidden off-screen and page does not scroll horizontally. The
    // previous test left the page at 1440px, so wait out the slide-out transition.
    await page.until('document.querySelector(".sidebar").getBoundingClientRect().right <= 0', 'sidebar to be hidden at 390px');
    assert.ok(await page.eval<boolean>('document.documentElement.scrollWidth <= window.innerWidth'), 'New job page should not scroll sideways at 390px');

    const btnBox = await page.eval<{ x: number; y: number; expanded: string | null; label: string | null }>(
      `(() => { const b = document.querySelector('.menu-btn'); const r = b.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2, expanded: b.getAttribute('aria-expanded'), label: b.getAttribute('aria-label') }; })()`,
    );
    assert.equal(btnBox.expanded, 'false');
    assert.ok(btnBox.label && btnBox.label.length > 0, 'menu button should have an accessible name');

    // Open with the menu button, close with Escape.
    await page.clickAt(btnBox.x, btnBox.y);
    await page.until('document.querySelector(".sidebar").getBoundingClientRect().left >= -1 && document.querySelector(".sidebar").getBoundingClientRect().right > 0', 'sidebar to open');
    assert.equal(await page.eval('document.querySelector(".menu-btn").getAttribute("aria-expanded")'), 'true');
    await page.until('document.querySelector(".sidebar").contains(document.activeElement)', 'focus to move into the open sidebar');
    await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await page.until('document.querySelector(".sidebar").getBoundingClientRect().right <= 0', 'sidebar to close on Escape');
    assert.equal(await page.eval('document.querySelector(".menu-btn").getAttribute("aria-expanded")'), 'false');
    assert.ok(await page.eval<boolean>('document.activeElement === document.querySelector(".menu-btn")'), 'Escape should give focus back to the menu button');
    // Off-screen buttons must not stay in the Tab order.
    await page.until('getComputedStyle(document.querySelector(".sidebar")).visibility === "hidden"', 'closed sidebar to leave the tab order');

    // Open again, close by clicking the scrim outside.
    await page.clickAt(btnBox.x, btnBox.y);
    await page.until('!!document.querySelector(".sidebar-scrim") && document.querySelector(".sidebar").getBoundingClientRect().right > 0', 'sidebar and scrim to appear');
    await page.clickAt(350, 400);
    await page.until('document.querySelector(".sidebar").getBoundingClientRect().right <= 0', 'sidebar to close on outside click');

    // Open again, pick a run, and verify it navigates and closes the sidebar.
    await page.clickAt(btnBox.x, btnBox.y);
    await page.until('document.querySelectorAll(".run-item").length > 0 && document.querySelector(".sidebar").getBoundingClientRect().right > 0', 'run items in open sidebar');
    await page.eval(`document.querySelector(".run-item").click()`);
    await page.until(`window.location.hash.startsWith('#/run/') && !!document.querySelector(".topbar:not(.mobile-topbar) .menu-btn")`, 'run view to load');
    await page.until('document.querySelector(".sidebar").getBoundingClientRect().right <= 0', 'sidebar to close after picking a run');
    assert.ok(await page.eval<boolean>('document.documentElement.scrollWidth <= window.innerWidth'), 'Run view should not scroll sideways at 390px');
    await page.shot('run-390');
  } finally {
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  }
});

test('a run whose planning failed shows the reason and a "Plan again" button that plans the same job', { skip }, async () => {
  await assert.rejects(daemon.engine.createRun({ task: 'Plan me after a failure.', providerId: 'broken', teamSize: 2 }));
  const run = daemon.engine.store.listRuns().find((r) => r.providerId === 'broken')!;
  assert.equal(run.status, 'failed');
  await page.goto(`${base()}/#/run/${run.id}`);
  // The reason sits in the note itself, where it can wrap, not cut off in the one-line status strip.
  await page.until(`document.querySelector('.failed-note .failed-reason')?.textContent.includes('Planning failed: mock failure on call 1')`, 'the planning error in the note');
  assert.equal(await page.eval(`getComputedStyle(document.querySelector('.failed-reason')).whiteSpace`), 'pre-wrap');
  assert.equal(await page.eval(`document.querySelector('.status-note').textContent.trim()`), '', 'the status strip does not repeat it');
  await page.shot('planning-failed');
  await page.click('Plan again');
  await page.until(`!![...document.querySelectorAll('button')].find((b) => b.textContent === 'Start the team')`, 'the new team');
  assert.equal(daemon.engine.store.getAgents(run.id).length, 2);
});

test('a run that does not exist says so in a page heading and offers a new job', { skip }, async () => {
  await page.goto(`${base()}/#/run/rdoesnotexist`);
  await page.until(`document.querySelector('h1')?.textContent === 'This run doesn’t exist'`, 'the missing-run heading');
  assert.ok(await page.eval<boolean>(`!![...document.querySelectorAll('a')].find((a) => a.textContent === 'Start a new job' && a.getAttribute('href') === '#/new')`));
});

test('a run that fails to load (not a 404) can be loaded again without reloading the page', { skip }, async () => {
  const run = await draftRun('mock', 2);
  await page.goto(`${base()}/#/new`);
  await page.until(`!!document.querySelector('[aria-label="Job description"]')`, 'the new-job screen');
  await page.eval(`window.__f = window.fetch; window.fetch = (u, o) => String(u).endsWith('/api/runs/${run.id}') && (o?.method ?? 'GET') === 'GET' ? Promise.resolve(new Response(JSON.stringify({ error: 'Database is busy.' }), { status: 500, headers: { 'content-type': 'application/json' } })) : window.__f(u, o)`);
  await page.eval(`location.hash = '#/run/${run.id}'`);
  await page.until(`document.querySelector('h1')?.textContent === 'Couldn’t load this run'`, 'the load error');
  await page.eval(`window.fetch = window.__f`);
  await page.click('Try again');
  await page.until(`!![...document.querySelectorAll('button')].find((b) => b.textContent === 'Start the team')`, 'the run, loaded on retry');
});

/* ------------------------------------------------- keyboard, palette, dialogs, phones */

const MOD = process.platform === 'darwin' ? 4 : 2;

test('⌘K opens the command menu: it lists commands, filters as you type, runs one with Enter and gives focus back', { skip }, async () => {
  const run = await draftRun('mock', 2);
  await page.goto(`${base()}/#/run/${run.id}`);
  await page.until(`!![...document.querySelectorAll('button')].find((b) => b.textContent === 'Start the team')`, 'the run screen');
  await page.eval(`document.querySelector('#tab-board').focus()`);
  await page.press('k', MOD);
  await page.until(`document.querySelector('dialog.palette')?.open && document.activeElement === document.querySelector('.palette input')`, 'the palette, with focus in its field');
  const listed = await page.eval<string[]>(`[...document.querySelectorAll('.palette [role=option] .palette-label')].map((e) => e.textContent)`);
  for (const want of ['Start the team', 'New job', 'Show the board', 'Add a task', 'Theme: dark']) assert.ok(listed.includes(want), `"${want}" in the palette`);
  // the field is a combobox pointing at the active option
  assert.equal(await page.eval(`document.querySelector('.palette input').getAttribute('role')`), 'combobox');
  for (const ch of 'shw rsult') await page.press(ch);
  await page.until(`document.querySelector('.palette [aria-selected=true] .palette-label')?.textContent === 'Show the result'`, 'a fuzzy match on top');
  await page.press('Enter');
  await page.until(`!document.querySelector('dialog.palette') && document.querySelector('#tab-result')?.getAttribute('aria-selected') === 'true'`, 'the command to run and the palette to close');
  await page.until(`document.activeElement?.id === 'tab-board' || document.activeElement?.closest('.main')`, 'focus back in the page');
  // Escape closes it without running anything
  await page.press('k', MOD);
  await page.until(`!!document.querySelector('dialog.palette')?.open`, 'the palette again');
  await page.press('Escape');
  await page.until(`!document.querySelector('dialog.palette')`, 'Escape to close the palette');
});

test('single-key shortcuts switch tabs and screens, open the shortcut sheet, and stay quiet while typing', { skip }, async () => {
  const run = await draftRun('mock', 2);
  await page.goto(`${base()}/#/run/${run.id}`);
  await page.until(`!!document.querySelector('#tab-team')`, 'the run tabs');
  await page.eval(`document.activeElement?.blur()`);
  await page.press('2');
  await page.until(`document.querySelector('#tab-board').getAttribute('aria-selected') === 'true'`, '2 to show the board');
  await page.press('3');
  await page.until(`document.querySelector('#tab-result').getAttribute('aria-selected') === 'true'`, '3 to show the result');
  await page.press('1');
  await page.until(`document.querySelector('#tab-team').getAttribute('aria-selected') === 'true'`, '1 to show the team');
  // ? opens the sheet, which lists the keys in readable text
  await page.press('?', 8);
  await page.until(`!!document.querySelector('dialog.shortcuts')?.open`, 'the shortcut sheet');
  const rows = await page.eval<string[]>(`[...document.querySelectorAll('.shortcut-row')].map((r) => r.querySelector('dt').textContent + '=' + r.querySelector('dd').textContent)`);
  assert.ok(rows.includes('Show the board=2'), rows.join(', '));
  assert.ok(rows.some((r) => r.startsWith('New job=')), 'New job is listed');
  // keys don't leak through an open dialog
  await page.press('3');
  assert.equal(await page.eval(`document.querySelector('#tab-team').getAttribute('aria-selected')`), 'true');
  await page.press('Escape');
  await page.until(`!document.querySelector('dialog.shortcuts')`, 'Escape to close the sheet');
  // typing in the message box doesn't fire shortcuts
  await page.eval(`document.querySelector('.composer-input').focus()`);
  await page.press('2');
  await page.press('c');
  assert.equal(await page.eval(`document.querySelector('.composer-input').value`), '2c');
  assert.equal(await page.eval(`document.querySelector('#tab-team').getAttribute('aria-selected')`), 'true');
  // nor while a dropdown menu is open: the keys belong to the menu then
  await page.eval(`document.activeElement.blur(); document.querySelector('[aria-label="More actions"]').click()`);
  await page.until(`document.activeElement?.getAttribute('role')?.startsWith('menuitem')`, 'the More actions menu, focus on its first item');
  await page.press('2');
  await page.press('c');
  assert.equal(await page.eval(`document.querySelector('#tab-team').getAttribute('aria-selected')`), 'true', 'a tab key leaked through the open menu');
  assert.ok(await page.eval<boolean>(`location.hash.startsWith('#/run/')`), 'C leaked through the open menu');
  await page.press('Escape');
  await page.until(`!document.querySelector('[role=menu]')`, 'the menu to close');
  // C opens a new job
  await page.eval(`document.activeElement.blur()`);
  await page.press('c');
  await page.until(`location.hash === '#/new' && !!document.querySelector('[aria-label="Job description"]')`, 'C to open a new job');
});

test('dialogs are modal: focus moves in, Tab stays inside, Escape closes and focus returns to the button', { skip }, async () => {
  const run = await draftRun('mock', 2);
  await page.goto(`${base()}/#/run/${run.id}`);
  await page.until(`!!document.querySelector('#tab-board')`, 'the run tabs');
  await page.eval(`document.querySelector('#tab-board').click()`);
  await page.click('Add task');
  await page.until(`document.querySelector('dialog.form-dialog')?.open && document.activeElement?.id === 't-title'`, 'the dialog with focus in its first field');
  assert.equal(await page.eval(`document.querySelector('dialog.form-dialog').getAttribute('aria-labelledby')`), 'add-task-title');
  // the page behind is inert: Tab cycles through the dialog's own controls only
  for (let i = 0; i < 12; i++) {
    await page.press('Tab');
    assert.ok(await page.eval<boolean>(`!!document.activeElement?.closest('dialog') || document.activeElement === document.body`), 'focus left the dialog');
  }
  await page.press('Escape');
  await page.until(`!document.querySelector('dialog.form-dialog')`, 'Escape to close the dialog');
  await page.until(`document.activeElement?.textContent?.trim() === 'Add task'`, 'focus back on Add task');
  // the job card sheet: unsaved edits make Escape ask first
  await page.eval(`document.querySelector('#tab-team').click()`);
  await page.until(`!!document.querySelector('.agent-card .stretch')`, 'the agent cards');
  await page.eval(`document.querySelector('.agent-card .stretch').focus(); document.querySelector('.agent-card .stretch').click()`);
  await page.until(`!!document.querySelector('dialog.drawer')?.open`, 'the job card sheet');
  await page.eval(setField('#card-name', 'Renamed Agent'));
  await page.press('Escape');
  await page.until(`[...document.querySelectorAll('dialog.drawer button')].some((b) => b.textContent === 'Click again to discard')`, 'a discard confirmation');
  assert.ok(await page.eval(`!!document.querySelector('dialog.drawer')?.open`), 'one Escape does not drop the edits');
  await page.press('Escape');
  await page.until(`!document.querySelector('dialog.drawer')`, 'the second Escape to close');
  await page.until(`document.activeElement?.classList.contains('stretch')`, 'focus back on the agent card');
});

/** True when the dialog's error is on screen and on top: a toast behind a modal would fail this. */
const errorVisibleIn = (dialog: string, text: string) =>
  `(() => { const e = document.querySelector('${dialog} [role=alert]'); if (!e || !e.textContent.includes(${JSON.stringify(text)})) return false;
    const r = e.getBoundingClientRect(); const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return !!hit && e.contains(hit); })()`;

test('a save that fails inside a dialog shows the error in the dialog and keeps what was typed', { skip }, async () => {
  const run = await draftRun('mock', 2);
  await page.goto(`${base()}/#/run/${run.id}`);
  await page.until(`!!document.querySelector('.agent-card .stretch')`, 'the agent cards');
  // job card: someone else saves first, so this save is a conflict
  await page.eval(`document.querySelector('.agent-card .stretch').click()`);
  await page.until(`!!document.querySelector('dialog.drawer')?.open`, 'the job card sheet');
  const agent = daemon.engine.store.getAgents(run.id)[0];
  await daemon.engine.updateAgent(run.id, agent.id, { role: 'Changed elsewhere' });
  await page.eval(setField('#card-name', 'Renamed Agent'));
  await page.eval(`[...document.querySelectorAll('dialog.drawer button')].find((b) => b.textContent.startsWith('Save changes')).click()`);
  await page.until(errorVisibleIn('dialog.drawer', 'changed elsewhere'), 'the conflict message inside the job card');
  assert.equal(await page.eval(`document.querySelector('#card-name').value`), 'Renamed Agent', 'the edit is kept');
  assert.ok(await page.eval(`!![...document.querySelectorAll('dialog.drawer button')].find((b) => b.textContent.startsWith('Save changes') && !b.disabled)`), 'Save works again');
  await page.press('Escape');
  await page.press('Escape');
  await page.until(`!document.querySelector('dialog.drawer')`, 'the sheet to close');
  // add task: the daemon refuses
  await page.eval(`document.querySelector('#tab-board').click()`);
  await page.click('Add task');
  await page.until(`document.querySelector('dialog.form-dialog')?.open`, 'the add-task dialog');
  await page.eval(`window.__f = window.fetch; window.fetch = (u, o) => /\\/tasks$/.test(String(u)) && o?.method === 'POST' ? Promise.resolve(new Response(JSON.stringify({ error: 'The board is locked.' }), { status: 500, headers: { 'content-type': 'application/json' } })) : window.__f(u, o)`);
  await page.eval(setField('#t-title', 'Add sound'));
  await page.click('Add task', `document.querySelector('dialog.form-dialog')`);
  await page.until(errorVisibleIn('dialog.form-dialog', 'The board is locked.'), 'the error inside the add-task dialog');
  assert.equal(await page.eval(`document.querySelector('#t-title').value`), 'Add sound');
  // typing again clears the old error
  await page.eval(setField('#t-title', 'Add sounds'));
  await page.until(`!document.querySelector('dialog.form-dialog [role=alert]')`, 'the error to clear on edit');
  await page.eval(`window.fetch = window.__f`);
  await page.press('Escape');
});

test('the theme can be set to light or dark and is remembered', { skip }, async () => {
  await page.goto(`${base()}/#/new`);
  await page.eval(`document.querySelector('[aria-label="Theme"]').click()`);
  await page.click('Dark');
  await page.until(`document.documentElement.dataset.theme === 'dark' && localStorage.getItem('orchez-theme') === 'dark'`, 'dark theme');
  await page.send('Page.reload');
  await page.until(`document.readyState === 'complete' && document.documentElement.dataset.theme === 'dark'`, 'dark theme after a reload');
  await page.eval(`document.querySelector('[aria-label="Theme"]').click()`);
  await page.click('Light');
  await page.until(`document.documentElement.dataset.theme === 'light'`, 'light theme');
  await page.eval(`document.querySelector('[aria-label="Theme"]').click()`);
  await page.click('System');
  await page.until(`localStorage.getItem('orchez-theme') === null`, 'back to the system theme');
});

test('at 390px a run works on a phone: tabs include Activity, the board is a list, the job card is a bottom sheet', { skip }, async () => {
  await page.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  try {
    const run = await draftRun('mock', 4);
    await page.goto(`${base()}/#/run/${run.id}`);
    await page.until(`!!document.querySelector('#tab-activity')`, 'an Activity tab on a phone');
    assert.ok(await page.eval<boolean>(`document.documentElement.scrollWidth <= innerWidth`), 'no sideways page scroll');
    // header items stay on screen and don't overlap
    const head = await page.eval<{ overlaps: string[]; outside: string[] }>(layoutCheck('.topbar > *', '.topbar'));
    assert.deepEqual([...head.overlaps, ...head.outside], [], 'header items overlap at 390px');
    // the activity is a tab, with the message box
    await page.click('Activity');
    await page.until(`!!document.querySelector('.feed-pane.as-tab .composer-input')`, 'the feed as a tab, with the composer');
    // the board: a grouped list, one status under the other, nothing to scroll sideways
    await page.click('Board0/4');
    const board = await page.until<{ scrolls: boolean; focusable: boolean; colWidth: number; stacked: boolean }>(
      `(() => { const b = document.querySelector('.board'); if (!b) return null; const cols = [...b.querySelectorAll('.board-col')].map((c) => c.getBoundingClientRect()).filter((r) => r.height > 0); return { scrolls: b.scrollWidth > b.clientWidth + 1, focusable: b.tabIndex === 0, colWidth: cols[0].width, stacked: cols.every((c, i) => i === 0 || c.top >= cols[i - 1].bottom - 1) }; })()`,
      'the board',
    );
    assert.ok(!board.scrolls && board.focusable && board.stacked, `the board is a stacked list that takes keyboard focus (${JSON.stringify(board)})`);
    assert.ok(board.colWidth > 320, `a group is the full width (${board.colWidth})`);
    // the job card opens as a bottom sheet that fills the width
    await page.click('Team4');
    await page.eval(`document.querySelector('.agent-card .stretch').click()`);
    const sheet = await page.until<{ left: number; right: number; bottom: number }>(
      `(() => { const d = document.querySelector('dialog.drawer'); if (!d?.open) return null; const r = d.getBoundingClientRect(); return { left: r.left, right: r.right, bottom: r.bottom }; })()`,
      'the job card sheet',
    );
    await sleep(300);
    assert.ok(sheet.left <= 1 && sheet.right >= 389 && Math.abs(sheet.bottom - 844) <= 2, `bottom sheet edge to edge (${JSON.stringify(sheet)})`);
    await page.press('Escape');
    await page.until(`!document.querySelector('dialog.drawer')`, 'the sheet to close');
    await page.shot('phone-run');
  } finally {
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  }
});

/* ------------------------------------------------- failures and the queued fixes */

interface Fault {
  method: string;
  /** A regular expression for the request's path. */
  path: string;
  status?: number;
  error?: string;
  /** As if the daemon were gone: the request never reaches it. */
  down?: boolean;
  /** Wait until unfault() lets it through, as a slow daemon would. */
  hold?: boolean;
}

/** Page code that answers some requests with a failure, holds or drops others, and counts every request. */
const faultScript = (rules: Fault[]) => `(() => {
  if (!window.__realFetch) window.__realFetch = window.fetch;
  const rules = ${JSON.stringify(rules)};
  window.__calls = [];
  window.__held = [];
  window.fetch = (u, o = {}) => {
    const method = (o.method ?? 'GET').toUpperCase();
    const path = new URL(String(u), location.href).pathname;
    window.__calls.push(method + ' ' + path);
    const r = rules.find((r) => (r.method === '*' || r.method === method) && new RegExp(r.path).test(path));
    if (!r) return window.__realFetch(u, o);
    if (r.down) return Promise.reject(new TypeError('Failed to fetch'));
    if (r.hold) return new Promise((res, rej) => window.__held.push(() => window.__realFetch(u, o).then(res, rej)));
    return Promise.resolve(new Response(JSON.stringify({ error: r.error ?? 'Something went wrong.' }), { status: r.status ?? 500, headers: { 'content-type': 'application/json' } }));
  };
  return true;
})()`;
const fault = (rules: Fault[]) => page.eval(faultScript(rules));
const unfault = () => page.eval(`(() => { (window.__held ?? []).splice(0).forEach((go) => go()); if (window.__realFetch) window.fetch = window.__realFetch; return true; })()`);
// A test that fails half-way must not leave the next one talking to a broken daemon.
afterEach(async () => {
  if (page) await unfault().catch(() => undefined);
});
const calls = (re: string) => page.eval<number>(`(window.__calls ?? []).filter((c) => new RegExp(${JSON.stringify(re)}).test(c)).length`);
/** Wait for something on the daemon's side (the page has its own `page.until`). */
async function until(check: () => boolean, what: string, ms = 8000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}
const toastSays = (text: string) => `[...document.querySelectorAll('.toast-msg')].some((t) => t.textContent.includes(${JSON.stringify(text)}))`;
const enabledButton = (text: string) => `!![...document.querySelectorAll('button')].find((b) => b.textContent.trim() === ${JSON.stringify(text)} && !b.disabled)`;
const menuItem = (text: string) => `[...document.querySelectorAll('[role^=menuitem]')].find((b) => b.textContent.includes(${JSON.stringify(text)}))`;

test('offline, the page asks the daemon once every few seconds, not twice, and comes back by itself', { skip }, async () => {
  await page.goto(`${base()}/#/new`);
  const { identifier } = await page.send('Page.addScriptToEvaluateOnNewDocument', { source: faultScript([{ method: 'GET', path: '^/api/runs$', down: true }]) });
  let n = 0;
  try {
    await page.send('Page.reload');
    await page.until(`document.querySelector('.offline h1')?.textContent === "Orchez isn't running"`, 'the offline screen');
    await page.eval(`window.__calls.length = 0`);
    await sleep(6500);
    n = await calls('^GET /api/runs$');
  } finally {
    await page.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
    await unfault();
  }
  await page.until(`!!document.querySelector('.app')`, 'the app, once the daemon answers', 8000);
  assert.ok(n >= 1 && n <= 2, `${n} checks in 6.5 seconds: one timer, every 3 to 4 seconds`);
});

test('the open file preview is fetched again only when that file changes, not on every event', { skip }, async () => {
  const run = await draftRun('mock', 2);
  await daemon.engine.start(run.id);
  await daemon.engine.waitForLoop(run.id);
  await page.goto(`${base()}/#/run/${run.id}`);
  await page.click('Result');
  const label = await page.until<string>(`[...document.querySelectorAll('.file-list button')].find((b) => b.textContent.includes('work/T1.md'))?.textContent.trim()`, 'the file list');
  await page.click(label);
  await page.until(`document.querySelector('.file-preview pre')?.textContent.includes('Written by builder')`, 'the file preview');
  await fault([]);
  for (let i = 1; i <= 3; i++) {
    await api(`/api/runs/${run.id}`, { method: 'PATCH', body: JSON.stringify({ settings: { maxTurns: 40 + i } }) });
    await sleep(500);
  }
  assert.ok((await calls(`^GET /api/runs/${run.id}/files$`)) >= 1, 'the events reached the page');
  assert.equal(await calls(`^GET /api/runs/${run.id}/file$`), 0, 'the unchanged file was not fetched again');
  // a changed file is shown fresh
  writeFileSync(join(run.workspace, 'main', 'work', 'T1.md'), '# Photosynthesis\n\nEdited by hand, a little longer now.\n');
  await api(`/api/runs/${run.id}`, { method: 'PATCH', body: JSON.stringify({ settings: { maxTurns: 50 } }) });
  await page.until(`document.querySelector('.file-preview pre')?.textContent.includes('Edited by hand')`, 'the changed file in the preview');
  await unfault();
});

// The files and the check report load side by side, and the report's card sits above the
// list. Shown one after the other, the list jumped down under the pointer: a click aimed at a
// file landed on whatever moved into its place (this is what made the preview test above flaky).
test('the file list does not move when the check report arrives after it', { skip }, async () => {
  const run = await draftRun('mock', 2);
  await daemon.engine.start(run.id);
  await daemon.engine.waitForLoop(run.id);
  await page.goto(`${base()}/#/run/${run.id}`);
  await fault([{ method: 'GET', path: '/report$', hold: true }]);
  await page.click('Result');
  await page.until(`window.__held.length > 0 && window.__calls.some((c) => c.endsWith('/files'))`, 'both requests');
  await sleep(600); // the file list has long arrived
  const firstFile = `document.querySelector('.file-list button')?.getBoundingClientRect().top ?? null`;
  const before = await page.eval<number | null>(firstFile);
  await unfault();
  await page.until(`!!document.querySelector('.checks')`, 'the check card');
  const after = await page.until<number>(firstFile, 'the file list');
  // The list waits for the report, so it is drawn once, already in its final place. (Before
  // the fix it was drawn at once and moved, from 199 to 420 px here.)
  assert.equal(before, null, `the list was drawn at ${before} before the report came in, then moved to ${after}`);
});

test('the cost line arrives with the files: neither the plain file list nor a project’s changed files move under the pointer', { skip }, async () => {
  const { git } = await import('@orchez/core');
  const proj = mkdtempSync(join(tmpdir(), 'orchez-ui-still-'));
  try {
    writeFileSync(join(proj, 'README.md'), '# Still\n');
    await git(proj, ['init', '-q', '-b', 'main']);
    await git(proj, ['add', '-A']);
    await git(proj, ['-c', 'user.name=P', '-c', 'user.email=p@p', 'commit', '-q', '-m', 'first']);
    const plain = await draftRun('mock', 2);
    const inProject = await daemon.engine.createRun({ task: 'Add a notes section', providerId: 'mock', teamSize: 2, project: proj });
    for (const [run, list, listing] of [
      [plain, '.file-list button', '/files'],
      [inProject, '.files.changes .file-list button', '/changes'],
    ] as const) {
      await daemon.engine.start(run.id);
      await daemon.engine.waitForLoop(run.id);
      await page.goto(`${base()}/#/run/${run.id}`);
      await page.until(`!!document.querySelector('.app')`, 'the run');
      await fault([{ method: 'GET', path: '/usage$', hold: true }]);
      await page.click('Result');
      await page.until(`window.__held.length > 0 && window.__calls.some((c) => c.endsWith('${listing}'))`, 'both requests');
      await sleep(600); // the list has long arrived
      const firstFile = `document.querySelector(${JSON.stringify(list)})?.getBoundingClientRect().top ?? null`;
      const before = await page.eval<number | null>(firstFile);
      await unfault();
      await page.until(`!!document.querySelector('.usage')`, 'the cost line');
      const after = await page.until<number>(firstFile, 'the file list');
      assert.equal(before, null, `${listing}: the list was drawn at ${before} before the cost line came in, then moved to ${after}`);
    }
  } finally {
    rmSync(proj, { recursive: true, force: true });
  }
});

test('when the check report fails, the files still show', { skip }, async () => {
  const run = await draftRun('mock', 2);
  await daemon.engine.start(run.id);
  await daemon.engine.waitForLoop(run.id);
  await page.goto(`${base()}/#/run/${run.id}`);
  await fault([{ method: 'GET', path: '/report$', status: 500 }]);
  await page.click('Result');
  await page.until(`[...document.querySelectorAll('.file-list button')].some((b) => b.textContent.includes('work/T1.md'))`, 'the file list');
  assert.ok(!(await page.eval(`!!document.querySelector('.checks')`)), 'no check card without a report');
  await unfault();
});

test('a half-typed message and its recipient survive hiding and showing the activity panel', { skip }, async () => {
  const run = await draftRun('mock', 2);
  const second = daemon.engine.store.getAgents(run.id)[1];
  await page.goto(`${base()}/#/new`);
  await page.eval(`localStorage.removeItem('orchez-feed')`);
  await page.goto(`${base()}/#/run/${run.id}`);
  await page.until(`!!document.querySelector('.composer-input')`, 'the composer');
  await page.eval(setField('.composer-input', 'Use British spelling'));
  await page.eval(setField('.composer .to-pick', second.id));
  await page.eval(`document.querySelector('[aria-label="Hide activity panel"]').click()`);
  await page.until(`!document.querySelector('.composer-input')`, 'the panel to hide');
  await page.eval(`document.querySelector('[aria-label="Activity panel"]').click()`);
  await page.until(`!!document.querySelector('.composer-input')`, 'the panel to show again');
  assert.equal(await page.eval(`document.querySelector('.composer-input').value`), 'Use British spelling');
  assert.equal(await page.eval(`document.querySelector('.composer .to-pick').value`), second.id);
  // sent, it's cleared as before
  await page.eval(`document.querySelector('.send-btn').click()`);
  await page.until(`document.querySelector('.composer-input').value === ''`, 'the sent message to clear');
  assert.equal(daemon.engine.store.getMessages(run.id).at(-1)?.body, 'Use British spelling');
});

test('Delete is disabled while another action is on its way', { skip }, async () => {
  const run = await draftRun('mock', 2);
  await page.goto(`${base()}/#/run/${run.id}`);
  await page.until(enabledButton('Start the team'), 'the Start button');
  await fault([{ method: 'POST', path: '/start$', hold: true }]);
  await page.click('Start the team');
  await page.until(`document.querySelector('[data-slot=primary]')?.disabled`, 'Start to be in flight');
  await page.eval(`document.querySelector('[aria-label="More actions"]').click()`);
  const disabled = await page.until<string>(`(() => { const b = ${menuItem('Delete run')}; return b ? String(b.disabled) : null; })()`, 'the Delete item');
  assert.equal(disabled, 'true', 'Delete waits for the start to finish');
  await page.press('Escape');
  await unfault();
  await until(() => daemon.engine.store.getRun(run.id)!.status !== 'draft', 'the run to start');
  await daemon.engine.waitForLoop(run.id);
});

test('"Click again to remove" goes back to "Remove from team" after a few seconds', { skip }, async () => {
  const run = await draftRun('mock', 2);
  await page.goto(`${base()}/#/run/${run.id}`);
  await page.until(`!!document.querySelector('.agent-card .stretch')`, 'the agent cards');
  await page.eval(`document.querySelector('.agent-card .stretch').click()`);
  await page.until(`!!document.querySelector('dialog.drawer')?.open`, 'the job card');
  await page.click('Remove from team');
  await page.until(enabledButton('Click again to remove'), 'the confirmation');
  await sleep(4500);
  assert.ok(await page.eval(enabledButton('Remove from team')), 'the confirmation timed out');
  assert.ok(!(await page.eval(`${enabledButton('Click again to remove')}`)));
  assert.equal(daemon.engine.store.getAgents(run.id).length, 2, 'nobody was removed');
  await page.press('Escape');
  await page.until(`!document.querySelector('dialog.drawer')`, 'the job card to close');
});

test('when Start, Pause or Plan again fails, the app says why and the button works again', { skip }, async () => {
  const store = daemon.engine.store;
  // Start
  const run = await draftRun('mock', 2);
  await page.goto(`${base()}/#/run/${run.id}`);
  await page.until(enabledButton('Start the team'), 'the Start button');
  await fault([{ method: 'POST', path: '/start$', status: 409, error: 'Another run is using this folder.' }]);
  await page.click('Start the team');
  await page.until(toastSays('Another run is using this folder.'), 'the start error');
  await page.until(enabledButton('Start the team'), 'Start to work again');
  assert.equal(store.getRun(run.id)!.status, 'draft');
  await unfault();
  // Pause
  const slow = await draftRun('slow', 2);
  await page.goto(`${base()}/#/run/${slow.id}`);
  await page.click('Start the team');
  await page.until(enabledButton('Pause'), 'the run to start');
  await fault([{ method: 'POST', path: '/pause$', status: 500, error: 'Could not pause.' }]);
  await page.click('Pause');
  await page.until(toastSays('Could not pause.'), 'the pause error');
  await page.until(enabledButton('Pause'), 'Pause to work again');
  assert.equal(store.getRun(slow.id)!.status, 'running');
  await unfault();
  await daemon.engine.stop(slow.id);
  await daemon.engine.waitForLoop(slow.id);
  // Plan again
  broken.calls = 0;
  await assert.rejects(daemon.engine.createRun({ task: 'Plan me after a second failure.', providerId: 'broken', teamSize: 2 }));
  const failed = store.listRuns().find((r) => r.task === 'Plan me after a second failure.')!;
  await page.goto(`${base()}/#/run/${failed.id}`);
  await page.until(enabledButton('Plan again'), 'the Plan again button');
  await fault([{ method: 'POST', path: '/plan$', status: 500, error: 'The planner is not available.' }]);
  await page.click('Plan again');
  await page.until(toastSays('The planner is not available.'), 'the plan-again error');
  await page.until(enabledButton('Plan again'), 'Plan again to work again');
  assert.equal(store.getRun(failed.id)!.status, 'failed');
  await unfault();
});

test('if the daemon goes away in the middle of an action, the app says so and recovers when it is back', { skip }, async () => {
  const run = await draftRun('mock', 2);
  await page.goto(`${base()}/#/run/${run.id}`);
  await page.until(enabledButton('Start the team'), 'the Start button');
  await fault([{ method: '*', path: '^/api/', down: true }]);
  await page.click('Start the team');
  await page.until(toastSays('Cannot reach the Orchez daemon on this machine.'), 'the unreachable error');
  await page.until(`document.querySelector('.conn')?.textContent.includes('Reconnecting')`, 'the sidebar to say it is reconnecting', 8000);
  assert.ok(await page.eval(`document.querySelector('[data-slot=primary]').disabled`), 'no actions while the daemon is away');
  assert.equal(daemon.engine.store.getRun(run.id)!.status, 'draft');
  await unfault();
  await page.until(`document.querySelector('.conn')?.textContent.includes('Running on this computer')`, 'the connection to come back', 8000);
  await page.until(enabledButton('Start the team'), 'Start to work again');
  await page.click('Start the team');
  await until(() => daemon.engine.store.getRun(run.id)!.status !== 'draft', 'the run to start');
  await daemon.engine.waitForLoop(run.id);
});

test('when an answer, a delete or a budget change fails, the app says why and keeps what was typed', { skip }, async () => {
  const store = daemon.engine.store;
  const run = await draftRun('mock', 2);
  store.updateTask(run.id, 'T1', { status: 'blocked', note: 'Which grade level?' });
  store.updateRun(run.id, { status: 'paused', statusNote: 'Waiting for you: T1 is blocked.' });
  await page.goto(`${base()}/#/run/${run.id}`);
  await page.until(`!!document.querySelector('#tab-board')`, 'the run screen');
  await page.eval(`document.querySelector('#tab-board').click()`);
  await page.until(`!!document.querySelector('#ask-T1')`, 'the answer box');
  // Answer
  await fault([{ method: 'POST', path: '/answer$', status: 500, error: 'The inbox is locked.' }]);
  await page.eval(setField('#ask-T1', 'Ninth grade'));
  await page.click('Answer');
  await page.until(toastSays('The inbox is locked.'), 'the answer error');
  await page.until(enabledButton('Answer'), 'Answer to work again');
  assert.equal(await page.eval(`document.querySelector('#ask-T1').value`), 'Ninth grade', 'the answer is kept');
  assert.equal(store.getTask(run.id, 'T1')!.status, 'blocked');
  assert.equal(store.getMessages(run.id).length, 0);
  // Budget
  await fault([{ method: 'PATCH', path: `^/api/runs/${run.id}$`, status: 500, error: 'Settings are read-only right now.' }]);
  await page.eval(`document.querySelector('.meter-btn').click()`);
  await page.until(`!!document.querySelector('.budget-pop input')`, 'the budget popover');
  const before = store.getRun(run.id)!.settings.maxTurns;
  await page.eval(setField('.budget-pop input', String(before + 5)));
  await page.click(`Set the budget to ${before + 5}`);
  await page.until(`[...document.querySelectorAll('.budget-note.bad')].some((n) => n.textContent.includes('Settings are read-only right now.'))`, 'the budget error in the popover');
  assert.equal(await page.eval(`document.querySelector('.budget-pop input').value`), String(before + 5));
  assert.ok(await page.eval(enabledButton(`Set the budget to ${before + 5}`)), 'the button works again');
  assert.equal(store.getRun(run.id)!.settings.maxTurns, before);
  await page.press('Escape');
  // Delete
  store.updateRun(run.id, { status: 'stopped' });
  await fault([{ method: 'DELETE', path: `^/api/runs/${run.id}$`, status: 500, error: 'The folder is in use.' }]);
  await page.eval(`document.querySelector('[aria-label="More actions"]').click()`);
  await page.click('Delete run');
  await page.click('Click again to delete');
  await page.until(toastSays('The folder is in use.'), 'the delete error');
  assert.equal(await page.eval(`location.hash`), `#/run/${run.id}`, 'still on the run');
  await sleep(800);
  await page.eval(`document.querySelector('[aria-label="More actions"]').click()`);
  const disabled = await page.until<string>(`(() => { const b = ${menuItem('Delete run')}; return b ? String(b.disabled) : null; })()`, 'the Delete item');
  assert.equal(disabled, 'false', 'Delete can be tried again');
  await page.press('Escape');
  await unfault();
  assert.equal((await api(`/api/runs/${run.id}`)).status, 200);
});

test('design: Orchez lines are quiet one-liners, the phone shows a picked file name once, and 768 has no empty To-do hole', { skip }, async () => {
  const run = await draftRun('mock', 2);
  await daemon.engine.start(run.id);
  await page.goto(`${base()}/#/new`);
  await page.eval(`localStorage.removeItem('orchez-feed')`);
  await page.goto(`${base()}/#/run/${run.id}`);
  // the feed: "Every task is done" is one small line with its time, no name or mark
  const sys = await page.until<{ meta: boolean; mark: boolean; time: boolean; size: number; body: number } | null>(
    `(() => { const row = [...document.querySelectorAll('.feed-row')].find((r) => r.textContent.includes('Every task is done')); if (!row) return null;
      return { meta: !!row.querySelector('.feed-meta'), mark: !!row.querySelector('.sys-mark'), time: !!row.querySelector('.feed-text time'),
        size: parseFloat(getComputedStyle(row.querySelector('.feed-text')).fontSize), body: parseFloat(getComputedStyle(document.body).fontSize) }; })()`,
    'the done line',
  );
  assert.deepEqual({ meta: sys!.meta, mark: sys!.mark, time: sys!.time }, { meta: false, mark: false, time: true });
  assert.ok(sys!.size < sys!.body, 'smaller than the team’s lines');
  // 768: every task is done, so To do, Working and In review are empty and step aside
  await page.send('Emulation.setDeviceMetricsOverride', { width: 768, height: 1024, deviceScaleFactor: 1, mobile: false });
  try {
    await page.eval(`document.querySelector('#tab-board').click()`);
    await page.until(`document.querySelectorAll('.board-col').length === 4`, 'the board');
    assert.equal(await page.eval(`[...document.querySelectorAll('.col-empty')].filter((e) => e.offsetParent).length`), 0, 'no dashed placeholders at 768');
    assert.equal(await page.eval(`[...document.querySelectorAll('.board-col')].filter((e) => e.offsetParent).length`), 1, 'only Done shows');
    // 390: the picked file's name shows in the list, not again over its contents
    await page.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await page.eval(`document.querySelector('#tab-result').click()`);
    const label = await page.until<string>(`[...document.querySelectorAll('.file-list button')].find((b) => b.textContent.includes('work/T1.md'))?.textContent.trim()`, 'the file list');
    await page.click(label);
    await page.until(`!!document.querySelector('.file-preview pre')`, 'the preview');
    const shown = await page.eval<number>(`[...document.querySelectorAll('.result *')].filter((e) => e.offsetParent && e.children.length === 0 && e.textContent.trim() === 'work/T1.md').length`);
    assert.equal(shown, 1, 'the file name shows once');
    assert.ok(await page.eval(`document.querySelector('.preview-label').offsetParent !== null`), 'the preview says what it is');
    // a long result path is cut with an ellipsis; it never widens the screen past the phone
    assert.ok((await page.eval<string>(`document.querySelector('.result-path').textContent`)).length > 40, 'a long path to test with');
    const spill = await page.eval<string[]>(`['.pane', '.result', '.result-head', '.checks', '.files'].filter((s) => { const e = document.querySelector(s); return e && (e.scrollWidth > e.clientWidth + 1 || e.getBoundingClientRect().right > innerWidth + 1); })`);
    assert.deepEqual(spill, [], 'nothing on the Result screen is wider than the phone');
    assert.ok(await page.eval(`[...document.querySelectorAll('.result-actions .btn')].every((b) => { const r = b.getBoundingClientRect(); return r.width > 0 && r.right <= innerWidth; })`), 'the result buttons are on screen');
    await page.shot('phone-result-once');
  } finally {
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  }
});

test('review fixes: a menu keeps focus when its confirmation times out, a half-written job survives J/K, and a send keeps what was typed meanwhile', { skip }, async () => {
  const store = daemon.engine.store;
  // 1. "Click again to delete" times out while the menu is open: focus stays in the menu
  const run = await draftRun('mock', 2);
  await page.goto(`${base()}/#/run/${run.id}`);
  await page.until(`!!document.querySelector('[aria-label="More actions"]')`, 'the actions menu');
  await page.eval(`document.querySelector('[aria-label="More actions"]').focus()`);
  await page.press('ArrowDown');
  await page.until(`document.activeElement?.getAttribute('role') === 'menuitem'`, 'focus in the menu');
  await page.eval(`(${menuItem('Delete run')}).focus()`);
  await page.eval(`document.activeElement.click()`);
  await page.until(`document.activeElement?.textContent.includes('Click again to delete')`, 'the confirmation, focused');
  await sleep(4500);
  assert.ok(await page.eval(`!!${menuItem('Delete run')}`), 'the confirmation timed out');
  assert.equal(await page.eval(`document.activeElement?.closest('[role=menu]') ? 'menu' : document.activeElement?.tagName`), 'menu', 'focus is still in the menu');
  await page.press('Escape');
  await page.until(`!document.querySelector('[role=menu]')`, 'Escape to close the menu');
  // 2. a half-written job survives J (to a run) and coming back
  await page.goto(`${base()}/#/new`);
  await page.until(`!!document.querySelector('[aria-label="Job description"]')`, 'the new-job screen');
  await page.eval(setField('[aria-label="Job description"]', 'Make a pomodoro timer with a'));
  await page.eval(`document.activeElement.blur()`);
  await page.press('j');
  await page.until(`location.hash.startsWith('#/run/')`, 'J to open a run');
  await page.press('c');
  await page.until(`!!document.querySelector('[aria-label="Job description"]')`, 'C back to a new job');
  assert.equal(await page.eval(`document.querySelector('[aria-label="Job description"]').value`), 'Make a pomodoro timer with a');
  await page.eval(setField('[aria-label="Job description"]', ''));
  // 3. what is typed while a message is on its way stays in the box
  await page.eval(`localStorage.removeItem('orchez-feed')`);
  await page.goto(`${base()}/#/run/${run.id}`);
  await page.until(`!!document.querySelector('.composer-input')`, 'the composer');
  await fault([{ method: 'POST', path: '/messages$', hold: true }]);
  await page.eval(setField('.composer-input', 'First note'));
  await page.eval(`document.querySelector('.send-btn').click()`);
  await page.until(`(window.__held ?? []).length === 1`, 'the send to be on its way');
  await page.eval(setField('.composer-input', 'Second note'));
  // hiding and showing the panel mid-send must not allow a second send
  await page.eval(`document.querySelector('[aria-label="Hide activity panel"]').click()`);
  await page.eval(`document.querySelector('[aria-label="Activity panel"]').click()`);
  await page.until(`!!document.querySelector('.composer-input')`, 'the panel back');
  assert.ok(await page.eval(`document.querySelector('.send-btn').disabled`), 'Send waits for the first message');
  await unfault();
  await until(() => store.getMessages(run.id).length === 1, 'the first message');
  await page.until(`document.querySelector('.composer-input').value === 'Second note'`, 'the new text to stay');
  assert.equal(store.getMessages(run.id)[0].body, 'First note');
});

test('"The team asks you" on the Result screen lists only open questions, and an answer from the board closes one', { skip }, async () => {
  const store = daemon.engine.store;
  // A finished run whose old "I'm blocked" message was answered long ago: nothing to ask.
  const finished = await draftRun('mock', 2);
  await daemon.engine.start(finished.id);
  assert.equal(store.getRun(finished.id)!.status, 'done');
  store.addMessage({ runId: finished.id, from: store.getTasks(finished.id)[0].assignee!, to: 'user', body: "I'm blocked on T1: which grade level?", taskId: 'T1' });
  store.updateTask(finished.id, 'T1', { answers: [{ question: "I'm blocked on T1: which grade level?", answer: 'Ninth grade', at: 1 }] });
  await page.goto(`${base()}/#/run/${finished.id}`);
  await page.click('Result');
  await page.until(`!!document.querySelector('.checks')`, 'the finish card');
  assert.equal(await page.eval(`document.querySelectorAll('.asks li').length`), 0, 'an answered question is not shown');

  // A paused run with an open question shows it, until the person answers it on the board.
  const run = await draftRun('mock', 2);
  store.updateTask(run.id, 'T1', { status: 'blocked', note: 'Which grade level is this for?', question: 'Which grade level is this for?' });
  store.updateRun(run.id, { status: 'paused', statusNote: 'Waiting for you: T1 is blocked.' });
  await page.goto(`${base()}/#/run/${run.id}`);
  await page.click('Result');
  await page.until(`document.querySelector('.asks li p')?.textContent === 'Which grade level is this for?'`, 'the open question');
  await page.eval(`document.querySelector('#tab-board').click()`);
  await page.until(`!!document.querySelector('#ask-T1')`, 'the answer box');
  // The question is shown once, not again as the note.
  assert.equal(await page.eval(`[...document.querySelectorAll('.ask-row .task-note')].map((p) => p.textContent).join('|')`), 'Which grade level is this for?');
  await page.eval(setField('#ask-T1', 'Ninth grade'));
  await page.click('Answer');
  await until(() => store.getTask(run.id, 'T1')!.status === 'todo', 'the task back in the queue');
  const t1 = store.getTask(run.id, 'T1')!;
  assert.equal(t1.question, null);
  assert.deepEqual(t1.answers.map((a) => a.answer), ['Ninth grade']);
  assert.equal(store.getMessages(run.id).filter((m) => m.from === 'user').length, 1, 'one message to the owner');
  await page.click('Result');
  await page.until(`!document.querySelector('.asks')`, 'the question to be gone');
});

test('⌘S saves the job card wherever focus is in the sheet, even after a click on its empty space', { skip }, async () => {
  const run = await draftRun('mock', 2);
  const store = daemon.engine.store;
  const agent = store.getAgents(run.id)[0];
  await page.goto(`${base()}/#/run/${run.id}`);
  await page.until(`!!document.querySelector('.agent-card .stretch')`, 'the agent cards');
  await page.eval(`document.querySelector('.agent-card .stretch').click()`);
  await page.until(`!!document.querySelector('dialog.drawer')?.open`, 'the job card sheet');
  await page.eval(setField('#card-name', 'Saved By Keyboard'));
  // A click on a hint (nothing focusable) leaves focus on the dialog itself, outside the
  // sheet's inner box: that is where ⌘S used to fall through to the browser's "Save page".
  const hint = await page.eval<{ x: number; y: number }>(`(() => { const r = document.querySelector('dialog.drawer .hint').getBoundingClientRect(); return { x: r.x + 4, y: r.y + r.height / 2 }; })()`);
  await page.clickAt(hint.x, hint.y);
  assert.equal(await page.eval(`document.activeElement.tagName`), 'DIALOG');
  await page.press('s', process.platform === 'darwin' ? 4 : 2);
  await until(() => store.getAgent(run.id, agent.id)!.name === 'Saved By Keyboard', 'the card to be saved');
  await page.until(`!document.querySelector('dialog.drawer')`, 'the sheet to close after saving');
  // With a field focused it saves too, and an upper-case S (Caps Lock, Shift) counts.
  await page.eval(`document.querySelector('.agent-card .stretch').click()`);
  await page.until(`!!document.querySelector('dialog.drawer')?.open`, 'the job card sheet again');
  await page.eval(setField('#card-name', 'Saved Again'));
  await page.eval(`document.querySelector('#card-name').focus()`);
  await page.press('S', (process.platform === 'darwin' ? 4 : 2) | 8);
  await until(() => store.getAgent(run.id, agent.id)!.name === 'Saved Again', 'the second save');
  // Held down, ⌘S repeats: a repeat neither saves again nor falls through to "Save page".
  // On Dvorak the physical S key is O, and ⌘O is not a save.
  await page.until(`!document.querySelector('dialog.drawer')`, 'the sheet to close after the second save');
  await page.eval(`document.querySelector('.agent-card .stretch').click()`);
  await page.until(`!!document.querySelector('dialog.drawer')?.open`, 'the job card sheet a third time');
  await page.eval(setField('#card-name', 'Not Saved'));
  const keys = await page.eval<{ repeat: boolean; dvorak: boolean }>(`(() => {
    const send = (init) => { const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, metaKey: true, ctrlKey: true, ...init }); document.dispatchEvent(e); return e.defaultPrevented; };
    return { repeat: send({ key: 's', code: 'KeyS', repeat: true }), dvorak: send({ key: 'o', code: 'KeyS' }) };
  })()`);
  assert.equal(keys.repeat, true, 'a repeat is kept from the browser');
  assert.equal(keys.dvorak, false, '⌘O on Dvorak is left alone');
  await sleep(200);
  assert.equal(store.getAgent(run.id, agent.id)!.name, 'Saved Again', 'neither key saved');
  assert.equal(await page.eval(`!!document.querySelector('dialog.drawer')?.open`), true);
});

test('work in an existing project: the folder is checked as it is typed, and the result shows only the changes and the branch', { skip }, async () => {
  const { git } = await import('@orchez/core');
  const proj = mkdtempSync(join(tmpdir(), 'orchez-ui-proj-'));
  try {
    writeFileSync(join(proj, 'README.md'), '# Notes app\n');
    await git(proj, ['init', '-q', '-b', 'main']);
    await git(proj, ['add', '-A']);
    await git(proj, ['-c', 'user.name=P', '-c', 'user.email=p@p', 'commit', '-q', '-m', 'first']);
    writeFileSync(join(proj, 'README.md'), '# Notes app, edited\n');

    await page.goto(`${base()}/#/new`);
    await page.eval(`(() => { const t = document.querySelector('textarea'); const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; set.call(t, 'Add a notes section'); t.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    // The demo, not the stand-in for Claude Code (which never runs).
    await page.until(`!!document.querySelector('.provider-pick option[value="mock"]')`, 'the AI list');
    await page.eval(`(() => { const s = document.querySelector('.provider-pick'); const set = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set; set.call(s, 'mock'); s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await page.click('Work in an existing project');
    const type = (v: string) =>
      page.eval(`(() => { const i = document.querySelector('#project-path'); const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(i, ${JSON.stringify(v)}); i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    // A dirty repository: the reason shows, and the team can't be proposed.
    await type(proj);
    await page.until(`document.querySelector('.project-error')?.textContent.includes('uncommitted changes (README.md)')`, 'the dirty-repo message');
    assert.ok(await page.eval<boolean>(`[...document.querySelectorAll('button')].find((b) => b.textContent.includes('Propose a team')).disabled`));
    await page.shot('project-dirty');
    await git(proj, ['-c', 'user.name=P', '-c', 'user.email=p@p', 'commit', '-qam', 'edit']);
    await type(proj + '/');
    await page.until(`document.querySelector('.project-found')?.textContent.includes('1 files')`, 'the project summary');
    assert.match(await page.eval<string>(`document.querySelector('.project-status').textContent`), /main at [0-9a-f]{7}[\s\S]*new branch, orchez\/…/);
    await page.shot('project-ok');
    const before = daemon.engine.store.listRuns().length;
    // ⌘↵ from the project field proposes the team, as from the description.
    await page.eval(`document.querySelector('#project-path').focus()`);
    await page.press('Enter', 4);
    await page.until(`location.hash.startsWith('#/run/')`, 'the new run');
    const run = daemon.engine.store.listRuns()[0];
    assert.equal(daemon.engine.store.listRuns().length, before + 1);
    assert.ok(run.project, 'the run works in the project');
    await page.until(`!!document.querySelector('.app')`, 'the run');
    const until = Date.now() + 10_000;
    while (daemon.engine.store.getRun(run.id)!.status === 'planning' && Date.now() < until) await sleep(50);
    assert.equal(daemon.engine.store.getRun(run.id)!.status, 'draft', daemon.engine.store.getRun(run.id)!.statusNote ?? '');
    await daemon.engine.start(run.id);
    assert.equal(daemon.engine.store.getRun(run.id)!.status, 'done');

    await page.goto(`${base()}/#/run/${run.id}`);
    await page.click('Result');
    await page.until(`document.querySelector('.handback')?.textContent.includes('Branch orchez/')`, 'the branch card');
    await page.until(`[...document.querySelectorAll('.files.changes .file-list button')].some((b) => b.textContent.includes('work/T1.md'))`, 'the changed files');
    const listed = await page.eval<string[]>(`[...document.querySelectorAll('.files.changes .file-list button .file-name')].map((b) => b.textContent)`);
    assert.ok(!listed.includes('README.md'), 'unchanged files are not listed');
    assert.ok(!listed.some((f) => f.startsWith('.team')), "Orchez's own folder is not listed");
    await page.until(`!!document.querySelector('pre.diff .dl.add')`, 'the diff');
    assert.match(await page.eval<string>(`document.querySelector('.handback-steps').textContent`), /git (-C .+ )?merge orchez\//);
    await page.until(`document.querySelector('.usage')?.textContent.includes('Cost')`, 'the cost line');
    assert.match(await page.eval<string>(`document.querySelector('.usage').textContent`), /demo, no AI used/);
    await page.shot('project-result');
    // At phone width the page doesn't scroll sideways.
    await page.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    try {
      await sleep(300);
      assert.ok(await page.eval<boolean>(`document.documentElement.scrollWidth <= 390`), 'no sideways scroll at 390px');
      await page.shot('project-result-390');
    } finally {
      await page.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    }
    assert.equal((await git(proj, ['status', '--porcelain'])).stdout, '');
  } finally {
    rmSync(proj, { recursive: true, force: true });
  }
});

test('a run whose check passed with a reservation is amber "Done, with notes", and the Result screen shows the note and what already failed before', { skip }, async () => {
  const { git } = await import('@orchez/core');
  const proj = mkdtempSync(join(tmpdir(), 'orchez-ui-notes-'));
  try {
    writeFileSync(join(proj, 'app.py'), 'print("hi")\n');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(join(proj, 'tests'));
    writeFileSync(join(proj, 'tests', 'test_app.py'), 'def test_ok():\n    assert True\n');
    await git(proj, ['init', '-q', '-b', 'main']);
    await git(proj, ['add', '-A']);
    await git(proj, ['-c', 'user.name=P', '-c', 'user.email=p@p', 'commit', '-q', '-m', 'first']);
    const engine = daemon.engine;
    const store = engine.store;
    const run = await engine.createRun({ task: 'Fix the greeting', providerId: 'mock', project: proj, teamSize: 2 });
    await engine.waitForBaseline(run.id);
    // What this machine's Python made of it doesn't matter here: say the starting commit had one failing test.
    store.addEvent(run.id, 'suite.baseline', { command: 'python3 -m pytest', tree: 't0', commit: run.project!.base, by: 'orchez', taskId: null, outcome: 'failed', counts: { passed: 9, failed: 1, errors: 0, skipped: 0 }, failing: ['tests/test_app.py::test_old'], complete: true, at: Date.now() });
    await engine.start(run.id);
    assert.equal(store.getRun(run.id)!.status, 'done');
    // The check approved T1 with a reservation.
    const reviewer = store.getAgents(run.id).find((a) => a.id !== store.getTask(run.id, 'T1')!.assignee)!.id;
    store.addEvent(run.id, 'turn.end', { kind: 'review', status: 'done', verdict: 'approve', summary: 'ok', verified: { method: 'executed', how: 'Ran the tests.', stated: true }, concerns: ['At width 1 a wide character becomes a space.', { text: 'I did not build the docs here.', level: 'info' }], acceptance: [{ id: 'A1', met: true, evidence: 'python3 app.py printed hello' }] }, { agentId: reviewer, taskId: 'T1' });
    store.updateRun(run.id, { tested: true, notes: 1, acceptance: [{ id: 'A1', text: 'The greeting says hello' }, { id: 'A2', text: 'The README shows the new greeting' }] });
    store.addEvent(run.id, 'toolchain.ready', { bin: '/c/bin', readPaths: ['/c'], pythons: [{ version: '3.9', packages: true }, { version: '3.10', packages: true }, { version: '3.11', packages: true }], tools: ['mypy'], srcLayout: false, notes: [], ms: 1 });

    await page.goto(`${base()}/#/run/${run.id}`);
    await page.until(`[...document.querySelectorAll('.pill')].some((p) => p.textContent.includes('Done, with notes'))`, 'the amber status pill');
    await page.click('Result');
    await page.until(`document.querySelector('.checks-head strong')?.textContent === 'Done, with notes'`, 'the amber verdict');
    assert.ok(await page.eval<boolean>(`document.querySelector('.checks').classList.contains('warn')`));
    // The note is on screen without opening anything.
    const note = await page.eval<{ text: string; shown: boolean }>(`(() => { const p = document.querySelector('.notes .note-text'); return { text: p?.textContent ?? '', shown: !!p?.offsetParent }; })()`);
    assert.deepEqual(note, { text: 'At width 1 a wide character becomes a space.', shown: true });
    // An info note is folded away under the amber ones, and opens on demand.
    const info = await page.eval<{ summary: string; open: boolean; shown: boolean }>(`(() => { const d = document.querySelector('.info-notes'); const p = d?.querySelector('.note-text'); return { summary: d?.querySelector('summary')?.textContent ?? '', open: !!d?.open, shown: !!p?.checkVisibility() }; })()`);
    assert.deepEqual(info, { summary: '1 note for information ', open: false, shown: false });
    await page.eval(`document.querySelector('.info-notes summary').click()`);
    assert.deepEqual(await page.eval<{ text: string; shown: boolean }>(`(() => { const p = document.querySelector('.info-notes .note-text'); return { text: p.textContent, shown: p.checkVisibility() }; })()`), { text: 'I did not build the docs here.', shown: true });
    const facts = await page.eval<string>(`document.querySelector('.suite-facts').textContent`);
    assert.match(facts, /Already failing before this run1/);
    // The acceptance checklist: what a check confirmed, and what none did (that makes it amber too).
    const done = await page.eval<string[]>(`[...document.querySelectorAll('.acceptance-group li')].map((li) => li.textContent)`);
    assert.deepEqual(done, ['A1The greeting says helloMet, by ' + store.getAgents(run.id).find((a) => a.id === reviewer)!.name + 'python3 app.py printed hello', 'A2The README shows the new greetingNo check confirmed it']);
    const tools = await page.eval<string>(`[...document.querySelectorAll('.suite-facts')].at(-1).textContent`);
    assert.equal(tools, 'Python3.9–3.11 with the project’s dependenciesCheckersmypy');
    await page.eval(`document.querySelector('.acceptance-group')?.scrollIntoView({ block: 'center' })`);
    await page.shot('result-with-notes');
    await page.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    try {
      await sleep(300);
      assert.ok(await page.eval<boolean>(`document.documentElement.scrollWidth <= 390`), 'no sideways scroll at 390px');
      await page.shot('result-with-notes-390');
    } finally {
      await page.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    }
  } finally {
    rmSync(proj, { recursive: true, force: true });
  }
});

test('the Result screen shows the steps Orchez tried on the page, pass or fail, with their screenshots', { skip }, async () => {
  const store = daemon.engine.store;
  const run = await draftRun('mock', 2);
  await daemon.engine.start(run.id);
  assert.equal(store.getRun(run.id)!.status, 'done');
  const [t1, t2] = store.getTasks(run.id);
  const ws = store.getRun(run.id)!.workspace;
  // Real JPEG screenshots, as Orchez writes them.
  const { data } = await page.send('Page.captureScreenshot', { format: 'jpeg', quality: 40 });
  for (const id of ['t1-pass', 't2-fail']) {
    mkdirSync(join(ws, 'checks', id), { recursive: true });
    for (const n of [0, 1, 2]) writeFileSync(join(ws, 'checks', id, `${n}.jpg`), Buffer.from(data, 'base64'));
  }
  const step = (n: number, label: string, ok: boolean, error?: string) => ({ n, label, ok, shot: `${n}.jpg`, ...(error ? { error } : {}) });
  // T1: the review that approved it had passing steps.
  store.addEvent(
    run.id,
    'turn.end',
    {
      kind: 'review',
      status: 'done',
      verdict: 'approve',
      summary: 'Works.',
      verified: { method: 'interacted', how: 'Arrow keys move the cursor.', stated: true },
      interaction: { id: 't1-pass', entry: 'index.html', outcome: 'passed', error: null, skipped: 0, steps: [step(0, 'Open index.html', true), step(1, 'Press ArrowRight 2 times', true), step(2, 'Expect #cell-2 to be focused', true)] },
    },
    { agentId: t1.reviewer ?? t2.assignee, taskId: t1.id },
  );
  // T2: an earlier try failed (it went back), then it was done with a read-only check.
  store.addEvent(
    run.id,
    'turn.end',
    {
      kind: 'fix',
      status: 'done',
      verdict: null,
      summary: 'Checked.',
      interaction: { id: 't2-fail', entry: 'index.html', outcome: 'failed', error: null, skipped: 1, steps: [step(0, 'Open index.html', true), step(1, 'Press Enter', true), step(2, 'Expect #cell-0 to show "X"', false, '#cell-0 shows ""')] },
    },
    { agentId: t2.assignee, taskId: t2.id },
  );
  await page.goto(`${base()}/#/run/${run.id}`);
  await page.click('Result');
  await page.until(`!!document.querySelector('.checks')`, 'the finish card');
  await page.eval(`document.querySelector('.checks-details').open = true`);
  await page.until(`document.querySelectorAll('.try').length === 2`, 'two tries');
  const tries = await page.eval<{ head: string; rows: { cls: string; text: string; img: string | null }[] }[]>(`[...document.querySelectorAll('.try')].map((t) => ({
    head: t.querySelector('.try-head').textContent.trim(),
    rows: [...t.querySelectorAll('.try-steps li:not(.try-skipped)')].map((li) => ({ cls: li.className, text: li.querySelector('.try-label').textContent.trim(), img: li.querySelector('img')?.getAttribute('src') ?? null })),
  }))`);
  assert.match(tries[0].head, /Tried the page: 2 steps passed/);
  // short tries and failed ones are open; a long passing try would fold
  assert.deepEqual(await page.eval(`[...document.querySelectorAll('.try')].map((t) => t.open)`), [true, true]);
  assert.deepEqual(tries[0].rows.map((r) => [r.cls, r.text]), [
    ['ok', 'Open index.html'],
    ['ok', 'Press ArrowRight 2 times'],
    ['ok', 'Expect #cell-2 to be focused'],
  ]);
  assert.equal(tries[0].rows[2].img, `/api/runs/${run.id}/checks/t1-pass/2.jpg`);
  assert.match(tries[1].head, /Step 2 of 3 failed/);
  assert.deepEqual(tries[1].rows.map((r) => r.cls), ['ok', 'ok', 'fail']);
  assert.match(await page.eval<string>(`document.querySelectorAll('.try')[1].querySelector('.try-steps li.fail .try-error').textContent`), /#cell-0 shows ""/);
  // the method reads the way a person would say it, and the screenshots load
  assert.ok((await page.eval<string>(`document.querySelector('.check-list .check-how').textContent`)).startsWith('Tried the page'));
  await page.until(`[...document.querySelectorAll('.try img')].every((i) => i.complete && i.naturalWidth > 0)`, 'the screenshots to load');
  // the screenshot opens full size in a new tab, not inside the app
  assert.equal(await page.eval(`document.querySelector('.try-steps a').target`), '_blank');
  await page.shot('result-tries');
});

test('the Result screen shows a remark written beside an approval, apart from what the team asks', { skip }, async () => {
  const store = daemon.engine.store;
  const run = await draftRun('mock', 2);
  await daemon.engine.start(run.id);
  const task = store.getTasks(run.id)[0];
  const by = store.getAgents(run.id)[0];
  store.addEvent(run.id, 'turn.end', { kind: 'review', status: 'done', verdict: 'approve', summary: 'Looked.', remark: 'The footer is tight on narrow screens.' }, { agentId: by.id, taskId: task.id });
  await page.goto(`${base()}/#/run/${run.id}`);
  await page.click('Result');
  await page.until(`!!document.querySelector('.remarks-group')`, 'the remarks');
  const remark = await page.eval<{ title: string; who: string; task: string; text: string }>(`(() => { const g = document.querySelector('.remarks-group'); return { title: g.querySelector('.checks-title').textContent, who: g.querySelector('.asks-who').textContent, task: g.querySelector('.asks-task').textContent, text: g.querySelector('p').textContent }; })()`);
  assert.deepEqual(remark, { title: 'Remarks', who: by.name, task: task.id, text: 'The footer is tight on narrow screens.' });
});

test('the Result screen says when the final check covered a task nobody reviewed', { skip }, async () => {
  const store = daemon.engine.store;
  const run = await draftRun('mock', 2);
  await daemon.engine.start(run.id);
  assert.equal(store.getRun(run.id)!.status, 'done');
  const check = store.getTasks(run.id).find((t) => t.kind === 'check')!;
  // A how-to-play note with no reviewer, written before the final check ran again.
  const note = store.addTask({ runId: run.id, title: 'Write how to play', description: '', assignee: check.assignee, createdBy: 'planner' });
  store.addEvent(run.id, 'turn.end', { kind: 'work', status: 'done', summary: 'Wrote it.' }, { agentId: check.assignee, taskId: note.id });
  store.updateTask(run.id, note.id, { status: 'done' });
  store.updateTask(run.id, check.id, { dependsOn: [...check.dependsOn, note.id] });
  store.addEvent(run.id, 'turn.end', { kind: 'work', status: 'done', summary: 'Tried it.', check: true, verified: { method: 'interacted', how: 'Pressed the keys.', stated: true } }, { agentId: check.assignee, taskId: check.id });
  await page.goto(`${base()}/#/run/${run.id}`);
  await page.click('Result');
  await page.until(`!!document.querySelector('.checks')`, 'the finish card');
  await page.eval(`document.querySelector('.checks-details').open = true`);
  const how = await page.eval<string>(`[...document.querySelectorAll('.check-list li')].find((li) => li.querySelector('.check-id').textContent === ${JSON.stringify(note.id)}).querySelector('.check-how').textContent`);
  assert.match(how, new RegExp(`^Tried the page, by .+, in the final check \\(${check.id}\\)$`));
});
