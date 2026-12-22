import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { explainGitFailure, type ProviderInfo } from '@orchez/core';
import { runChecks, runsOnNode, toStep } from '../src/checks.ts';

const cli = (id: string, label: string, availability: ProviderInfo['availability']): ProviderInfo => ({
  id,
  label,
  kind: 'agentic',
  billing: 'subscription-cli',
  defaultModel: null,
  experimental: false,
  testable: false,
  availability,
});
const api = (id: string, label: string, ok: boolean): ProviderInfo => ({ ...cli(id, label, { ok, detail: '' }), billing: 'api-key', kind: 'chat' });

const claudeReady = cli('claude-cli', 'Claude Code', { ok: true, state: 'ready', detail: 'Signed in with subscription (max)' });
const claudeMissing = cli('claude-cli', 'Claude Code', {
  ok: false,
  state: 'not-installed',
  detail: 'Claude Code is not installed.',
  setup: { steps: ['Install Claude Code with the command on its setup page (macOS and Linux: `curl -fsSL https://claude.ai/install.sh | bash`)', 'Run `claude` once in a terminal and sign in with your Claude account'], docsUrl: 'https://code.claude.com/docs/en/setup' },
});
const codexSignedOut = cli('codex-cli', 'Codex CLI', {
  ok: false,
  state: 'signed-out',
  detail: 'Codex CLI is installed but not signed in.',
  setup: { steps: ['Run `codex login` in a terminal and choose "Sign in with ChatGPT"'], docsUrl: 'https://developers.openai.com/codex/auth' },
});

const bins = (map: Record<string, string>) => (c: string) => map[c] ?? null;
const okRun = (cmd: string, args: string[]) => ({ code: 0, out: cmd.endsWith('git') ? 'git version 2.47.1' : args[0] === '--version' ? 'v22.14.0' : '' });

test('all set: git found and working, one CLI signed in', async () => {
  const r = await runChecks({ platform: 'darwin', env: {}, providers: async () => [claudeReady, codexSignedOut], which: bins({ git: '/opt/homebrew/bin/git', claude: '/Users/a/.local/bin/claude', codex: '/opt/homebrew/bin/codex' }), run: okRun, head: () => '\x7fELF' });
  assert.equal(r.ok, true);
  assert.equal(r.providerReady, true);
  const git = r.items.find((i) => i.id === 'git')!;
  assert.equal(git.ok, true);
  assert.equal(git.detail, 'Version 2.47.1');
  assert.equal(git.path, '/opt/homebrew/bin/git');
  assert.equal(r.items.find((i) => i.id === 'claude-cli')!.path, '/Users/a/.local/bin/claude');
  // Node is only listed when something needs it.
  assert.equal(r.items.some((i) => i.id === 'node'), false);
  // The signed-out CLI still shows, with the step to fix it and its command.
  const codex = r.items.find((i) => i.id === 'codex-cli')!;
  assert.equal(codex.state, 'signed-out');
  assert.deepEqual(codex.steps, [{ text: 'Run codex login in a terminal and choose "Sign in with ChatGPT"', command: 'codex login' }]);
});

test('CLI missing: no provider is ready, and the install step carries the copyable command', async () => {
  const r = await runChecks({ platform: 'darwin', env: {}, providers: async () => [claudeMissing], which: bins({ git: '/opt/homebrew/bin/git' }), run: okRun });
  assert.equal(r.ok, false);
  assert.equal(r.providerReady, false);
  const c = r.items.find((i) => i.id === 'claude-cli')!;
  assert.equal(c.state, 'missing');
  assert.deepEqual(c.steps![0], { text: 'Install Claude Code with the command on its setup page', command: 'curl -fsSL https://claude.ai/install.sh | bash' });
  assert.equal(c.steps![1].command, 'claude');
  assert.equal(c.docsUrl, 'https://code.claude.com/docs/en/setup');
});

