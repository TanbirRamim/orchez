// The first-run check: can this computer run a job? Git (agents work in git worktrees),
// Node.js only when a provider CLI was installed with npm and so runs on node, and at least
// one way to reach a model: a provider CLI that is signed in, or an API key. Each problem
// comes with plain steps; a step's command can be copied with one click in the app.
import { openSync, readSync, closeSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { posix, win32 } from 'node:path';
import { explainGitFailure, findExecutable, npmShimTarget, type ProviderInfo } from '@orchez/core';

export interface FixStep {
  text: string;
  /** A command to paste into a terminal, if the step has one. */
  command?: string;
}

export interface CheckItem {
  id: string;
  group: 'tools' | 'providers';
  label: string;
  ok: boolean;
  state: 'ready' | 'missing' | 'signed-out' | 'broken' | 'unknown';
  detail: string;
  /** Where it was found. */
  path?: string;
  steps?: FixStep[];
  docsUrl?: string;
}

export interface CheckReport {
  /** Everything needed is there: a job can run. */
  ok: boolean;
  /** At least one provider (CLI, API key or local model) is ready. */
  providerReady: boolean;
  items: CheckItem[];
  /** Providers that are ready through an API key or a local server (not listed as rows). */
  otherReady: string[];
  at: number;
}

export interface CheckDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  /** Providers as the daemon describes them. */
  providers: () => Promise<ProviderInfo[]>;
  which?: (cmd: string) => string | null;
  /** Runs a short command; returns its exit code and output (stdout, then stderr). */
  run?: (cmd: string, args: string[]) => { code: number | null; out: string };
  /** The first bytes of a file (to see a `#!/usr/bin/env node` line). */
  head?: (path: string) => string;
  now?: () => number;
}

/** The command a provider CLI is started with, as the core resolves it. */
export function cliCommand(providerId: string, env: NodeJS.ProcessEnv): string | null {
  switch (providerId) {
    case 'claude-cli':
      return env.ORCHEZ_CLAUDE_BIN || 'claude';
    case 'codex-cli':
      return env.ORCHEZ_CODEX_BIN || 'codex';
    case 'agy-cli':
      return env.ORCHEZ_AGY_BIN || 'agy';
    default:
      return null;
  }
}

