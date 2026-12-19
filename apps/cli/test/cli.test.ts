import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const BIN = fileURLToPath(new URL('../bin/orchez.mjs', import.meta.url));

function orchez(home: string, ...args: string[]) {
  return spawnSync(process.execPath, [BIN, ...args], { env: { ...process.env, ORCHEZ_HOME: home, NO_COLOR: '1' }, encoding: 'utf8', timeout: 60_000 });
}

test('orchez run with the mock provider plans, runs and reports the result', () => {
  const home = mkdtempSync(join(tmpdir(), 'orchez-cli-'));
  try {
    const r = orchez(home, 'run', 'make a tic-tac-toe', '--provider', 'mock', '--agents', '2', '-y');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Builder \(builder, rev 1\)/);
    assert.match(r.stdout, /Every task is done/);
    assert.match(r.stdout, /Status {2}done/);
    const runs = orchez(home, 'runs');
    assert.match(runs.stdout, /done/);
    const card = orchez(home, 'card', 'last', 'builder');
    assert.match(card.stdout, /Done when/);
    const full = orchez(home, 'card', 'last', 'builder', '--full');
    assert.match(full.stdout, /^You are \*\*Builder\*\*/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('helpful errors for unknown runs and commands', () => {
  const home = mkdtempSync(join(tmpdir(), 'orchez-cli-'));
  try {
    assert.match(orchez(home, 'status', 'nope').stderr, /No run "nope"/);
    assert.match(orchez(home, 'frobnicate').stderr, /Unknown command/);
    assert.match(orchez(home, '--help').stdout, /Describe|plan a team/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('--allow-shell needs an explicit yes, and says agents can run any command', () => {
  const home = mkdtempSync(join(tmpdir(), 'orchez-cli-'));
  try {
    const r = orchez(home, 'run', 'make a thing', '--provider', 'mock', '--agents', '2', '--allow-shell');
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /any command on your computer/);
    assert.doesNotMatch(orchez(home, 'runs').stdout, /make a thing/, 'no run was created');
    const help = orchez(home, '--help').stdout;
    assert.doesNotMatch(help, /in their worktree/);
    assert.match(help, /any command/);
    const ok = orchez(home, 'run', 'make a thing', '--provider', 'mock', '--agents', '2', '--allow-shell', '-y');
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /Shell access is ON/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('orchez delete removes a run and its folder after a yes', () => {
  const home = mkdtempSync(join(tmpdir(), 'orchez-cli-'));
  try {
    assert.equal(orchez(home, 'run', 'make a thing', '--provider', 'mock', '--agents', '2', '-y').status, 0);
    const id = /\b(r[0-9a-f]{10})\b/.exec(orchez(home, 'runs').stdout)![1];
    const no = orchez(home, 'delete', id);
    assert.notEqual(no.status, 0, 'asks first; without a terminal it needs -y');
    assert.match(orchez(home, 'runs').stdout, new RegExp(id));
    const yes = orchez(home, 'delete', id, '-y');
    assert.equal(yes.status, 0, yes.stderr);
    assert.doesNotMatch(orchez(home, 'runs').stdout, new RegExp(id));
    assert.ok(!existsSync(join(home, 'runs', id)));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('orchez providers lists the API-key providers and --test explains a missing key', () => {
  const home = mkdtempSync(join(tmpdir(), 'orchez-cli-'));
  try {
    const env: NodeJS.ProcessEnv = { ...process.env, ORCHEZ_HOME: home, NO_COLOR: '1' };
    for (const k of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'OPENROUTER_API_KEY', 'NEBIUS_API_KEY', 'ORCHEZ_OPENAI_COMPAT_BASE_URL']) delete env[k];
    const r = spawnSync(process.execPath, [BIN, 'providers', '--test'], { env, encoding: 'utf8', timeout: 60_000 });
    assert.equal(r.status, 0, r.stderr);
    for (const id of ['anthropic', 'openai', 'google', 'openrouter', 'nebius', 'openai-compatible']) assert.match(r.stdout, new RegExp(`not yet ${id} `));
    assert.match(r.stdout, /No API key\. Set ANTHROPIC_API_KEY/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
