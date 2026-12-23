import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkPage, findChrome, parseSteps, tryPage, type Step } from '../src/index.ts';

// Real pages in a real headless Chrome. Skipped where there is no Chrome.
const chrome = findChrome();
const skip = !chrome && 'no Chrome on this machine';
const PAGES = fileURLToPath(new URL('./fixtures/pages/', import.meta.url));

const steps = (raw: unknown): Step[] => {
  const r = parseSteps(raw);
  assert.ok(r.ok, r.ok ? '' : r.error);
  return r.steps;
};

/** A copy of a fixture page in its own folder, with a folder for the screenshots. */
function page(name: string) {
  const dir = mkdtempSync(join(tmpdir(), 'orchez-try-'));
  cpSync(join(PAGES, name), join(dir, 'site'), { recursive: true });
  return { site: join(dir, 'site'), shots: join(dir, 'shots'), done: () => rmSync(dir, { recursive: true, force: true }) };
}

const isJpeg = (file: string) => readFileSync(file).subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]));

test('a button that changes text, and typing into a field: every step passes, with a screenshot each', { skip }, async () => {
  const p = page('counter');
  try {
    const t = await tryPage(
      p.site,
      'index.html',
      steps([
        { expect: { selector: '#count', text: 'Count: 0' } },
        { click: { text: 'Add one' } },
        { click: '#add' },
        { expect: { selector: '#count', text: 'Count: 2' } },
        { type: 'Ada', into: '#name' },
        { expect: { selector: '#name', value: 'Ada' } },
        { waitFor: { text: 'Hello, Ada!' } },
        { expect: { selector: '#name', state: 'focused' } },
      ]),
      { bin: chrome!, shotsDir: p.shots },
    );
    assert.equal(t.outcome, 'passed', JSON.stringify(t.steps, null, 1));
    assert.equal(t.steps.length, 9); // opening the page, then the 8 steps
    assert.ok(t.steps.every((s) => s.ok));
    assert.equal(t.steps[0].label, 'Open index.html');
    assert.equal(t.steps[2].label, 'Click "Add one"');
    assert.deepEqual(readdirSync(p.shots).sort((a, b) => parseInt(a) - parseInt(b)), ['0.jpg', '1.jpg', '2.jpg', '3.jpg', '4.jpg', '5.jpg', '6.jpg', '7.jpg', '8.jpg']);
    assert.ok(isJpeg(join(p.shots, '4.jpg')));
    assert.equal(t.skipped, 0);
    assert.deepEqual(t.errors, []);
  } finally {
    p.done();
  }
});