test('an API key (or a local model) counts as a ready provider', async () => {
  const r = await runChecks({ platform: 'linux', env: {}, providers: async () => [claudeMissing, api('anthropic', 'Anthropic API', true), api('openai', 'OpenAI API', false)], which: bins({ git: '/usr/bin/git' }), run: okRun });
  assert.equal(r.providerReady, true);
  assert.equal(r.ok, true);
  assert.deepEqual(r.otherReady, ['Anthropic API']);
});

test('git missing: per-OS steps', async () => {
  for (const [platform, cmd] of [
    ['darwin', 'xcode-select --install'],
    ['win32', 'winget install --id Git.Git -e --source winget'],
    ['linux', 'sudo apt install git'],
  ] as const) {
    const r = await runChecks({ platform, env: {}, providers: async () => [claudeReady], which: bins({ claude: '/c' }), run: okRun, head: () => '' });
    const git = r.items.find((i) => i.id === 'git')!;
    assert.equal(git.ok, false, platform);
    assert.equal(git.state, 'missing');
    assert.equal(git.steps![0].command, cmd);
    assert.equal(r.ok, false);
  }
});

test("macOS /usr/bin/git without Apple's command line tools is missing, and git itself is never run (it would open a dialog)", async () => {
  const ran: string[] = [];
  const r = await runChecks({
    platform: 'darwin',
    env: {},
    providers: async () => [claudeReady],
    which: bins({ git: '/usr/bin/git', claude: '/c' }),
    run: (cmd) => {
      ran.push(cmd);
      return { code: cmd === '/usr/bin/xcode-select' ? 2 : 0, out: '' };
    },
    head: () => '',
  });
  assert.equal(r.items[0].state, 'missing');
  assert.deepEqual(ran, ['/usr/bin/xcode-select']);
});

const LICENCE = "You have not agreed to the Xcode license agreements. Please run 'sudo xcodebuild -license' from within a Terminal window to review and agree to the Xcode and Apple SDKs license.";
const gitFails = (out: string) => (cmd: string) => (cmd.endsWith('git') ? { code: 69, out } : { code: 0, out: '' });

test('git that is found but fails to run is reported as broken, with its error', async () => {
  const r = await runChecks({ platform: 'darwin', env: {}, providers: async () => [claudeReady], which: bins({ git: '/opt/homebrew/bin/git', claude: '/c' }), run: gitFails('dyld[123]: Library not loaded: /opt/homebrew/opt/pcre2/lib/libpcre2-8.0.dylib'), head: () => '' });
  assert.equal(r.items[0].state, 'broken');
  assert.match(r.items[0].detail, /did not run: dyld\[123\]: Library not loaded/);
  assert.equal(r.ok, false);
});

test('an unaccepted Xcode licence says to run sudo xcodebuild -license, in the core\'s words, not to install the tools again', async () => {
  const r = await runChecks({ platform: 'darwin', env: {}, providers: async () => [claudeReady], which: bins({ git: '/usr/bin/git', claude: '/c' }), run: gitFails(LICENCE), head: () => '' });
  const git = r.items[0];
  assert.equal(git.state, 'broken');
  assert.equal(git.detail, explainGitFailure(LICENCE));
  assert.deepEqual(git.steps?.map((s) => s.command), ['sudo xcodebuild -license']);
  assert.ok(!JSON.stringify(git).includes('xcode-select --install'));
  assert.equal(r.ok, false);
});

test("git that can't find Apple's command line tools says to install them, in the core's words", async () => {
  const out = 'xcrun: error: invalid active developer path (/Library/Developer/CommandLineTools), missing xcrun at: /Library/Developer/CommandLineTools/usr/bin/xcrun';
  const r = await runChecks({ platform: 'darwin', env: {}, providers: async () => [claudeReady], which: bins({ git: '/usr/bin/git', claude: '/c' }), run: gitFails(out), head: () => '' });
  assert.equal(r.items[0].state, 'broken');
  assert.equal(r.items[0].detail, explainGitFailure(out));
  assert.equal(r.items[0].steps?.[0].command, 'xcode-select --install');
});

