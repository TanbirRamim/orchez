import type { RunSettings } from './types.ts';

export class SettingsError extends Error {
  constructor(
    message: string,
    /** True when the value is fine but needs the user's local consent (shell access). */
    readonly forbidden = false,
  ) {
    super(message);
    this.name = 'SettingsError';
  }
}

const LIMITS: Record<Exclude<keyof RunSettings, 'allowShell' | 'verify'>, { min: number; max: number; label: string }> = {
  maxTurns: { min: 1, max: 1000, label: 'Turn budget' },
  maxFixCycles: { min: 0, max: 10, label: 'Fix rounds' },
  parallel: { min: 1, max: 8, label: 'Agents working at once' },
  agentMaxSteps: { min: 1, max: 200, label: 'Steps per turn' },
};

export const SHELL_WARNING = 'Agents will be able to run any command on your computer, with your permissions.';

/**
 * Check run settings coming from outside (the HTTP API, the CLI). Whole numbers in range,
 * real booleans for allowShell and verify, no unknown keys. Turning shell access on needs
 * `allowShell: true` in the options: the caller must have the user's local consent
 * (the daemon started with --allow-shell, or the CLI flag plus a yes).
 */
export function validateSettings(input: unknown, opts: { allowShell: boolean }): Partial<RunSettings> {
  if (input === undefined || input === null) return {};
  if (typeof input !== 'object' || Array.isArray(input)) throw new SettingsError('"settings" must be an object.');
  const out: Partial<RunSettings> = {};
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (key === 'allowShell') {
      if (typeof value !== 'boolean') throw new SettingsError('"allowShell" must be true or false.');
      if (value && !opts.allowShell) {
        throw new SettingsError(`Shell access can't be turned on from here. ${SHELL_WARNING} To allow it, start Orchez with --allow-shell.`, true);
      }
      out.allowShell = value;
      continue;
    }
    if (key === 'verify') {
      // Safe either way: the sandbox and the page check confine more than they allow.
      if (typeof value !== 'boolean') throw new SettingsError('"verify" must be true or false.');
      out.verify = value;
      continue;
    }
    const limit = LIMITS[key as keyof typeof LIMITS];
    if (!limit) throw new SettingsError(`Unknown setting "${key}".`);
    if (typeof value !== 'number' || !Number.isInteger(value) || value < limit.min || value > limit.max) {
      throw new SettingsError(`${limit.label} ("${key}") must be a whole number from ${limit.min} to ${limit.max}.`);
    }
    out[key as keyof typeof LIMITS] = value;
  }
  return out;
}

/** Rough team size for the planner: a whole number from 1 to 8. */
export function validateTeamSize(v: unknown): number | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > 8) throw new SettingsError('"teamSize" must be a whole number from 1 to 8.');
  return v;
}
