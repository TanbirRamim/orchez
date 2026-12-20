// Smoke test for the built package (run `node build.mjs` first): the bundle starts, reports
// its version, and finishes a demo run (no AI) with git worktrees and a merge, in a temp home.
// The test suite runs the TypeScript sources, so this is what catches a bundle-only break
// (a file looked up next to the source, a name clash in the bundle) before a release.

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PKG = dirname(fileURLToPath(import.meta.url));
const BIN = join(PKG, 'bin/orchez.js');
const { version } = JSON.parse(readFileSync(join(PKG, 'package.json'), 'utf8'));
const home = mkdtempSync(join(tmpdir(), 'orchez-smoke-'));

const run = (args) => {
  const r = spawnSync(process.execPath, [BIN, ...args], {
    cwd: home,
    env: { ...process.env, ORCHEZ_HOME: home, NO_COLOR: '1' },
    encoding: 'utf8',
    timeout: 120_000,
  });
  if (r.status !== 0) {
    process.stderr.write(`orchez ${args.join(' ')} exited ${r.status}\n${r.stdout}\n${r.stderr}\n`);
    process.exit(1);
  }
  return r.stdout;
};

try {
  const v = run(['--version']).trim();
  if (v !== `orchez ${version}`) throw new Error(`--version printed "${v}", expected "orchez ${version}"`);
  const out = run(['run', 'Write a short README for a tiny tool', '--provider', 'mock', '--agents', '2', '-y', '-q']);
  if (!/Done/.test(out)) throw new Error(`the demo run did not finish:\n${out}`);
  process.stderr.write(`Smoke test passed: orchez ${version} starts and finishes a demo run.\n`);
} catch (err) {
  process.stderr.write(`error: ${err.message}\n`);
  process.exitCode = 1;
} finally {
  rmSync(home, { recursive: true, force: true });
}
