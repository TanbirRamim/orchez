import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CdpPage, findChrome, launchChrome } from './chrome.ts';
import { startSiteServer } from './site.ts';
import { tryPage, type PageTry, type Step } from './interact.ts';

/**
 * Orchez looks at a web page for a reviewer: it serves the folder on 127.0.0.1, opens the
 * page in its own headless Chrome at a desktop and a phone size, and reports what a person
 * would notice first: errors in the console, requests that tried to leave the machine, the
 * text on the page, its controls, and layout problems such as sideways scrolling. Agents
 * that can open files also get the two screenshots.
 *
 * Nothing leaves the machine: Chrome's traffic goes to a proxy that doesn't exist, and every
 * request that isn't for the page's own folder is failed before it is sent. It clicks
 * nothing, so it shows how the page loads, not whether every button works.
 */

export interface PageView {
  name: 'desktop' | 'phone';
  width: number;
  height: number;
  /** The page is wider than the window, so it scrolls sideways. */
  overflowX: boolean;
  /** Controls smaller than 24 px, hard to tap (phone only). */
  smallTargets: number;
  /** Phone only: the page has no viewport meta tag, so phones show it zoomed out. */
  noViewportMeta: boolean;
  /** Where the screenshot was saved, relative to the folder it was asked for; null if not saved. */
  screenshot: string | null;
}

export interface PageCheck {
  entry: string;
  title: string;
  /** The visible text, shortened. */
  text: string;
  headings: string[];
  /** Buttons, inputs, selects and links, described the way a person would name them. */
  controls: string[];
  /** Images that failed to load or have no alt text. */
  imageProblems: string[];
  /** console.error, uncaught exceptions and resources that failed to load. */
  errors: string[];
  /** Requests to other places that were blocked (the page wanted the network). */
  blocked: string[];
  views: PageView[];
}

export interface PageRenderer {
  check(dir: string, entry: string, opts?: { shotsDir?: string; shotsPrefix?: string; signal?: AbortSignal; onSpawn?: (pid: number, profile?: string) => void }): Promise<PageCheck>;
  /** Try steps on the page (interact.ts). Missing: this renderer can only look. */
  tryPage?(dir: string, entry: string, steps: Step[], opts?: { shotsDir?: string; signal?: AbortSignal; onSpawn?: (pid: number, profile?: string) => void }): Promise<PageTry>;
}

const VIEWS = [
  { name: 'desktop' as const, width: 1280, height: 800, mobile: false },
  { name: 'phone' as const, width: 390, height: 844, mobile: true },
];

// Runs inside the page. Returns plain data only.
const SURVEY = `(() => {
  const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const clean = (t) => (t || '').replace(/\\s+/g, ' ').trim();
  const labelOf = (el) => {
    const byFor = el.id ? document.querySelector('label[for="' + CSS.escape(el.id) + '"]') : null;
    return clean(el.getAttribute('aria-label') || (byFor && byFor.textContent) || (el.closest('label') && el.closest('label').textContent) || el.getAttribute('placeholder') || el.getAttribute('name') || '');
  };
  const controls = [];
  for (const el of document.querySelectorAll('button, input, select, textarea, a[href], [role=button]')) {
    if (!vis(el) || controls.length >= 40) continue;
    const tag = el.tagName.toLowerCase();
    if (tag === 'input' && el.type === 'hidden') continue;
    if (tag === 'button' || el.getAttribute('role') === 'button') controls.push('button "' + (clean(el.textContent) || clean(el.getAttribute('aria-label')) || '(no label)') + '"');
    else if (tag === 'a') controls.push('link "' + (clean(el.textContent) || '(no text)') + '"');
    else if (tag === 'select') controls.push('select "' + (labelOf(el) || '(no label)') + '" (' + el.options.length + ' options)');
    else controls.push((tag === 'textarea' ? 'text area' : (el.type || 'text') + ' input') + ' "' + (labelOf(el) || '(no label)') + '"');
  }
  const imageProblems = [];
  for (const img of document.images) {
    const name = img.getAttribute('src') || '(no src)';
    if (img.complete && img.naturalWidth === 0) imageProblems.push(name + ' did not load');
    else if (!img.hasAttribute('alt')) imageProblems.push(name + ' has no alt text');
  }
  const doc = document.documentElement;
  let small = 0;
  for (const el of document.querySelectorAll('button, a[href], input, select, [role=button]')) {
    if (!vis(el)) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 24 || r.height < 24) small++;
  }
  return {
    title: document.title,
    text: clean(document.body ? document.body.innerText : '').slice(0, 4000),
    headings: [...document.querySelectorAll('h1, h2, h3')].filter(vis).map((h) => h.tagName.toLowerCase() + ': ' + clean(h.textContent)).slice(0, 20),
    controls,
    imageProblems: imageProblems.slice(0, 20),
    overflowX: doc.scrollWidth > window.innerWidth + 1,
    smallTargets: small,
    viewportMeta: !!document.querySelector('meta[name="viewport" i]'),
  };
})()`;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The real renderer, or null when there is no Chrome on this machine. */
export function chromeRenderer(opts: { bin?: string; timeoutMs?: number } = {}): PageRenderer | null {
  const bin = opts.bin ?? findChrome();
  if (!bin) return null;
  return {
    check: (dir, entry, o = {}) => checkPage(dir, entry, { ...o, bin, timeoutMs: opts.timeoutMs }),
    tryPage: (dir, entry, steps, o = {}) => tryPage(dir, entry, steps, { ...o, bin }),
  };
}