/** "Run `claude` once and sign in" becomes { text, command: 'claude' }: the command is what gets a copy button. */
export function toStep(text: string): FixStep {
  const m = /`([^`]+)`/.exec(text);
  if (!m) return { text };
  const plain = text
    .replace(/\s*\((?:macOS and Linux: )?`[^`]+`(?:, or `[^`]+`)?\)/, '')
    .replace(/`([^`]+)`/g, '$1')
    .trim();
  return { text: plain, command: m[1] };
}

function defaultRun(cmd: string, args: string[]) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  return { code: r.error ? null : r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}`.trim() };
}

function defaultHead(path: string): string {
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    const buf = Buffer.alloc(256);
    const n = readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, n).toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function gitSteps(platform: NodeJS.Platform): { steps: FixStep[]; docsUrl: string } {
  if (platform === 'darwin') {
    return {
      steps: [
        { text: "Install Apple's command line tools, which include git", command: 'xcode-select --install' },
        { text: 'Or install git with Homebrew', command: 'brew install git' },
      ],
      docsUrl: 'https://git-scm.com/downloads/mac',
    };
  }
  if (platform === 'win32') {
    return { steps: [{ text: 'Install Git for Windows', command: 'winget install --id Git.Git -e --source winget' }], docsUrl: 'https://git-scm.com/downloads/win' };
  }
  return {
    steps: [
      { text: 'Install git with your package manager (Debian, Ubuntu)', command: 'sudo apt install git' },
      { text: 'Fedora', command: 'sudo dnf install git' },
    ],
    docsUrl: 'https://git-scm.com/downloads/linux',
  };
}

function nodeSteps(platform: NodeJS.Platform): FixStep[] {
  if (platform === 'darwin') return [{ text: 'Install Node.js with Homebrew', command: 'brew install node' }, { text: 'Or use the installer from nodejs.org' }];
  if (platform === 'win32') return [{ text: 'Install Node.js LTS', command: 'winget install --id OpenJS.NodeJS.LTS -e' }];
  return [{ text: 'Install Node.js 22 or newer from your package manager or nodejs.org' }];
}

function checkGit(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, which: (c: string) => string | null, run: NonNullable<CheckDeps['run']>): CheckItem {
  const base = { id: 'git', group: 'tools' as const, label: 'Git' };
  const fix = gitSteps(platform);
  // The git the engine runs: ORCHEZ_GIT if set (a path, or a name on PATH), else git.
  const cmd = env.ORCHEZ_GIT || 'git';
  const path = (platform === 'win32' ? win32.isAbsolute(cmd) : posix.isAbsolute(cmd)) ? cmd : which(cmd);
  if (!path) return { ...base, ok: false, state: 'missing', detail: 'Git is not installed. Every agent works in its own git worktree.', ...fix };
  // /usr/bin/git on a Mac is a stub: without the command line tools, running it opens an
  // install dialog. Ask xcode-select instead, which never does.
  if (platform === 'darwin' && path === '/usr/bin/git' && run('/usr/bin/xcode-select', ['-p']).code !== 0) {
    return { ...base, ok: false, state: 'missing', detail: "Git is not installed: macOS only has a placeholder until Apple's command line tools are installed.", ...fix };
  }
  const v = run(path, ['--version']);
  if (v.code !== 0) {
    // The same words as the core uses when a job's git fails, so the app and a failed plan agree.
    const why = explainGitFailure(v.out);
    if (why?.includes('xcodebuild -license')) {
      return { ...base, ok: false, state: 'broken', detail: why, steps: [{ text: 'Accept the Xcode licence in Terminal (it asks for your Mac password)', command: 'sudo xcodebuild -license' }], docsUrl: fix.docsUrl };
    }
    const first = v.out.split(/\r?\n/)[0] ?? '';
    return { ...base, ok: false, state: 'broken', detail: why ?? `Git at ${path} did not run${first ? `: ${first.slice(0, 160)}` : '.'}`, ...fix };
  }
  return { ...base, ok: true, state: 'ready', detail: (v.out.split(/\r?\n/)[0] ?? '').replace(/^git version /, 'Version '), path };
}

/** True if this CLI is a JavaScript program that needs `node` on PATH (an npm install). */
export function runsOnNode(path: string, platform: NodeJS.Platform, head: (p: string) => string): boolean {
  if (/\.[cm]?js$/i.test(path)) return true;
  const text = head(path);
  if (platform === 'win32') return /\.cmd$/i.test(path) && npmShimTarget(text, path) !== null;
  return /^#!.*\bnode\b/.test(text.split('\n')[0] ?? '');
}

export async function runChecks(deps: CheckDeps): Promise<CheckReport> {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const which = deps.which ?? ((c: string) => findExecutable(c, { platform, env }));
  const run = deps.run ?? defaultRun;
  const head = deps.head ?? defaultHead;
  const items: CheckItem[] = [checkGit(platform, env, which, run)];

  const providers = await deps.providers();
  const clis = providers.filter((p) => p.billing === 'subscription-cli');
  const needNode: string[] = [];
  const cliItems: CheckItem[] = clis.map((p) => {
    const a = p.availability;
    const state: CheckItem['state'] = a.ok ? 'ready' : a.state === 'not-installed' ? 'missing' : a.state === 'signed-out' ? 'signed-out' : 'unknown';
    const cmd = cliCommand(p.id, env);
    const path = cmd && state !== 'missing' ? which(cmd) : null;
    if (path && runsOnNode(path, platform, head)) needNode.push(p.label);
    return {
      id: p.id,
      group: 'providers',
      label: p.label,
      ok: a.ok,
      state,
      detail: a.detail,
      ...(path ? { path } : {}),
      ...(a.ok || !a.setup ? {} : { steps: a.setup.steps.map(toStep), docsUrl: a.setup.docsUrl }),
    };
  });

  if (needNode.length) {
    const node = which('node');
    const v = node ? run(node, ['--version']) : null;
    const who = `${needNode.join(' and ')} ${needNode.length === 1 ? 'was' : 'were'} installed with npm and ${needNode.length === 1 ? 'runs' : 'run'} on Node.js`;
    items.push(
      node && v?.code === 0
        ? { id: 'node', group: 'tools', label: 'Node.js', ok: true, state: 'ready', detail: `${v.out.split(/\r?\n/)[0]}. ${who}.`, path: node }
        : { id: 'node', group: 'tools', label: 'Node.js', ok: false, state: node ? 'broken' : 'missing', detail: `${who}, which is not installed.`, steps: nodeSteps(platform), docsUrl: 'https://nodejs.org/en/download' },
    );
  }
  items.push(...cliItems);

  const otherReady = providers.filter((p) => p.availability.ok && (p.billing === 'api-key' || p.billing === 'local')).map((p) => p.label);
  const providerReady = cliItems.some((i) => i.ok) || otherReady.length > 0;
  const toolsOk = items.filter((i) => i.group === 'tools').every((i) => i.ok);
  return { ok: toolsOk && providerReady, providerReady, items, otherReady, at: (deps.now ?? Date.now)() };
}
