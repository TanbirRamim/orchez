// Smoke test of the built sidecar on the machine that built it (each CI runner): the setup
// check answers, the daemon starts and serves the web UI, and closing stdin stops it.
//   node scripts/smoke-sidecar.mjs [path/to/orchez-host]
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const APP = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const bin = process.argv[2] ?? join(APP, 'src-tauri/binaries', readdirSync(join(APP, 'src-tauri/binaries')).find((f) => f.startsWith('orchez-host-')));
const home = mkdtempSync(join(tmpdir(), 'orchez-smoke-'));
const env = { ...process.env, ORCHEZ_HOME: home };
const fail = (msg) => {
  console.error(`smoke: FAIL ${msg}`);
  process.exit(1);
};

const check = spawnSync(bin, ['check'], { env, encoding: 'utf8', timeout: 60_000 });
const report = JSON.parse(check.stdout.split('\n')[0] || '{}');
if (report.type !== 'checks') fail(`check mode said ${check.stdout || check.stderr}`);
console.log(`smoke: check ok (git ${report.report.items.find((i) => i.id === 'git')?.state}, PATH ${report.path.source} in ${report.path.ms} ms)`);

const started = Date.now();
const host = spawn(bin, ['serve', '--port', '4399', '--web', join(APP, 'build/resources/web'), '--app-version', 'smoke'], { env, stdio: ['pipe', 'pipe', 'inherit'] });
const exited = new Promise((r) => host.once('exit', (code) => r(code)));
const line = await new Promise((r) => createInterface({ input: host.stdout }).once('line', r));
const msg = JSON.parse(line);
if (msg.type !== 'ready') fail(`serve said ${line}`);
const health = await (await fetch(`http://127.0.0.1:${msg.port}/api/health`)).json();
if (health.version !== 'smoke') fail(`health ${JSON.stringify(health)}`);
const page = await (await fetch(`http://127.0.0.1:${msg.port}/`)).text();
if (!page.includes('<div id="root">')) fail('the web UI is not served');
console.log(`smoke: daemon ready on ${msg.port} in ${Date.now() - started} ms, web UI served`);
host.stdin.end();
const code = await Promise.race([exited, new Promise((r) => setTimeout(() => r('timeout'), 20_000))]);
if (code !== 0) fail(`stop exited with ${code}`);
console.log('smoke: stopped cleanly when stdin closed');
rmSync(home, { recursive: true, force: true });