/**
 * One headless Chrome on one folder, with every guard the page check relies on: the folder is
 * served on its own port with the isolating CSP, every request that isn't for that server is
 * failed before it is sent, dialogs are answered, and errors are collected. Used by the page
 * check (look) and by interaction checks (interact.ts).
 */
export interface PageSession {
  page: CdpPage;
  /** http://127.0.0.1:<port>, without the trailing slash. */
  origin: string;
  /** console.error, uncaught exceptions, failed loads, dialogs. */
  errors: string[];
  /** Requests to anywhere but the page's own server, failed before they were sent. */
  blocked: string[];
  /**
   * The folder's files the page asked for, by path, first time each, missing ones too: its code
   * and data (pages, scripts, styles, fetched data, workers). Not what Chrome asks for by
   * itself (favicon.ico, a manifest).
   */
  served: string[];
  /** The images, fonts, audio and video the page asked for, the same way. */
  media: string[];
  /** Why Chrome was closed early (the overall time ran out, Stopped, a hung page), or null. */
  ended(): string | null;
  /** Close Chrome now and remember why: pending calls fail, and the error says this instead. */
  end(why: string): void;
  /** Resolves with a reason if the page's renderer crashes. */
  crashed: Promise<string>;
  close(): Promise<void>;
}

/** Requests Chrome makes for itself, not for the page (its Sec-Fetch-Dest). The favicon is an "image" like any other, so it goes by name. */
const CHROMES_OWN = new Set(['manifest', 'report', 'webidentity']);
/** What a page shows rather than runs. */
const PAGE_MEDIA = new Set(['image', 'font', 'audio', 'video', 'track']);

