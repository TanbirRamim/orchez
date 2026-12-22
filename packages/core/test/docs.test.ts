import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const read = (p: string) => readFileSync(fileURLToPath(new URL(`../../../${p}`, import.meta.url)), 'utf8');

test('the README is honest about --allow-shell: agents can run any command, not only in their worktree', () => {
  const readme = read('README.md');
  assert.doesNotMatch(readme, /in their worktree/i);
  assert.match(readme, /--allow-shell/);
  assert.match(readme, /any command on your computer/i);
});

test('the README and DECISIONS have no notes about one particular machine', () => {
  for (const f of ['README.md', 'DECISIONS.md']) {
    const text = read(f);
    assert.doesNotMatch(text, /xcode/i, f);
    assert.doesNotMatch(text, /\bthis mac\b|dev machine|isn't installed here|installs\/node\/22\.14\.0/i, f);
  }
});

test('the repo is MIT licensed in the LICENSE file and in every package.json, with links back to the repo', () => {
  const license = read('LICENSE');
  assert.match(license, /^MIT License/);
  assert.match(license, /Copyright \(c\) 2026 Tanbir Hossain Ramim/);
  assert.match(license, /THE SOFTWARE IS PROVIDED "AS IS"/);
  for (const f of ['package.json', 'packages/core/package.json', 'apps/cli/package.json', 'apps/daemon/package.json', 'apps/web/package.json', 'packages/orchez/package.json']) {
    const pkg = JSON.parse(read(f));
    assert.equal(pkg.license, 'MIT', f);
    assert.equal(pkg.homepage, 'https://orchez.tanbirramim.com', f);
    assert.match(pkg.repository?.url ?? '', /github\.com\/TanbirRamim\/orchez\.git$/, f);
    assert.equal(pkg.bugs?.url, 'https://github.com/TanbirRamim/orchez/issues', f);
  }
});

test('the Quick start begins with the clone, says how to get pnpm, and names the pnpm version Corepack should fetch', () => {
  const readme = read('README.md');
  const quick = readme.slice(readme.indexOf('## Quick start'), readme.indexOf('## The CLI'));
  assert.match(quick, /git clone https:\/\/github\.com\/TanbirRamim\/orchez\ncd orchez\npnpm install\npnpm start/);
  assert.match(quick, /corepack enable/);
  // `corepack enable` must work with the Corepack that ships with Node 22.13+. Corepack 0.31
  // (Node 22.14) can't start pnpm 12: it looks for bin/pnpm.cjs, which pnpm 12 no longer has.
  // pnpm 10 was checked from a fresh clone: install, the full test suite and pnpm start.
  assert.match(JSON.parse(read('package.json')).packageManager ?? '', /^pnpm@10\.\d+\.\d+$/);
});

test('the README and CONTRIBUTING agree on Node versions: 22.13 or newer, tested on 22 and 24', () => {
  const readme = read('README.md');
  const contributing = read('CONTRIBUTING.md');
  assert.match(readme, /Tested on Node 22 and 24, on macOS, Linux and Windows/);
  assert.match(readme, /Node 22\.13 or newer/);
  assert.match(contributing, /Node\.js 22\.13 or newer/);
  for (const text of [readme, contributing]) assert.doesNotMatch(text, /Node 24 (isn't supported|hasn't been tried)|Node 22 and 23/);
  const ci = read('.github/workflows/ci.yml');
  assert.match(ci, /node: \[22, 24\]/);
  // the README says which systems CI tests on: keep them the same
  assert.match(ci, /os: \[ubuntu-latest, macos-latest, windows-latest\]/);
});

test('one version everywhere: every package.json (the npm package too: publish.yml refuses a tag that does not match it), and the daemon reads its own', () => {
  const versions = ['package.json', 'apps/cli/package.json', 'apps/daemon/package.json', 'apps/web/package.json', 'packages/core/package.json', 'packages/orchez/package.json'].map(
    (f) => JSON.parse(read(f)).version,
  );
  assert.equal(new Set(versions).size, 1, versions.join(', '));
  assert.doesNotMatch(read('apps/daemon/src/server.ts'), /version: '\d+\.\d+\.\d+'/);
  assert.match(read('CHANGELOG.md'), new RegExp(`^## \\[?${versions[0].replace(/\./g, '\\.')}\\]?`, 'm'));
});

test('the README and KNOWN-ISSUES agree on projects and cost: both work, and the limits are written down', () => {
  const readme = read('README.md');
  const known = read('KNOWN-ISSUES.md');
  assert.match(readme, /## Work in an existing project/);
  assert.match(readme, /--project/);
  assert.match(readme, /orchez handback/);
  assert.match(readme, /ORCHEZ_PROJECT_ROOTS/);
  assert.match(readme, /planning plus every agent turn/);
  assert.doesNotMatch(known, /only starts from an empty folder|cost are not shown/i);
  assert.doesNotMatch(readme, /can't open an existing project|starts from an empty folder, so/i, 'the first screen no longer says projects are missing');
  assert.doesNotMatch(readme, /web UI doesn't show cost/i);
  assert.match(known, /## Existing projects/);
});
