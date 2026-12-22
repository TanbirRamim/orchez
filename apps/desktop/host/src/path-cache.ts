// The PATH probe (`$SHELL -ilc`) costs about 0.4 s at every start. Its answer only changes
// when the user installs something, so keep it for a day in <ORCHEZ_HOME>/desktop.json and
// probe again when it is stale, when the shell changed, or when the cached PATH can't find
// any provider CLI (the user may just have installed one).
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { guiPath } from '@orchez/core';

export const PATH_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

interface CacheFile {
  v: 1;
  path: string;
  at: number;
  shell: string;
  platform: string;
}

export interface CachedPathOptions {
  file: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  now?: () => number;
  ttlMs?: number;
  /** Ignore the cache (the "Check again" button). */
  fresh?: boolean;
  /** The real probe; tests pass a fake. */
  probe?: () => string;
  /** Does this PATH find at least one provider CLI? A cached PATH that doesn't is probed again. */
  usable?: (path: string) => boolean;
}

export interface CachedPath {
  path: string;
  source: 'cache' | 'probe';
  ms: number;
}

function read(file: string): CacheFile | null {
  try {
    const j = JSON.parse(readFileSync(file, 'utf8')) as Partial<CacheFile>;
    if (j.v !== 1 || typeof j.path !== 'string' || typeof j.at !== 'number' || typeof j.shell !== 'string' || typeof j.platform !== 'string') return null;
    return j as CacheFile;
  } catch {
    return null;
  }
}

/** Written to a temp file and renamed, so a crash mid-write never leaves half a file. */
function write(file: string, data: CacheFile) {
  try {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
    renameSync(tmp, file);
  } catch {
    // A read-only home only costs the next start 0.4 s.
  }
}

export function cachedGuiPath(opts: CachedPathOptions): CachedPath {
  const started = Date.now();
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const now = (opts.now ?? Date.now)();
  const shell = env.SHELL ?? '';
  const ttl = opts.ttlMs ?? PATH_CACHE_TTL_MS;
  if (!opts.fresh) {
    const c = read(opts.file);
    const fresh = c && c.shell === shell && c.platform === platform && now - c.at >= 0 && now - c.at < ttl;
    if (c && fresh && (!opts.usable || opts.usable(c.path))) return { path: c.path, source: 'cache', ms: Date.now() - started };
  }
  const path = (opts.probe ?? (() => guiPath({ platform, env })))();
  write(opts.file, { v: 1, path, at: now, shell, platform });
  return { path, source: 'probe', ms: Date.now() - started };
}
