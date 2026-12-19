import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cachedGuiPath, PATH_CACHE_TTL_MS } from '../src/path-cache.ts';

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'orchez-pathcache-'));
  const file = join(dir, 'desktop.json');
  let probes = 0;
  let now = 1_000_000;
  const probe = () => `/probed/${++probes}:/usr/bin`;
  const opts = (more = {}) => ({ file, env: { SHELL: '/bin/zsh' }, platform: 'darwin' as const, now: () => now, probe, ...more });
  return { dir, file, opts, probes: () => probes, tick: (ms: number) => (now += ms), done: () => rmSync(dir, { recursive: true, force: true }) };
}

test('the first start probes the shell; the next one uses the cached PATH', () => {
  const t = setup();
  try {
    const a = cachedGuiPath(t.opts());
    assert.equal(a.source, 'probe');
    assert.equal(a.path, '/probed/1:/usr/bin');
    const b = cachedGuiPath(t.opts());
    assert.equal(b.source, 'cache');
    assert.equal(b.path, '/probed/1:/usr/bin');
    assert.equal(t.probes(), 1);
    if (process.platform !== 'win32') assert.equal(statSync(t.file).mode & 0o777, 0o600);
  } finally {
    t.done();
  }
});

test('a cache older than a day, from another shell, or asked to be fresh is probed again', () => {
  const t = setup();
  try {
    cachedGuiPath(t.opts());
    t.tick(PATH_CACHE_TTL_MS + 1);
    assert.equal(cachedGuiPath(t.opts()).source, 'probe');
    assert.equal(cachedGuiPath(t.opts({ env: { SHELL: '/opt/homebrew/bin/fish' } })).source, 'probe');
    assert.equal(cachedGuiPath(t.opts({ env: { SHELL: '/opt/homebrew/bin/fish' } })).source, 'cache');
    assert.equal(cachedGuiPath(t.opts({ env: { SHELL: '/opt/homebrew/bin/fish' }, fresh: true })).source, 'probe');
    assert.equal(t.probes(), 4);
  } finally {
    t.done();
  }
});

test('a cached PATH that finds no provider CLI is probed again (one was just installed)', () => {
  const t = setup();
  try {
    cachedGuiPath(t.opts());
    const r = cachedGuiPath(t.opts({ usable: (p: string) => p.includes('/probed/2') }));
    assert.equal(r.source, 'probe');
    assert.equal(r.path, '/probed/2:/usr/bin');
  } finally {
    t.done();
  }
});

test('a corrupt or foreign cache file is ignored and replaced', () => {
  const t = setup();
  try {
    writeFileSync(t.file, '{not json');
    assert.equal(cachedGuiPath(t.opts()).source, 'probe');
    writeFileSync(t.file, JSON.stringify({ v: 2, path: '/x', at: 0, shell: '/bin/zsh', platform: 'darwin' }));
    assert.equal(cachedGuiPath(t.opts()).source, 'probe');
    assert.equal(JSON.parse(readFileSync(t.file, 'utf8')).v, 1);
  } finally {
    t.done();
  }
});

test('an unwritable cache folder costs a probe, not a crash', () => {
  const t = setup();
  try {
    writeFileSync(join(t.dir, 'blocker'), 'a file, not a folder');
    const opts = t.opts({ file: join(t.dir, 'blocker', 'desktop.json') });
    assert.equal(cachedGuiPath(opts).source, 'probe');
    assert.equal(cachedGuiPath(opts).source, 'probe');
  } finally {
    t.done();
  }
});