export async function openPageSession(
  dir: string,
  opts: { bin?: string; limitMs: number; limitMessage: string; signal?: AbortSignal; onSpawn?: (pid: number, profile?: string) => void },
): Promise<PageSession> {
  if (opts.signal?.aborted) throw new Error('Stopped');
  const served: string[] = [];
  const media: string[] = [];
  const site = await startSiteServer(dir, {
    isolate: true,
    onServe: (f, { dest }) => {
      if (CHROMES_OWN.has(dest) || /(?:^|\/)favicon\.ico$/i.test(f)) return;
      const list = PAGE_MEDIA.has(dest) ? media : served;
      if (!list.includes(f) && list.length < 200) list.push(f);
    },
  });
  // Starting Chrome has its own, longer allowance: a cold start on a busy machine is slow, and
  // that is not the page's fault.
  const chrome = await launchChrome({ bin: opts.bin, onSpawn: opts.onSpawn, signal: opts.signal }).catch(async (err) => {
    await site.close();
    throw err;
  });
  const { page } = chrome;
  const errors: string[] = [];
  const blocked: string[] = [];
  const note = (list: string[], text: string) => {
    const t = text.replace(/\s+/g, ' ').trim().slice(0, 300);
    if (t && !list.includes(t) && list.length < 30) list.push(t);
  };
  const origin = site.origin.replace(/\/$/, '');
  let ended: string | null = null;
  const end = (why: string) => {
    ended ??= why;
    void chrome.close();
  };
  const overall = setTimeout(() => end(opts.limitMessage), opts.limitMs);
  const onAbort = () => end('Stopped');
  opts.signal?.addEventListener('abort', onAbort, { once: true });
  if (opts.signal?.aborted) onAbort(); // stopped while Chrome was starting
  let crashedWith: (why: string) => void = () => undefined;
  const crashed = new Promise<string>((res) => (crashedWith = res));
  let closed = false;
  let browser: CdpPage | null = null;
  const close = async () => {
    if (closed) return;
    closed = true;
    browser?.close();
    clearTimeout(overall);
    opts.signal?.removeEventListener('abort', onAbort);
    await chrome.close();
    await site.close();
  };
  try {
    // alert(), confirm() and prompt() would hold the page until someone answers: answer them.
    page.on('Page.javascriptDialogOpening', (p) => {
      note(errors, `The page opened a ${p.type ?? 'dialog'} box: ${String(p.message ?? '').slice(0, 120)}`);
      void page.send('Page.handleJavaScriptDialog', { accept: true }).catch(() => undefined);
    });
    page.on('Runtime.consoleAPICalled', (p) => {
      if (p.type !== 'error' && p.type !== 'assert') return;
      note(errors, `console.error: ${(p.args ?? []).map((a: any) => a.value ?? a.description ?? '').join(' ')}`);
    });
    page.on('Runtime.exceptionThrown', (p) => {
      const d = p.exceptionDetails ?? {};
      note(errors, `Uncaught: ${d.exception?.description?.split('\n')[0] ?? d.text ?? 'error'}${d.url ? ` (${d.url.replace(origin, '')}:${(d.lineNumber ?? 0) + 1})` : ''}`);
    });
    page.on('Log.entryAdded', (p) => {
      const e = p.entry ?? {};
      if (e.level !== 'error') return;
      // A connection the page's CSP refused (another local port): a blocked request, not a bug.
      const refused = /Content Security Policy/.test(e.text ?? '') ? /(?:https?|wss?):\/\/[^\s'"]+/.exec(e.text ?? '') : null;
      if (refused && !refused[0].startsWith(`${origin}/`) && refused[0] !== origin) return note(blocked, refused[0].slice(0, 200));
      if (e.url && !e.url.startsWith(origin)) return; // reported as blocked instead
      if (e.url && /\/favicon\.ico$/.test(e.url)) return; // the browser asks for it on its own
      note(errors, `${e.text}${e.url ? ` (${e.url.replace(origin, '')})` : ''}`);
    });
    page.on('Inspector.targetCrashed', () => crashedWith('the page crashed'));
    // Every request passes through here: the page's own files go on, anything else is failed.
    page.on('Fetch.requestPaused', (p) => {
      const url: string = p.request?.url ?? '';
      if (url === origin || url.startsWith(`${origin}/`)) {
        void page.send('Fetch.continueRequest', { requestId: p.requestId }).catch(() => undefined);
      } else {
        if (!url.startsWith('data:') && !url.startsWith('blob:')) note(blocked, url.slice(0, 200));
        void page.send('Fetch.failRequest', { requestId: p.requestId, errorReason: 'BlockedByClient' }).catch(() => undefined);
      }
    });
    await page.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
    await page.send('Runtime.enable');
    await page.send('Log.enable');
    await page.send('Page.enable');
    await page.send('Inspector.enable').catch(() => undefined);
    // Nothing a page downloads may land on the computer (the default is the person's Downloads).
    await page.send('Page.setDownloadBehavior', { behavior: 'deny' });
    // A popup or new tab (window.open, target=_blank) is a new page the request filter above
    // never sees. Every new target is held before it loads anything and closed, unless it is
    // the page itself. Without the browser session there is no safe check: stop. Over the pipe
    // the browser session is a view on the page's own connection; closing it leaves the page's.
    const mainTarget = (await page.send<{ targetInfo: { targetId: string } }>('Target.getTargetInfo')).targetInfo.targetId;
    browser = await chrome.browser();
    browser.on('Target.attachedToTarget', (p) => {
      const id = p.targetInfo?.targetId;
      if (id && id !== mainTarget) void browser!.send('Target.closeTarget', { targetId: id }).catch(() => undefined);
    });
    await browser.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
  } catch (err) {
    await close();
    throw ended ? new Error(ended) : err;
  }
  return { page, origin, errors, blocked, served, media, ended: () => ended, end, crashed, close };
}

export async function checkPage(
  dir: string,
  entry: string,
  opts: { bin?: string; timeoutMs?: number; shotsDir?: string; shotsPrefix?: string; signal?: AbortSignal; onSpawn?: (pid: number, profile?: string) => void } = {},
): Promise<PageCheck> {
  const limit = opts.timeoutMs ?? 45_000;
  const session = await openPageSession(dir, {
    bin: opts.bin,
    limitMs: limit,
    limitMessage: `the page did not finish within ${Math.round(limit / 1000)}s`,
    signal: opts.signal,
    onSpawn: opts.onSpawn,
  });
  const { page, origin, errors, blocked } = session;
  try {
    const views: PageView[] = [];
    let survey: any = null;
    for (const v of VIEWS) {
      await page.send('Emulation.setDeviceMetricsOverride', { width: v.width, height: v.height, deviceScaleFactor: 1, mobile: v.mobile });
      await page.send('Emulation.setTouchEmulationEnabled', { enabled: v.mobile });
      const loaded = new Promise<void>((res) => page.on('Page.loadEventFired', () => res()));
      await page.send('Page.navigate', { url: `${origin}/${entry.split('/').map(encodeURIComponent).join('/')}` });
      await Promise.race([loaded, sleep(10_000)]);
      await sleep(600); // let scripts that run after load draw the page
      const s = await page.eval<any>(SURVEY);
      if (!survey) survey = s;
      let screenshot: string | null = null;
      if (opts.shotsDir) {
        const shot = await page.send<{ data: string }>('Page.captureScreenshot', { format: 'png' });
        mkdirSync(opts.shotsDir, { recursive: true });
        const name = `${v.name}.png`;
        // A new file only (wx), never through a link someone left there.
        writeFileSync(join(opts.shotsDir, name), Buffer.from(shot.data, 'base64'), { flag: 'wx' });
        screenshot = opts.shotsPrefix ? `${opts.shotsPrefix}${name}` : join(opts.shotsDir, name);
      }
      views.push({ name: v.name, width: v.width, height: v.height, overflowX: !!s.overflowX, smallTargets: v.mobile ? Number(s.smallTargets) || 0 : 0, noViewportMeta: v.mobile && !s.viewportMeta, screenshot });
    }
    return {
      entry,
      title: String(survey?.title ?? ''),
      text: String(survey?.text ?? ''),
      headings: survey?.headings ?? [],
      controls: survey?.controls ?? [],
      imageProblems: survey?.imageProblems ?? [],
      errors,
      blocked,
      views,
    };
  } catch (err) {
    const why = session.ended();
    throw why ? new Error(why) : err;
  } finally {
    await session.close();
  }
}

/** The page check as a section of a reviewer's briefing. */
export function formatPageCheck(c: PageCheck): string {
  const out: string[] = [
    `## Orchez opened ${c.entry} for you`,
    'Orchez served the project folder on this computer and opened the page in its own headless Chrome, at a desktop size (1280x800) and a phone size (390x844). It loaded the page and clicked nothing yet (see "interact" to have it try the page). The internet was blocked.',
    '',
    `Title: ${c.title || '(none)'}`,
  ];
  out.push(`Errors in the console: ${c.errors.length ? '' : 'none'}`);
  for (const e of c.errors) out.push(`- ${e}`);
  if (c.blocked.length) {
    out.push('Requests to other sites that were blocked (the finished page should not need the internet unless the job says so):');
    for (const b of c.blocked) out.push(`- ${b}`);
  }
  for (const v of c.views) {
    const bits = [v.overflowX ? 'the page is wider than the window and scrolls sideways' : 'no sideways scrolling'];
    if (v.noViewportMeta) bits.push('no <meta name="viewport"> tag, so a phone shows the desktop layout zoomed out');
    if (v.name === 'phone' && v.smallTargets) bits.push(`${v.smallTargets} control(s) smaller than 24 px`);
    out.push(`At ${v.name} size: ${bits.join('; ')}.${v.screenshot ? ` Screenshot: ${v.screenshot}` : ''}`);
  }
  if (c.headings.length) out.push('Headings:', ...c.headings.map((h) => `- ${h}`));
  out.push(c.controls.length ? 'Controls on the page:' : 'Controls on the page: none');
  for (const k of c.controls) out.push(`- ${k}`);
  for (const p of c.imageProblems) out.push(`- Image problem: ${p}`);
  out.push('Text on the page:', c.text ? `"""\n${c.text}\n"""` : '(the page shows no text)');
  if (c.views.some((v) => v.screenshot)) out.push('', 'Open the screenshots with your file tool to see the page.');
  return out.join('\n');
}
