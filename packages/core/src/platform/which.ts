import { accessSync, constants, statSync } from 'node:fs';
import { posix, win32 } from 'node:path';

export interface FindOptions {
  /** Defaults to process.platform. Tests pass another one. */
  platform?: NodeJS.Platform;
  /** Defaults to process.env. */
  env?: NodeJS.ProcessEnv;
  /** Defaults to a real check: a file, and on POSIX one we may execute. */
  isExecutable?: (path: string) => boolean;
}

const DEFAULT_PATHEXT = '.COM;.EXE;.BAT;.CMD';
const NODE_SCRIPT = /\.[cm]?js$/i;

/** An environment variable, case-insensitively on Windows (`Path` and `PATH` are the same there). */
export function envValue(env: NodeJS.ProcessEnv, name: string, platform: NodeJS.Platform = process.platform): string | undefined {
  if (platform !== 'win32') return env[name];
  if (env[name] !== undefined) return env[name];
  const key = Object.keys(env).find((k) => k.toUpperCase() === name.toUpperCase());
  return key === undefined ? undefined : env[key];
}

/** A configured binary that names a file (`/opt/claude`, `C:\Tools\claude.exe`, `bin/x`) rather than a command on PATH. */
export function looksLikePath(cmd: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform === 'win32') return win32.isAbsolute(cmd) || cmd.includes('\\') || cmd.includes('/');
  return cmd.includes('/');
}

function realCheck(platform: NodeJS.Platform) {
  return (p: string) => {
    try {
      if (!statSync(p).isFile()) return false;
      // On Windows X_OK is only an existence check, so the file check above is what counts.
      if (platform !== 'win32') accessSync(p, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
}

/**
 * The files `cmd` may be on this platform. On Windows only names with a PATHEXT extension
 * can run: npm installs `claude` (a sh script), `claude.cmd` and `claude.ps1` side by side,
 * and only the `.cmd` is something Windows can start (the sh script would fail to spawn).
 */
function candidates(cmd: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
  if (platform !== 'win32') return [cmd];
  // A node script named by path (ORCHEZ_CLAUDE_BIN=...\cli.mjs) runs with node; see planSpawn.
  if (looksLikePath(cmd, platform) && NODE_SCRIPT.test(cmd)) return [cmd];
  const exts = (envValue(env, 'PATHEXT', platform) || DEFAULT_PATHEXT)
    .split(';')
    .map((e) => e.trim().toLowerCase())
    .filter((e) => e.startsWith('.'));
  const ext = win32.extname(cmd).toLowerCase();
  if (ext && exts.includes(ext)) return [cmd];
  return exts.map((e) => cmd + e);
}

/**
 * Find an executable without spawning a shell: a path is checked as is, a bare name is
 * looked up on PATH. On Windows the PATHEXT extensions are tried in order and quoted PATH
 * entries are unquoted. The current folder and relative PATH entries are never searched.
 */
export function findExecutable(cmd: string, opts: FindOptions = {}): string | null {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const ok = opts.isExecutable ?? realCheck(platform);
  const path = platform === 'win32' ? win32 : posix;
  if (!cmd) return null;
  if (looksLikePath(cmd, platform)) {
    // Checked against Orchez's own folder, so return it as a full path from there: started
    // as `tools\x.exe` from the agent's folder it would be another file.
    const found = candidates(cmd, platform, env).find(ok);
    return found ? path.resolve(found) : null;
  }
  const sep = platform === 'win32' ? ';' : ':';
  const dirs = (envValue(env, 'PATH', platform) ?? '')
    .split(sep)
    .map((d) => (platform === 'win32' ? d.trim().replace(/^"(.*)"$/, '$1') : d))
    // A relative entry (`.`, `node_modules\.bin`) would be checked here against Orchez's
    // folder and then started from the agent's folder: a different file. Skip them.
    .filter((d) => d && path.isAbsolute(d));
  for (const d of dirs) {
    for (const c of candidates(path.join(d, cmd), platform, env)) if (ok(c)) return c;
  }
  return null;
}
