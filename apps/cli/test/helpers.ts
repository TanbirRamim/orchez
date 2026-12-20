import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const BIN = fileURLToPath(new URL('../bin/orchez.mjs', import.meta.url));
const SNAPSHOTS = fileURLToPath(new URL('./snapshots/', import.meta.url));

/** A clean environment: no colour settings, no pnpm, no API keys, a fixed width. */
export function cleanEnv(home: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ORCHEZ_HOME: home, COLUMNS: '80', TERM: 'xterm-256color' };
  for (const k of Object.keys(env)) {
    if (/^(npm_|NO_COLOR|FORCE_COLOR|CI$|ORCHEZ_DEBUG)/.test(k)) delete env[k];
    if (/_API_KEY$|^ORCHEZ_OPENAI_COMPAT/.test(k)) delete env[k];
  }
  // No real AI is ever found, so a test can't spend anyone's subscription by accident.
  const none = '/nonexistent/orchez-test';
  return { ...env, ORCHEZ_CLAUDE_BIN: `${none}/claude`, ORCHEZ_CODEX_BIN: `${none}/codex`, ORCHEZ_AGY_BIN: `${none}/agy`, OLLAMA_HOST: 'http://127.0.0.1:9', ...extra };
}

export function orchez(home: string, args: string[], extra: Record<string, string> = {}) {
  // Run from the test's home, so nothing a fake AI writes lands in the repo.
  return spawnSync(process.execPath, [BIN, ...args], { cwd: home, env: cleanEnv(home, extra), encoding: 'utf8', timeout: 60_000, input: '' });
}

export function withHome(fn: (home: string) => void) {
  const home = mkdtempSync(join(tmpdir(), 'orchez-cli-'));
  try {
    fn(home);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

/** Replace what changes between runs and machines: the home folder, run ids, times, the version. */
export function normalize(s: string, home?: string) {
  let out = s;
  if (home) out = out.split(home).join('<home>');
  return out
    .replace(/\br[0-9a-f]{10}\b/g, '<run>')
    .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g, '<iso>')
    .replace(/\b\d\d:\d\d:\d\d\b/g, '<time>')
    .replace(/Orchez \d+\.\d+\.\d+/g, 'Orchez <version>')
    .replace(/orchez \d+\.\d+\.\d+/g, 'orchez <version>');
}

/**
 * Compare with test/snapshots/<name>.txt. Run with UPDATE_SNAPSHOTS=1 to write them; review
 * the diff like code.
 */
export function snapshot(name: string, actual: string) {
  const file = join(SNAPSHOTS, `${name}.txt`);
  if (process.env.UPDATE_SNAPSHOTS || !existsSync(file)) {
    mkdirSync(SNAPSHOTS, { recursive: true });
    writeFileSync(file, actual);
    if (!process.env.UPDATE_SNAPSHOTS) assert.fail(`New snapshot written: ${file}. Check it, then run the tests again.`);
    return;
  }
  assert.equal(actual, readFileSync(file, 'utf8'), `Output changed for snapshot "${name}". If that's intended, run with UPDATE_SNAPSHOTS=1.`);
}

export const ESC = /\x1b\[/;
