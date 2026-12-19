import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';
import type { Runner } from './kill.ts';
import { envValue } from './which.ts';

/**
 * PATH for a desktop app. Apps started from Finder get launchd's PATH (/usr/bin:/bin:...), so
 * `claude`, `codex` and a Homebrew git are not found; a Linux launcher may miss ~/.local/bin
 * or nvm; an Explorer-started app on Windows keeps the PATH from login, even if an installer
 * changed it since. So: ask the login shell (POSIX) or the registry (Windows), keep the
 * current PATH, add the folders the CLIs are usually installed in, and drop duplicates and
 * folders that don't exist. The desktop host sets process.env.PATH to this before the daemon
 * starts; everything it spawns inherits it.
 */

const MARK = '__ORCHEZ_PATH__';

const probeRunner: Runner = (cmd, args) => {
  const r = spawnSync(cmd, args, {
    encoding: 'utf8',
    timeout: 4000,
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
    // Some prompt frameworks print or wait when they think a person is there.
    env: { ...process.env, TERM: 'dumb', ORCHEZ_PATH_PROBE: '1', DISABLE_AUTO_UPDATE: 'true' },
  });
  return { status: r.error ? null : r.status, stdout: typeof r.stdout === 'string' ? r.stdout : '' };
};

export interface GuiPathOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  home?: string;
  run?: Runner;
  exists?: (dir: string) => boolean;
}

function loginShellPath(shell: string, run: Runner): string[] {
  // Interactive first (~/.zshrc is where most installers write), then login only.
  for (const flags of ['-ilc', '-lc']) {
    try {
      const r = run(shell, [flags, `printf '%s%s%s' '${MARK}' "$PATH" '${MARK}'`]);
      const m = new RegExp(`${MARK}(.*?)${MARK}`, 's').exec(r.stdout);
      if (m && m[1].includes('/')) return m[1].split(':');
    } catch {
      // try the next way
    }
  }
  return [];
}

function registryPath(key: string, env: NodeJS.ProcessEnv, run: Runner): string[] {
  try {
    const r = run('reg', ['query', key, '/v', 'Path']);
    const m = /^\s*Path\s+REG_(?:EXPAND_)?SZ\s+(.*)$/im.exec(r.stdout);
    if (r.status !== 0 || !m) return [];
    return m[1]
      .trim()
      .replace(/%([^%]+)%/g, (all, name: string) => envValue(env, name, 'win32') ?? all)
      .split(';');
  } catch {
    return [];
  }
}

export function guiPath(opts: GuiPathOptions = {}): string {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const home = opts.home ?? homedir();
  const run = opts.run ?? probeRunner;
  const exists = opts.exists ?? existsSync;
  const current = (envValue(env, 'PATH', platform) ?? '').split(platform === 'win32' ? ';' : ':');
  let dirs: string[];
  if (platform === 'win32') {
    const appData = envValue(env, 'APPDATA', platform) ?? win32.join(home, 'AppData', 'Roaming');
    dirs = [
      ...registryPath('HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment', env, run),
      ...registryPath('HKCU\\Environment', env, run),
      ...current,
      win32.join(home, '.local', 'bin'), // claude (native installer)
      win32.join(appData, 'npm'), // npm global installs: codex, claude
    ];
  } else {
    const shell = env.SHELL || (platform === 'darwin' ? '/bin/zsh' : '/bin/sh');
    const j = (...p: string[]) => posix.join(home, ...p);
    dirs = [
      ...loginShellPath(shell, run),
      ...current,
      j('.local/bin'), // claude (native installer), codex (standalone), pipx
      j('.claude/local'),
      '/opt/homebrew/bin',
      '/usr/local/bin',
      j('.npm-global/bin'),
      j('.bun/bin'),
      j('.volta/bin'),
      j('.local/share/mise/shims'),
      j('.asdf/shims'),
      j('.cargo/bin'),
    ];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of dirs) {
    const d = raw.trim();
    const key = platform === 'win32' ? d.toLowerCase() : d;
    if (!d || seen.has(key) || !exists(d)) continue;
    seen.add(key);
    out.push(d);
  }
  return out.join(platform === 'win32' ? ';' : ':');
}
