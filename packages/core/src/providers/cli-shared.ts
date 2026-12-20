import { lstatSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isPrivate, makeTempDir, tempRootCandidates } from '../temp.ts';

/**
 * Helpers shared by the subscription CLI adapters (Codex, Antigravity).
 * None of them touch a CLI's credentials: the CLI signs itself in, as when the
 * person runs it by hand.
 */

/** A copy of our environment without the variables that would switch a CLI from the plan to metered API billing. */
export function envWithout(names: string[]): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const n of names) delete env[n];
  return env;
}

/**
 * Planner calls have no worktree. Agentic CLIs still need a working directory, and it
 * must not be wherever the daemon happens to run, so they get an empty throwaway folder.
 */
export function withScratchDir<T>(prefix: string, use: (dir: string) => Promise<T>): Promise<T> {
  const dir = makeTempDir(prefix);
  return use(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}

/** The job card and the briefing as one prompt, for CLIs without a system-prompt flag. */
export function combinedPrompt(system: string, prompt: string): string {
  return `${system.trim()}\n\n---\n\n${prompt.trim()}\n`;
}

/** Text a person should see in the feed: the machine-readable report is shown elsewhere. */
export function withoutReport(text: string): string {
  return text.replace(/<report>[\s\S]*?(<\/report>|$)/g, '').trim();
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  if (ms < 120_000) return `${Math.round(ms / 1000)}s`;
  return `${Math.round(ms / 60_000)} min`;
}

/** The last few meaningful lines of a CLI's stderr, for an error message. */
export function tail(text: string, lines = 3): string {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(-lines)
    .join(' ');
}

/**
 * Prefixes of the folders Orchez makes in its private temp folder: the Claude Code job
 * card (holding the full card), the planners' throwaway working folders and Chrome profiles.
 */
export const TEMP_PREFIXES = ['orchez-card-', 'orchez-codex-', 'orchez-agy-', 'orchez-chrome-'];

/**
 * Remove folders a turn left behind in the temp folder because its process was killed
 * (`kill -9`, a crash, a power cut) before its `finally` ran. Only folders older than
 * `olderThanMs` go: a turn lasts at most 20 minutes by default, so a folder another
 * running Orchez still uses is never touched. Links and files are left alone.
 * Returns the names removed.
 */
export function sweepTempDirs(opts: { olderThanMs?: number; dir?: string; now?: number } = {}): string[] {
  // Before 0.2 these folders were made in the temp folder itself, so look there too.
  if (!opts.dir) {
    const roots = tempRootCandidates().filter(isPrivate);
    return [...roots, tmpdir()].flatMap((dir) => sweepTempDirs({ ...opts, dir }));
  }
  const dir = opts.dir;
  const cutoff = (opts.now ?? Date.now()) - (opts.olderThanMs ?? 60 * 60_000);
  const removed: string[] = [];
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return removed;
  }
  for (const name of names) {
    if (!TEMP_PREFIXES.some((p) => name.startsWith(p))) continue;
    const p = join(dir, name);
    try {
      const st = lstatSync(p);
      if (!st.isDirectory() || st.mtimeMs > cutoff) continue;
      rmSync(p, { recursive: true, force: true });
      removed.push(name);
    } catch {
      // gone already, or not ours to remove
    }
  }
  return removed;
}