test('a keyboard-driven grid: arrow keys move the cursor and Enter marks the cell', { skip }, async () => {
  const p = page('grid');
  try {
    const t = await tryPage(
      p.site,
      'index.html',
      steps([
        { expect: { selector: '#cell-0', state: 'checked' } },
        { expect: { selector: '#cell-5', text: '' } },
        { press: 'ArrowRight', times: 2 },
        { press: 'ArrowDown' },
        { expect: { selector: '#cell-5', state: 'focused' } },
        { expect: { selector: '.cell.cursor', state: 'visible' } },
        { press: 'Enter' },
        { expect: { selector: '#cell-5', text: 'X' } },
        { expect: { text: 'Marked cell 5' } },
        { expect: { selector: '#cell-4', text: '' } },
      ]),
      { bin: chrome!, shotsDir: p.shots },
    );
    assert.equal(t.outcome, 'passed', JSON.stringify(t.steps, null, 1));
    assert.equal(t.steps.at(-1)!.label, 'Expect #cell-4 to be empty');
    // a marked cell is not empty
    const marked = await tryPage(p.site, 'index.html', steps([{ press: 'Enter' }, { expect: { selector: '#cell-0', text: '' } }]), { bin: chrome! });
    assert.equal(marked.outcome, 'failed');
    assert.match(marked.steps[2].error!, /#cell-0 is not empty: it shows "X"/);
  } finally {
    p.done();
  }
});

test('a broken grid whose keys do nothing FAILS at the step that shows it, with that step’s screenshot', { skip }, async () => {
  const p = page('broken-grid');
  try {
    const t = await tryPage(
      p.site,
      'index.html',
      steps([{ press: 'ArrowRight', times: 2 }, { expect: { selector: '#cell-2', state: 'focused' } }, { press: 'Enter' }, { expect: { selector: '#cell-2', text: 'X' } }]),
      { bin: chrome!, shotsDir: p.shots },
    );
    assert.equal(t.outcome, 'failed');
    const failed = t.steps.find((s) => !s.ok)!;
    assert.equal(failed.n, 2);
    assert.match(failed.error!, /#cell-2 is not focused \(focus is on the page\)/);
    assert.equal(failed.shot, '2.jpg');
    assert.ok(existsSync(join(p.shots, '2.jpg')));
    assert.equal(t.skipped, 2, 'the steps after the failure are not tried');
  } finally {
    p.done();
  }
});

test('a step whose screenshot can’t be saved is not counted as passed', { skip }, async () => {
  const p = page('counter');
  try {
    // A file already at the step's screenshot name: screenshots are new files only.
    mkdirSync(p.shots, { recursive: true });
    writeFileSync(join(p.shots, '1.jpg'), 'taken');
    const t = await tryPage(p.site, 'index.html', steps([{ click: '#add' }, { click: '#add' }]), { bin: chrome!, shotsDir: p.shots });
    assert.equal(t.outcome, 'error', JSON.stringify(t));
    assert.equal(t.steps[0].ok, true);
    assert.equal(t.steps[1].ok, false);
    assert.ok(t.steps[1].error);
    assert.equal(t.steps.length, 2);
  } finally {
    p.done();
  }
});

test('an element that is not on the page fails the step; a selector the browser can’t read is the checker’s mistake', { skip }, async () => {
  const p = page('counter');
  try {
    const missing = await tryPage(p.site, 'index.html', steps([{ click: '#reset' }]), { bin: chrome!, shotsDir: p.shots });
    assert.equal(missing.outcome, 'failed');
    assert.match(missing.steps[1].error!, /#reset is not on the page/);
    // passes the light check in parseSteps, but Chrome can't parse it
    const bad = await tryPage(p.site, 'index.html', steps([{ click: 'button:has-text(Add)' }]), { bin: chrome! });
    assert.equal(bad.outcome, 'error');
    assert.match(bad.error!, /not a valid CSS selector/);
  } finally {
    p.done();
  }
});

test('a page that tries to leave its own address fails the step, and nothing is fetched from outside', { skip }, async () => {
  const p = page('leave');
  try {
    const out = await tryPage(p.site, 'index.html', steps([{ click: '#out' }]), { bin: chrome!, shotsDir: p.shots });
    assert.equal(out.outcome, 'failed', JSON.stringify(out.steps));
    assert.match(out.steps[1].error!, /left its own address/);
    assert.ok(out.blocked.some((b) => b.startsWith('https://example.com/')), out.blocked.join('\n'));
    // a link to a local file goes nowhere: Chrome won't leave http for file:
    const local = await tryPage(p.site, 'index.html', steps([{ click: '#local' }, { expect: { text: 'Somewhere else' } }]), { bin: chrome! });
    assert.ok(local.outcome === 'passed' || /left its own address/.test(local.steps[1]?.error ?? ''), JSON.stringify(local.steps));
  } finally {
    p.done();
  }
});

test('a page that hangs on a click fails in time, and Chrome is stopped', { skip }, async () => {
  const p = page('hang');
  let pid = 0;
  try {
    const started = Date.now();
    const t = await tryPage(p.site, 'index.html', steps([{ click: '#go' }, { expect: { text: 'never' } }]), {
      bin: chrome!,
      shotsDir: p.shots,
      stepMs: 1500,
      onSpawn: (x) => (pid = x),
    });
    assert.ok(Date.now() - started < 20_000, `took ${Date.now() - started} ms`);
    assert.equal(t.outcome, 'failed', JSON.stringify(t));
    assert.equal(t.steps[1].n, 1);
    assert.match(t.steps[1].error!, /stopped responding/);
    assert.equal(t.skipped, 1);
    assert.ok(pid > 0);
    assert.throws(() => process.kill(pid, 0), 'Chrome is gone');
  } finally {
    p.done();
  }
});

test('a first open that Chrome doesn’t start in time is tried once more, then is Chrome’s error, not the page’s', { skip }, async () => {
  const p = custom('<!doctype html><title>A</title><p>Ready</p>');
  /** Holds the first `stalls` Page.navigate calls forever, as a busy machine's Chrome might. */
  const stall = (stalls: number) => (s: { page: { send: (m: string, p?: Record<string, unknown>) => Promise<unknown> } }) => {
    const send = s.page.send.bind(s.page);
    let n = 0;
    s.page.send = (m: string, params?: Record<string, unknown>) => (m === 'Page.navigate' && n++ < stalls ? new Promise(() => {}) : send(m, params));
  };
  try {
    // The second open goes to real Chrome, which can take over a second to answer on a slow machine.
    const once = await tryPage(p.site, 'index.html', steps([{ expect: { text: 'Ready' } }]), { bin: chrome!, stepMs: 3000, onSession: stall(1) as never });
    assert.equal(once.outcome, 'passed', JSON.stringify(once));
    const twice = await tryPage(p.site, 'index.html', steps([{ expect: { text: 'Ready' } }]), { bin: chrome!, stepMs: 1000, onSession: stall(2) as never });
    assert.equal(twice.outcome, 'error', JSON.stringify(twice));
    assert.match(twice.error ?? '', /Chrome did not start opening index\.html/);
  } finally {
    p.done();
  }
});

test('a first open Chrome answers late, after Orchez asked again, still opens the page and tries it', { skip }, async () => {
  const p = custom('<!doctype html><title>A</title><button onclick="this.textContent = \'Pressed\'">Press</button>');
  // Chrome's own answer to the first open of a new Chrome can take over a second (up to 1.5 s
  // seen on Windows runners), so the step time leaves room for it, and the late answer is timed
  // from when Orchez asked again rather than from the first ask.
  const stepMs = 3000;
  /**
   * Sends the first Page.navigate to Chrome at once, but hands its answer back only `afterRetryMs`
   * after Orchez asked again (or when Chrome answers, if that is later), as a busy machine's
   * Chrome might. With `refused`, the second is refused the way Chrome refuses an open while
   * another is still under way (seen in a probe of the real thing).
   */
  const late = (afterRetryMs: number, refused: boolean) => (s: { page: { send: (m: string, p?: Record<string, unknown>) => Promise<unknown> } }) => {
    const send = s.page.send.bind(s.page);
    let n = 0;
    let retried = () => {};
    const retry = new Promise<void>((res) => (retried = res));
    s.page.send = (m: string, params?: Record<string, unknown>) => {
      if (m !== 'Page.navigate') return send(m, params);
      const k = n++;
      if (k === 0) {
        const after = retry.then(() => new Promise((res) => setTimeout(res, afterRetryMs)));
        return Promise.all([send(m, params), after]).then(([r]) => r);
      }
      if (k === 1) retried();
      return k === 1 && refused ? Promise.resolve({ frameId: 'x', errorText: 'net::ERR_ABORTED' }) : send(m, params);
    };
  };
  try {
    // The first answer comes while the second open is under way; after the second has had all
    // its time; and after the second was refused.
    for (const [afterRetryMs, refused] of [
      [300, false],
      [stepMs * 1.5, false],
      [300, true],
    ] as const) {
      const t = await tryPage(p.site, 'index.html', steps([{ click: { text: 'Press' } }, { expect: { text: 'Pressed' } }]), { bin: chrome!, stepMs, onSession: late(afterRetryMs, refused) as never });
      assert.equal(t.outcome, 'passed', `${afterRetryMs} ${refused}: ${JSON.stringify(t.steps)}`);
    }
  } finally {
    p.done();
  }
});

test('both opens refused after the first hung is Chrome, not the page: the try is an error', { skip }, async () => {
  const p = custom('<!doctype html><title>A</title><p>Ready</p>');
  // The first open hangs and is then refused too; the second is refused at once.
  const refuseBoth = (s: { page: { send: (m: string, p?: Record<string, unknown>) => Promise<unknown> } }) => {
    const send = s.page.send.bind(s.page);
    let n = 0;
    s.page.send = (m: string, params?: Record<string, unknown>) => {
      if (m !== 'Page.navigate') return send(m, params);
      const k = n++;
      const refused = { frameId: 'x', errorText: 'net::ERR_ABORTED' };
      return k === 0 ? new Promise((res) => setTimeout(() => res(refused), 1300)) : Promise.resolve(refused);
    };
  };
  try {
    const t = await tryPage(p.site, 'index.html', steps([{ expect: { text: 'Ready' } }]), { bin: chrome!, stepMs: 1000, onSession: refuseBoth as never });
    assert.equal(t.outcome, 'error', JSON.stringify(t));
    assert.match(t.error ?? '', /not the page's fault/);
  } finally {
    p.done();
  }
});

test('a page that moves on to another page while it loads opens the page it ends on', { skip }, async () => {
  const game = '<!doctype html><title>Game</title><button onclick="this.textContent = \'Pressed\'">Press</button>';
  for (const [name, head] of [
    ['location.replace', '<script>location.replace("game.html")</script>'],
    ['location.href', '<script>location.href = "game.html"</script>'],
    ['a meta refresh', '<meta http-equiv="refresh" content="0; url=game.html">'],
  ] as const) {
    const p = custom(`<!doctype html><html><head>${head}<title>Start</title></head><body><p>Loading</p></body></html>`, { 'game.html': game });
    try {
      const t = await tryPage(p.site, 'index.html', steps([{ click: { text: 'Press' } }, { expect: { text: 'Pressed' } }]), { bin: chrome!, stepMs: 4000 });
      assert.equal(t.outcome, 'passed', `${name}: ${JSON.stringify(t.steps)}`);
    } finally {
      p.done();
    }
  }
});

test('a page that only moves within itself while it loads (a #hash router, javascript:) opens at once', { skip }, async () => {
  for (const [name, head, body] of [
    ['a hash router', '<script>if (!location.hash) location.hash = "#/home"</script>', ''],
    ['location.replace to a #hash', '<script>location.replace("#/")</script>', ''],
    ['location.hash in the head', '<script>location.hash = "#top"</script>', ''],
    ['a #hash set on load', '<script>onload = () => (location.hash = "x")</script>', ''],
    ['a #hash link clicked at load', '', '<a id="go" href="#x">x</a><script>document.getElementById("go").click()</script>'],
    ['a javascript: URL', '<script>location.href = "javascript:void(0)"</script>', ''],
    ['pushState and replaceState', '<script>history.pushState({}, "", "#a"); history.replaceState({}, "", "#b")</script>', ''],
  ] as const) {
    const p = custom(`<!doctype html><html><head>${head}<title>A</title></head><body><p>Ready</p>${body}</body></html>`);
    try {
      const t = await tryPage(p.site, 'index.html', steps([{ expect: { text: 'Ready' } }]), { bin: chrome!, stepMs: 4000 });
      assert.equal(t.outcome, 'passed', `${name}: ${JSON.stringify(t.steps)}`);
    } finally {
      p.done();
    }
  }
});

test('a page whose script hangs while it loads still fails, as the page’s fault', { skip }, async () => {
  const p = custom('<!doctype html><title>A</title><p>Ready</p><script>for (;;) {}</script>');
  try {
    // Room for real Chrome to answer the open itself, so only the hanging script can run out of time.
    const t = await tryPage(p.site, 'index.html', steps([{ expect: { text: 'Ready' } }]), { bin: chrome!, stepMs: 3000 });
    assert.equal(t.outcome, 'failed', JSON.stringify(t));
    assert.match(t.steps[0].error ?? '', /stopped responding|did not finish/);
  } finally {
    p.done();
  }
});

test('the whole try has a time limit', { skip }, async () => {
  const p = page('counter');
  try {
    const t = await tryPage(p.site, 'index.html', steps([{ waitFor: { text: 'never', timeoutMs: 10_000 } }]), { bin: chrome!, totalMs: 4000 });
    // Running out of time in all is the length of the step list, not a fault of the page.
    assert.equal(t.outcome, 'error', JSON.stringify(t));
    assert.match(t.error!, /longer than 4 s in all/);
    assert.match(t.steps.at(-1)!.error!, /longer than 4 s in all/);
  } finally {
    p.done();
  }
});

test('when Chrome itself dies, the try is an error, not a failure of the page', { skip }, async () => {
  const p = page('grid');
  let pid = 0;
  try {
    const t = await tryPage(p.site, 'index.html', steps([{ waitFor: { text: 'never', timeoutMs: 8000 } }]), {
      bin: chrome!,
      onSpawn: (x) => (pid = x),
      // Killed once it is up and trying the page, not while it is still starting on a busy machine.
      onSession: () =>
        setTimeout(() => {
          try {
            process.kill(-pid, 'SIGKILL');
          } catch {
            process.kill(pid, 'SIGKILL');
          }
        }, 1500),
    });
    assert.ok(pid > 0);
    assert.equal(t.outcome, 'error', JSON.stringify(t));
    assert.match(t.error!, /Chrome stopped/);
  } finally {
    p.done();
  }
});

test('Chrome that does not start is an error too', async () => {
  const p = page('counter');
  try {
    const t = await tryPage(p.site, 'index.html', steps([{ click: '#add' }]), { bin: '/nonexistent/chrome' });
    assert.equal(t.outcome, 'error');
    assert.match(t.error!, /could not start Chrome/);
    assert.equal(t.skipped, 1);
  } finally {
    p.done();
  }
});

test('a stopped turn stops the try', { skip }, async () => {
  const p = page('counter');
  try {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 2500);
    let pid = 0;
    let profile = '';
    await assert.rejects(
      tryPage(p.site, 'index.html', steps([{ waitFor: { text: 'never', timeoutMs: 10_000 } }]), {
        bin: chrome!,
        signal: ac.signal,
        onSpawn: (x, dir) => {
          pid = x;
          profile = dir ?? '';
        },
      }),
      /Stopped/,
    );
    // Chrome and its throwaway profile are gone
    assert.ok(pid > 0 && profile, 'Chrome started with its own profile');
    assert.throws(() => process.kill(pid, 0), 'Chrome is gone');
    assert.ok(!existsSync(profile), `${profile} was removed`);
  } finally {
    p.done();
  }
});

/** A folder with one page in it. */
function custom(html: string, extra: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'orchez-try-'));
  mkdirSync(join(dir, 'site'));
  writeFileSync(join(dir, 'site', 'index.html'), html);
  for (const [f, body] of Object.entries(extra)) writeFileSync(join(dir, 'site', f), body);
  return { site: join(dir, 'site'), done: () => rmSync(dir, { recursive: true, force: true }) };
}

test('a plain string passes when it is on the page as an element or as text, and a selector Chrome can’t read is text', { skip }, async () => {
  const p = custom('<!doctype html><title>A</title><canvas width="20" height="20"></canvas><table><tr><td>1</td></tr></table><svg width="10" height="10"></svg><ul><li>a</li></ul><p>#winning, saved to notes.txt with Vue.js; e.g. 5 from the U.S.A.; [x] Done; example.com is up</p>');
  try {
    const plain = ['canvas', 'table', 'svg', 'ul li', '#winning', 'notes.txt', 'Vue.js', 'e.g. 5', 'U.S.A.', '[x] Done', 'example.com is up'];
    const t = await tryPage(p.site, 'index.html', steps(plain.map((expect) => ({ expect }))), { bin: chrome! });
    assert.equal(t.outcome, 'passed', JSON.stringify(t.steps, null, 1));
    // neither: the step fails, and says it looked for both
    const missing = await tryPage(p.site, 'index.html', steps([{ expect: '#reset' }]), { bin: chrome! });
    assert.equal(missing.outcome, 'failed');
    assert.match(missing.steps[1].error!, /"#reset" is not on the page, as an element or as text/);
    const odd = await tryPage(p.site, 'index.html', steps([{ expect: 'e.g. 6' }]), { bin: chrome! });
    assert.equal(odd.outcome, 'failed');
    assert.match(odd.steps[1].error!, /"e\.g\. 6" is not on the page/);
  } finally {
    p.done();
  }
});

test('a plain string read as a tag or text matches whole words, and CSS with punctuation is tried as a selector', { skip }, async () => {
  const p = custom('<!doctype html><title>A</title><p>Timetable and Information, see notes.txt</p><div><span class="card">c</span></div><button disabled>Go</button>');
  try {
    const good = await tryPage(p.site, 'index.html', steps([{ expect: 'div > .card' }, { expect: 'button:disabled' }, { expect: 'Timetable' }, { expect: 'notes.txt' }]), { bin: chrome! });
    assert.equal(good.outcome, 'passed', JSON.stringify(good.steps));
    // which side matched is kept, for what counts as tested
    assert.deepEqual(good.steps.map((s) => s.matched ?? null), [null, 'element', 'element', null, 'text']);
    for (const word of ['table', 'form']) {
      const t = await tryPage(p.site, 'index.html', steps([{ expect: word }]), { bin: chrome! });
      assert.equal(t.outcome, 'failed', `${word}: ${JSON.stringify(t.steps)}`);
    }
  } finally {
    p.done();
  }
});

test('a try lists the files the page really loaded: modules and fetched data, not the pages it links to', { skip }, async () => {
  const p = custom('<!doctype html><title>A</title><a href="about.html">About</a><p id="out">wait</p><script type="module" src="main.js"></script>', {
    'main.js': "import { word } from './lib.js'; fetch('data.json').then((r) => r.json()).then((d) => { document.getElementById('out').textContent = word + ' ' + d.n; });",
    'lib.js': "export const word = 'loaded';",
    'data.json': '{"n": 3}',
    'about.html': '<p>About</p>',
  });
  try {
    const t = await tryPage(p.site, 'index.html', steps([{ waitFor: { text: 'loaded 3' } }]), { bin: chrome! });
    assert.equal(t.outcome, 'passed', JSON.stringify(t.steps));
    assert.deepEqual([...(t.served ?? [])].sort(), ['data.json', 'index.html', 'lib.js', 'main.js']);
  } finally {
    p.done();
  }
});

test('the files a try lists are the ones the page asked for: not the icon Chrome fetches by itself, and missing ones too', { skip }, async () => {
  const p = custom('<!doctype html><title>A</title><link rel="icon" href="icon.png"><img src="logo.png"><p id="out">wait</p><script src="app.js"></script><script src="gone.js"></script>', {
    'app.js': "document.getElementById('out').textContent = 'ready';",
    'favicon.ico': 'x',
    'icon.png': 'x',
    'logo.png': 'x',
  });
  try {
    const t = await tryPage(p.site, 'index.html', steps([{ waitFor: { text: 'ready' } }]), { bin: chrome! });
    assert.equal(t.outcome, 'passed', JSON.stringify(t.steps));
    // gone.js was asked for and is missing: git can still say who removed it
    assert.deepEqual([...(t.served ?? [])].sort(), ['app.js', 'gone.js', 'index.html']);
    // an image the page shows is kept apart; the favicon and the page's icon are not the page's doing
    assert.deepEqual([...(t.media ?? [])].sort(), ['logo.png']);
  } finally {
    p.done();
  }
});

test('a click that opens a new window or tab reaches nothing, not even another local port', { skip }, async () => {
  const hits: string[] = [];
  const other = createServer((req, res) => {
    hits.push(req.url ?? '');
    res.end('<script>fetch("/js-ran")</script>');
  });
  await new Promise<void>((r) => other.listen(0, '127.0.0.1', r));
  const port = (other.address() as AddressInfo).port;
  const p = custom(`<button id="go" onclick="window.open('http://127.0.0.1:${port}/popup')">Go</button><a id="lnk" target="_blank" href="http://127.0.0.1:${port}/anchor">Out</a><a id="lnk2" target="_blank" href="http://localhost:${port}/anchor2">Out 2</a>`);
  try {
    await tryPage(p.site, 'index.html', steps([{ click: '#go' }, { click: '#lnk' }, { click: '#lnk2' }, { expect: { text: 'Go' } }]), { bin: chrome! });
    await new Promise((r) => setTimeout(r, 500));
    assert.deepEqual(hits, []);
  } finally {
    other.close();
    p.done();
  }
});

test('a page can’t download files to the computer', { skip }, async () => {
  const before = new Set(existsSync(join(process.env.HOME ?? '', 'Downloads')) ? readdirSync(join(process.env.HOME!, 'Downloads')) : []);
  const name = `orchez-test-${Date.now()}`;
  const p = custom(
    `<a id="a" download="${name}-a.command" href="data:text/plain,echo hi">A</a><a id="b" href="${name}-b.bin">B</a><script>const l = document.createElement('a'); l.href = 'data:text/plain,x'; l.download = '${name}-c.txt'; document.body.append(l); l.click();</script>`,
    { [`${name}-b.bin`]: 'payload' },
  );
  const downloads = join(process.env.HOME ?? '', 'Downloads');
  try {
    await tryPage(p.site, 'index.html', steps([{ click: '#a' }, { click: '#b' }]), { bin: chrome! });
    await checkPage(p.site, 'index.html', { bin: chrome! });
    await new Promise((r) => setTimeout(r, 800));
    const after = existsSync(downloads) ? readdirSync(downloads) : [];
    const landed = after.filter((f) => f.startsWith(name) && !before.has(f));
    for (const f of landed) rmSync(join(downloads, f), { force: true });
    assert.deepEqual(landed, []);
  } finally {
    p.done();
  }
});

test('a click that moves to another page of the folder after a moment is followed, not blamed on Chrome', { skip }, async () => {
  const p = custom(`<button id="go" onclick="setTimeout(() => location.href = 'about.html', 30)">About</button>`, { 'about.html': '<h1>About page</h1>' });
  try {
    const t = await tryPage(p.site, 'index.html', steps([{ click: '#go' }, { expect: { text: 'About page' } }]), { bin: chrome! });
    assert.equal(t.outcome, 'passed', JSON.stringify(t));
  } finally {
    p.done();
  }
});

test('a click by text prefers the exact label over one that only contains it', { skip }, async () => {
  const p = page('labels');
  try {
    const t = await tryPage(
      p.site,
      'index.html',
      steps([{ click: { text: 'Play' } }, { expect: { selector: '#out', text: 'Playing' } }, { click: { text: 'again' } }, { expect: { selector: '#out', text: 'Again' } }]),
      { bin: chrome!, shotsDir: p.shots },
    );
    assert.equal(t.outcome, 'passed', JSON.stringify(t.steps, null, 1));
  } finally {
    p.done();
  }
});

test('"hidden" needs the element on the page; "absent" is for something that should be gone', { skip }, async () => {
  const p = page('labels');
  try {
    const run = (s: unknown[]) => tryPage(p.site, 'index.html', steps(s), { bin: chrome! });
    assert.equal((await run([{ expect: { selector: '#tip', state: 'hidden' } }, { expect: { selector: '#nothing', state: 'absent' } }])).outcome, 'passed');
    // a typo or a removed element must not pass as "hidden"
    const missing = await run([{ expect: { selector: '#nothing', state: 'hidden' } }]);
    assert.equal(missing.outcome, 'failed');
    assert.match(missing.steps[1].error!, /#nothing is not on the page \(use "absent"/);
    const there = await run([{ expect: { selector: '#tip', state: 'absent' } }]);
    assert.equal(there.outcome, 'failed');
    assert.match(there.steps[1].error!, /#tip is on the page/);
  } finally {
    p.done();
  }
});

test('opening the same page at another #hash stays on the page, without waiting for a load', { skip }, async () => {
  const p = page('counter');
  try {
    const started = Date.now();
    const t = await tryPage(p.site, 'index.html', steps([{ click: '#add' }, { open: 'index.html#name' }, { expect: { selector: '#count', text: 'Count: 1' } }]), { bin: chrome! });
    assert.equal(t.outcome, 'passed', JSON.stringify(t.steps));
    assert.ok(Date.now() - started < 9000, `took ${Date.now() - started} ms`);
  } finally {
    p.done();
  }
});

test('waiting on the page asks for its isolated world once per page, not on every poll', { skip }, async () => {
  const p = custom('<!doctype html><title>Wait</title><p id="msg"></p><a href="b.html">Next</a><script>setTimeout(() => { document.getElementById("msg").textContent = "Ready"; }, 1500);</script>', {
    'b.html': '<!doctype html><title>B</title><p>Second page</p>',
  });
  let asked = 0;
  try {
    const t = await tryPage(p.site, 'index.html', steps([{ waitFor: { text: 'Ready' } }, { click: { text: 'Next' } }, { waitFor: { text: 'Second page' } }, { expect: { text: 'Second page' } }]), {
      bin: chrome!,
      onSession: (s) => {
        const send = s.page.send.bind(s.page);
        s.page.send = ((method: string, params?: Record<string, unknown>) => {
          if (method === 'Page.createIsolatedWorld') asked++;
          return send(method, params);
        }) as typeof s.page.send;
      },
    });
    assert.equal(t.outcome, 'passed', JSON.stringify(t.steps));
    // index.html, then b.html: about once each, not once per poll (15 or more in 1.5 s)
    assert.ok(asked >= 2 && asked <= 4, `asked ${asked} times`);
  } finally {
    p.done();
  }
});

test('an "open" of a file Chrome would download stops at once, as the checker’s mistake, not the page’s', { skip }, async () => {
  // A file Chrome would download: the navigation ends with an error and the page stays.
  const p = custom('<!doctype html><title>A</title><p>A</p>', { 'data.bin': 'payload', 'scores.csv': 'name,score\nAda,3\n' });
  try {
    const started = Date.now();
    const t = await tryPage(p.site, 'index.html', steps([{ open: 'data.bin' }, { expect: { text: 'A' } }]), { bin: chrome! });
    assert.ok(Date.now() - started < 9000, `took ${Date.now() - started} ms`);
    // nothing is wrong with the page: the try is an error, and sends nothing back
    assert.equal(t.outcome, 'error', JSON.stringify(t.steps));
    assert.match(t.error ?? '', /could not open data\.bin/);
    assert.match(t.steps[1].error ?? '', /could not open data\.bin/);
    assert.doesNotMatch(t.steps[1].error ?? '', /stopped responding/);
    const csv = await tryPage(p.site, 'index.html', steps([{ open: 'scores.csv' }]), { bin: chrome! });
    assert.equal(csv.outcome, 'error', JSON.stringify(csv.steps));
  } finally {
    p.done();
  }
});
