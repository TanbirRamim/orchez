import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:net';
import { createServer as createHttp } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockProvider, ProviderRegistry } from '@orchez/core';
import { startDaemon } from '@orchez/daemon';
import { choosePort, isFree, probePort } from '../src/port.ts';

const listen = (s: Server | ReturnType<typeof createHttp>, port = 0) =>
  new Promise<number>((res) => s.listen(port, '127.0.0.1', () => res((s.address() as { port: number }).port)));
const close = (s: Server | ReturnType<typeof createHttp>) => new Promise<void>((res) => s.close(() => res()));

test('probePort tells a free port, another program and an Orchez daemon apart', async () => {
  const raw = createServer((c) => c.destroy());
  const port = await listen(raw);
  assert.deepEqual(await probePort(port), { state: 'busy' });
  await close(raw);
  assert.deepEqual(await probePort(port), { state: 'free' });

  // An HTTP server that is not Orchez, even one that answers /api/health, is "busy".
  const other = createHttp((_q, r) => r.writeHead(200, { connection: "close" }).end(JSON.stringify({ ok: true })));
  const p2 = await listen(other);
  assert.deepEqual(await probePort(p2), { state: 'busy' });
  await close(other);

  const home = mkdtempSync(join(tmpdir(), 'orchez-port-'));
  const d = await startDaemon({ home, port: 0, quiet: true, webDist: null, version: '1.2.3', providers: new ProviderRegistry([new MockProvider()]) });
  try {
    assert.deepEqual(await probePort(d.port), { state: 'orchez', version: '1.2.3' });
  } finally {
    await d.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('a silent program on the port does not hang the probe', async () => {
  const sockets: import("node:net").Socket[] = [];
  const silent = createServer((c) => void sockets.push(c)); // accepts, never answers
  const port = await listen(silent);
  const t = Date.now();
  assert.deepEqual(await probePort(port, '127.0.0.1', 300), { state: 'busy' });
  assert.ok(Date.now() - t < 2000);
  silent.close();
  for (const s of sockets) s.destroy();
});

test('choosePort: reuse an Orchez on the preferred port', async () => {
  const c = await choosePort({ preferred: 4317, probe: async () => ({ state: 'orchez', version: '0.1.0' }), free: async () => true });
  assert.deepEqual(c, { reuse: true, port: 4317, version: '0.1.0' });
});

test('choosePort: a free preferred port comes first, then free fallbacks (at most three)', async () => {
  const c = await choosePort({ preferred: 4317, fallbacks: [4318, 4319, 4320, 4321], probe: async () => ({ state: 'free' }), free: async (p) => p !== 4319 });
  assert.deepEqual(c, { reuse: false, candidates: [4317, 4318, 4320] });
});

test('choosePort: a port held by another program is skipped and the reason is kept', async () => {
  const c = await choosePort({ preferred: 4317, fallbacks: [4318, 4319], probe: async () => ({ state: 'busy' }), free: async (p) => p === 4319 });
  assert.equal(c.reuse, false);
  if (!c.reuse) {
    assert.deepEqual(c.candidates, [4319]);
    assert.match(c.note ?? '', /4317 is used by another program/);
  }
});

test('isFree is false for a bound port and true after it closes', async () => {
  const s = createServer();
  const port = await listen(s);
  assert.equal(await isFree(port), false);
  await close(s);
  assert.equal(await isFree(port), true);
});

test('probePort: a program that resets the connection, or never answers, is "busy" within the time limit', async () => {
  const reset = createServer((c) => c.destroy());
  const open = new Set<import('node:net').Socket>();
  const silent = createServer((c) => void open.add(c)); // accepts and says nothing
  try {
    for (const s of [reset, silent]) {
      const port = await listen(s);
      const t0 = Date.now();
      assert.deepEqual(await probePort(port, '127.0.0.1', 300), { state: 'busy' });
      assert.ok(Date.now() - t0 < 3000, `answered in ${Date.now() - t0} ms`);
    }
  } finally {
    await close(reset);
    for (const c of open) c.destroy();
    await close(silent);
  }
});
