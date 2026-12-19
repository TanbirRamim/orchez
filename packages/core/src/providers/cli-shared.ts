import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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
  const dir = mkdtempSync(join(tmpdir(), prefix));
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
