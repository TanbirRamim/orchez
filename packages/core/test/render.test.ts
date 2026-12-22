import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { createSocket } from 'node:dgram';
import { spawnSync } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { checkPage, findChrome, formatPageCheck } from '../src/index.ts';
import { devToolsPorts, launchChrome } from '../src/chrome.ts';

// Opens a real page in a real headless Chrome. Skipped where there is no Chrome (CI runners
// on Linux have one; set ORCHEZ_CHROME to point at another).
const chrome = findChrome();

test('Orchez opens a page in headless Chrome: errors, blocked requests, text, controls and layout', { skip: !chrome && 'no Chrome on this machine' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchez-page-'));
  try {
    writeFileSync(
      join(dir, 'index.html'),
      `<!doctype html><html><head><title>Counter</title>
<script src="https://cdn.example.com/lib.js"></script>
<link rel="stylesheet" href="style.css"></head>
<body><h1>Counter</h1><label for="n">Start at</label><input id="n" type="number">
<button id="b">Add one</button><p id="out">0</p><img src="missing.png">
<div style="width:2000px">wide</div>
<script src="app.js"></script></body></html>`,
    );
    writeFileSync(join(dir, 'style.css'), 'body{font:16px sans-serif}');
    writeFileSync(join(dir, 'app.js'), `fetch('http://127.0.0.1:4317/api/runs').catch(()=>{}); console.error('oops'); undefinedFn();`);
    const shots = join(dir, '.orchez');
    const c = await checkPage(dir, 'index.html', { bin: chrome!, shotsDir: shots, shotsPrefix: '.orchez/' });
    assert.equal(c.title, 'Counter');
    assert.ok(c.headings.includes('h1: Counter'));
    assert.ok(c.controls.includes('button "Add one"'), c.controls.join(', '));
    assert.ok(c.controls.includes('number input "Start at"'), c.controls.join(', '));
    assert.ok(c.errors.some((e) => /console\.error: oops/.test(e)), c.errors.join('\n'));
    assert.ok(c.errors.some((e) => /undefinedFn/.test(e)), c.errors.join('\n'));
    assert.ok(c.errors.some((e) => /missing\.png/.test(e)), c.errors.join('\n'));
    // nothing leaves the page's own folder: not the internet, not the Orchez API
    assert.ok(c.blocked.some((b) => b.startsWith('https://cdn.example.com/')), c.blocked.join('\n'));
    assert.ok(c.blocked.some((b) => b.startsWith('http://127.0.0.1:4317/')), c.blocked.join('\n'));
    assert.ok(!c.errors.some((e) => /Content Security Policy/.test(e)), 'a refused connection is a blocked request, not a page error');
    assert.deepEqual(
      c.views.map((v) => [v.name, v.overflowX, v.noViewportMeta]),
      [
        ['desktop', true, false],
        ['phone', true, true],
      ],
    );
    assert.ok(existsSync(join(shots, 'desktop.png')) && existsSync(join(shots, 'phone.png')));
    const text = formatPageCheck(c);
    assert.match(text, /## Orchez opened index.html for you/);
    assert.match(text, /Screenshot: \.orchez\/phone\.png/);
    assert.match(text, /The internet was blocked/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a checked page can reach nothing but its own files: not from the page, a worker, a shared or service worker, a font, a frame or WebRTC', { skip: !chrome && 'no Chrome on this machine' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchez-page-'));
  // Something else listening on this computer, like the Orchez app or another run's page.
  const hits: string[] = [];
  const other = createServer((req, res) => {
    hits.push(`http ${req.url}`);
    res.end('hi');
  });
  other.on('upgrade', (req, socket) => {
    hits.push(`websocket ${req.url}`);
    socket.destroy();
  });
  await new Promise<void>((r) => other.listen(0, '127.0.0.1', r));
  const port = (other.address() as AddressInfo).port;
  const udp = createSocket('udp4');
  udp.on('message', () => hits.push('udp'));
  await new Promise<void>((r) => udp.bind(0, '127.0.0.1', r));
  const udpPort = udp.address().port;
  try {
    writeFileSync(
      join(dir, 'index.html'),
      `<!doctype html><title>Leak</title><script>
const at = 'ws://127.0.0.1:${port}';
try { new WebSocket(at + '/page'); } catch (e) {}
new Worker(URL.createObjectURL(new Blob(["try { new WebSocket('" + at + "/worker') } catch (e) {} fetch('http://127.0.0.1:${port}/worker-fetch').catch(() => {})"])));
navigator.serviceWorker?.register('sw.js').catch(() => {});
try { new SharedWorker('shared.js'); } catch (e) {}
new FontFace('f', 'url(http://127.0.0.1:${port}/page-font)').load().catch(() => {});
document.documentElement.insertAdjacentHTML('beforeend', '<iframe src="http://127.0.0.1:${port}/frame"></iframe><img src="http://127.0.0.1:${port}/img">');
try {
  const pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:127.0.0.1:${udpPort}' }, { urls: 'stun:stun.example.com:3478' }] });
  pc.createDataChannel('x');
  pc.createOffer().then((o) => pc.setLocalDescription(o));
} catch (e) {}
</script>`,
    );
    writeFileSync(
      join(dir, 'sw.js'),
      `try { importScripts('http://127.0.0.1:${port}/sw-import.js'); } catch (e) {}
self.addEventListener('install', (e) => e.waitUntil(fetch('http://127.0.0.1:${port}/sw-fetch').catch(() => {})));`,
    );
    writeFileSync(
      join(dir, 'shared.js'),
      `try { importScripts('http://127.0.0.1:${port}/shared-import.js'); } catch (e) {}
new FontFace('y', 'url(http://127.0.0.1:${port}/shared-font)').load().catch(() => {});
fetch('http://127.0.0.1:${port}/shared-fetch').catch(() => {});
try { new WebSocket('ws://127.0.0.1:${port}/shared'); } catch (e) {}`,
    );
    const c = await checkPage(dir, 'index.html', { bin: chrome! });
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(c.title, 'Leak');
    assert.deepEqual(hits, [], 'the page reached another server on this computer');
  } finally {
    other.close();
    udp.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('alert() is answered, a slow page says it was too slow, and a stopped check closes Chrome', { skip: !chrome && 'no Chrome on this machine' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchez-page-'));
  try {
    writeFileSync(join(dir, 'index.html'), `<!doctype html><title>Hello</title><script>alert('Welcome!'); confirm('Sure?');</script><h1>Hi</h1>`);
    const started = Date.now();
    const c = await checkPage(dir, 'index.html', { bin: chrome! });
    assert.ok(Date.now() - started < 30_000, 'the dialog did not hold the page');
    assert.ok(c.headings.includes('h1: Hi'));
    assert.ok(c.errors.some((e) => /alert box: Welcome!/.test(e)), c.errors.join('\n'));

    // A page that never stops loading: the error says so, rather than "connection closed".
    writeFileSync(join(dir, 'slow.html'), `<!doctype html><title>Slow</title><script>while (true) {}</script>`);
    await assert.rejects(checkPage(dir, 'slow.html', { bin: chrome!, timeoutMs: 4000 }), /did not finish within 4s/);

    // Stopping the turn closes Chrome, and the pid was handed over to be recorded.
    const ac = new AbortController();
    let pid = 0;
    const p = checkPage(dir, 'slow.html', { bin: chrome!, signal: ac.signal, onSpawn: (n) => (pid = n) });
    while (!pid) await new Promise((r) => setTimeout(r, 20));
    setTimeout(() => ac.abort(), 300);
    await assert.rejects(p, /^Error: Stopped$/);
    assert.throws(() => process.kill(pid, 0), 'Chrome is gone');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Orchez talks to its Chrome over a pipe: no DevTools port a test could find and drive, even one started later', { skip: (!chrome || process.platform === 'win32') && 'no Chrome on this machine, or Windows (a port there, and no Orchez test sandbox)' }, async () => {
  let pid = 0;
  const c = await launchChrome({ bin: chrome!, onSpawn: (n) => (pid = n) });
  try {
    assert.deepEqual(devToolsPorts(), []);
    // The browser process listens on no TCP port at all.
    const lsof = spawnSync('lsof', ['-a', '-p', String(pid), '-iTCP', '-sTCP:LISTEN', '-Fn'], { encoding: 'utf8' });
    assert.ok(lsof.status !== null && !lsof.error, `lsof could not run: ${lsof.error?.message}`);
    assert.equal(lsof.stdout.trim(), '', `Chrome listens on: ${lsof.stdout}`);
    // ...and the page still works over the pipe.
    assert.equal(await c.page.eval('1 + 1'), 2);
  } finally {
    await c.close();
  }
});

test('on Windows, while Orchez drives a Chrome its DevTools port is known', { skip: (!chrome || process.platform !== 'win32') && 'Windows only' }, async () => {
  const before = devToolsPorts();
  const c = await launchChrome({ bin: chrome! });
  try {
    const open = devToolsPorts().filter((p) => !before.includes(p));
    assert.equal(open.length, 1);
    assert.ok(open[0] > 0);
  } finally {
    await c.close();
  }
  assert.deepEqual(devToolsPorts(), before);
});

test('messages from Chrome over the pipe are split at each NUL, and a large one costs its size, not its square', async () => {
  const { nulFramer } = await import('../src/chrome.ts');
  const got: string[] = [];
  const push = nulFramer((m) => got.push(m));
  for (const c of ['{"id":1}\0{"i', 'd":2}', '\0', '\0{"id":3}\0{"id"', ':4}\0']) push(c);
  assert.deepEqual(got, ['{"id":1}', '{"id":2}', '{"id":3}', '{"id":4}']);
  // 64 MB in 64 KB chunks: about 6 s when each chunk rescans what came before, well under one now.
  const chunk = 'x'.repeat(64 * 1024);
  let size = 0;
  const big = nulFramer((m) => (size = m.length));
  const started = Date.now();
  for (let i = 0; i < 1024; i++) big(chunk);
  big('\0');
  assert.equal(size, 64 * 1024 * 1024);
  assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
});