test('a real git that prints the licence text and exits 69 is caught by the default runner', { skip: process.platform === 'win32' ? 'a shell script stands in for git' : false }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchez-fake-git-'));
  try {
    const git = join(dir, 'git');
    // What /usr/bin/git prints on a Mac where the licence was never accepted.
    writeFileSync(git, `#!/bin/sh\necho "${LICENCE}" >&2\nexit 69\n`, { mode: 0o755 });
    const r = await runChecks({ platform: 'darwin', env: {}, providers: async () => [claudeReady], which: bins({ git, claude: '/c' }), head: () => '' });
    assert.equal(r.items[0].state, 'broken');
    assert.equal(r.items[0].detail, explainGitFailure(LICENCE));
    assert.equal(r.items[0].steps?.[0].command, 'sudo xcodebuild -license');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Node.js is checked only when a CLI was installed with npm, and missing node is a problem then', async () => {
  const providers = async () => [claudeReady, cli('codex-cli', 'Codex CLI', { ok: true, state: 'ready', detail: 'Signed in with ChatGPT' })];
  const head = (p: string) => (p.includes('codex') ? '#!/usr/bin/env node\nrequire("x")' : '\xcf\xfa\xed\xfe');
  const withNode = await runChecks({ platform: 'darwin', env: {}, providers, which: bins({ git: '/g/git', claude: '/b/claude', codex: '/n/codex', node: '/n/node' }), run: okRun, head });
  const node = withNode.items.find((i) => i.id === 'node')!;
  assert.equal(node.ok, true);
  assert.match(node.detail, /^v22\.14\.0\. Codex CLI was installed with npm/);
  assert.equal(node.path, '/n/node');

  const noNode = await runChecks({ platform: 'darwin', env: {}, providers, which: bins({ git: '/g/git', claude: '/b/claude', codex: '/n/codex' }), run: okRun, head });
  const missing = noNode.items.find((i) => i.id === 'node')!;
  assert.equal(missing.state, 'missing');
  assert.equal(missing.steps![0].command, 'brew install node');
  assert.equal(noNode.ok, false);
});

test('runsOnNode: shebangs, .js files and npm .cmd shims', () => {
  assert.equal(runsOnNode('/x/codex', 'linux', () => '#!/usr/bin/env node\n'), true);
  assert.equal(runsOnNode('/x/claude', 'darwin', () => '\xcf\xfa\xed\xfe binary'), false);
  assert.equal(runsOnNode('/x/cli.mjs', 'darwin', () => ''), true);
  const shim = '@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n  SET PATHEXT=%PATHEXT:;.JS;=;%\r\n)\r\n\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n';
  assert.equal(runsOnNode('C:\\npm\\codex.cmd', 'win32', () => shim), true);
  assert.equal(runsOnNode('C:\\x\\claude.exe', 'win32', () => 'MZ'), false);
});

test('toStep keeps plain steps plain', () => {
  assert.deepEqual(toStep('Install the Antigravity CLI from the install page'), { text: 'Install the Antigravity CLI from the install page' });
  assert.deepEqual(toStep('Install the Codex CLI (macOS and Linux: `curl -fsSL https://chatgpt.com/codex/install.sh | sh`, or `npm install -g @openai/codex`)'), {
    text: 'Install the Codex CLI',
    command: 'curl -fsSL https://chatgpt.com/codex/install.sh | sh',
  });
});

test('ORCHEZ_GIT, which the engine runs, is the git the check runs too', async () => {
  const ran: string[] = [];
  const r = await runChecks({
    platform: 'darwin',
    env: { ORCHEZ_GIT: '/opt/git-2.48/bin/git' },
    providers: async () => [claudeReady],
    which: bins({ git: '/usr/bin/git', claude: '/c' }),
    run: (cmd, args) => (ran.push(cmd), okRun(cmd, args)),
    head: () => '',
  });
  assert.equal(r.items[0].path, '/opt/git-2.48/bin/git');
  assert.deepEqual(ran, ['/opt/git-2.48/bin/git']);
});
