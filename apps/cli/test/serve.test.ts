import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BIN, cleanEnv, ESC } from './helpers.ts';
import { webIsStale } from '../src/serve.ts';

test('orchez serve prints one calm block, serves, and stops cleanly on Ctrl-C', async () => {
  const home = mkdtempSync(join(tmpdir(), 'orchez-serve-'));
  try {
    const child = spawn(process.execPath, [BIN, 'serve', '--port', '0', '--no-build'], {
      env: cleanEnv(home),
      // Windows has no Ctrl-C to send to another process: a desktop host stops it over IPC
      stdio: ['ignore', 'pipe', 'pipe', ...(process.platform === 'win32' ? (['ipc'] as const) : [])],
    });
    let out = '';
    let err = '';
    child.stdout!.on('data', (b: Buffer) => (out += b.toString()));
    child.stderr!.on('data', (b: Buffer) => (err += b.toString()));
    const deadline = Date.now() + 30_000;
    while (!out.includes('Press Ctrl-C to stop.') && Date.now() < deadline && child.exitCode === null) await new Promise((r) => setTimeout(r, 50));
    assert.match(out, /^ {2}Orchez \d+\.\d+\.\d+$/m, out + err);
    const url = /Local +(http:\/\/localhost:\d+)/.exec(out)?.[1];
    assert.ok(url, out);
    assert.match(out, /Runs +/);
    assert.match(out, /Providers +/);
    assert.doesNotMatch(out + err, ESC, 'plain text when not a terminal');
    assert.equal((await fetch(`${url}/api/runs`)).status, 200);
    const exited = new Promise<number | null>((r) => child.on('exit', (code) => r(code)));
    if (process.platform === 'win32') child.send({ type: 'shutdown' });
    else child.kill('SIGINT');
    assert.equal(await exited, 0, err);
    assert.match(out, /Stopping\. Running teams resume the next time Orchez starts\./);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('the web app is rebuilt only when a file it is built from is newer', () => {
  const root = mkdtempSync(join(tmpdir(), 'orchez-stale-'));
  try {
    const web = join(root, 'apps/web');
    mkdirSync(join(web, 'src'), { recursive: true });
    mkdirSync(join(root, 'packages/core/src'), { recursive: true });
    writeFileSync(join(web, 'src/App.tsx'), 'x');
    writeFileSync(join(root, 'packages/core/src/describe.ts'), 'x');
    assert.equal(webIsStale(web, root), true, 'never built');
    mkdirSync(join(web, 'dist'));
    writeFileSync(join(web, 'dist/index.html'), 'x');
    // Dated explicitly: Windows file times move in clock ticks (up to ~16 ms), so a source written
    // right after the build could get the build's own time and not count as newer.
    const past = new Date(Date.now() - 60_000);
    const builtAt = new Date(Date.now() - 30_000);
    for (const f of ['src/App.tsx', 'src']) utimesSync(join(web, f), past, past);
    utimesSync(join(root, 'packages/core/src/describe.ts'), past, past);
    utimesSync(join(root, 'packages/core/src'), past, past);
    utimesSync(join(web, 'dist/index.html'), builtAt, builtAt);
    assert.equal(webIsStale(web, root), false, 'built after every source');
    writeFileSync(join(root, 'packages/core/src/describe.ts'), 'y');
    assert.equal(webIsStale(web, root), true, 'core code the web app imports changed');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
