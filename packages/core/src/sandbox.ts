import { existsSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { tempRootCandidates } from './temp.ts';

/**
 * Running code in a sandbox: what a check turn may touch when it runs commands without the
 * person's unconfined shell access. Claude Code enforces it with its own OS sandbox
 * (Seatbelt on macOS, bubblewrap on Linux); this file only decides the rules.
 *
 * - Writes: only the agent's own worktree (and Claude Code's private temp folder).
 * - Reads: the worktree and the toolchain on PATH. Not the home folder, not the Orchez
 *   home (its database and every other run), not credentials, not keychains.
 * - Network: none. No unsandboxed fallback, and Claude Code refuses to start if the
 *   sandbox can't run, rather than running the command without it.
 */

/** How an agent can run code on a turn. */
export type CodeAccess = 'none' | 'sandbox' | 'unconfined';

export interface SandboxPolicy {
  /** The agent's worktree: readable and writable. */
  root: string;
  /** Folders that must never be readable, even inside a folder that is (the Orchez home). */
  denyRead: string[];
  /** Folders that must never be written, even if the sandbox would allow them (the run's main/ and its .git). */
  denyWrite: string[];
  /** Folders outside the worktree it may read, never write (Bash or Write/Edit): a project's linked dependencies. */
  allowRead?: string[];
}

/**
 * Places under the home folder that hold credentials or other people's secrets. The whole
 * home folder is unreadable anyway; these stay unreadable even when a toolchain folder on
 * PATH lies around them (an explicit deny wins over a broader allow).
 */
export const SENSITIVE_HOME_PATHS = [
  '.ssh',
  '.aws',
  '.azure',
  '.config',
  '.gnupg',
  '.kube',
  '.docker',
  '.netrc',
  '.npmrc',
  '.yarnrc',
  '.pypirc',
  '.git-credentials',
  '.cargo/credentials',
  '.cargo/credentials.toml',
  '.claude',
  '.claude.json',
  '.codex',
  '.gemini',
  '.orchez',
  '.password-store',
  'Library/Keychains',
  'Library/Cookies',
];

/** Keychains outside the home folder (macOS). */
const SYSTEM_SENSITIVE = ['/Library/Keychains'];

/** Environment variables that look like they carry a secret, and so are kept out of sandboxed commands. */
export function secretEnvNames(env: NodeJS.ProcessEnv = process.env): string[] {
  const out: string[] = [];
  for (const [name, value] of Object.entries(env)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || value === undefined) continue;
    const secretName = /(^|_)(API_?KEY|KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASS|PAT|DSN|WEBHOOK|CREDENTIALS?|AUTH|COOKIE|SESSION|PRIVATE)(_|$)/i.test(name);
    // A URL with anything before an @ carries a credential (a Sentry DSN has only a key there).
    const urlWithPassword = /^[a-z][a-z0-9+.-]*:\/\/[^/@\s]+@/i.test(value);
    if (secretName || urlWithPassword) out.push(name);
  }
  return out.sort();
}

const real = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};

const inside = (child: string, parent: string) => {
  const rel = relative(parent, child);
  return rel === '' || (!!rel && !rel.startsWith('..') && !isAbsolute(rel));
};

/**
 * Toolchain folders under the home folder (a Node from mise or nvm) have to stay readable, or
 * `node app.js` fails in the sandbox. Shims that call back into a folder that isn't on PATH
 * (pyenv's `~/.pyenv/libexec`, rustup's `~/.rustup`) stay closed, so those may not run. Each PATH entry inside the home
 * folder is readable, and for `<prefix>/bin` deep enough to be one tool's own install folder
 * (at least three levels down, like `.nvm/versions/node/v24.1.0`), so is the prefix, where
 * its libraries live. Shallow ones such as `~/.local` or `~/.cargo` are never opened whole.
 */
export function toolchainReadPaths(pathVar = process.env.PATH ?? '', home = homedir()): string[] {
  const h = real(home);
  const out = new Set<string>();
  for (const raw of pathVar.split(delimiter)) {
    if (!raw || !isAbsolute(raw) || !existsSync(raw)) continue;
    const dir = real(raw);
    if (!inside(dir, h) || dir === h) continue;
    out.add(dir);
    const parent = dirname(dir);
    const depth = relative(h, parent).split(sep).filter(Boolean).length;
    if (dir.endsWith(`${sep}bin`) && depth >= 3) out.add(parent);
  }
  return [...out].sort();
}

/**
 * The per-user temp folder (macOS: /var/folders/…/T) holds other programs' files and
 * Orchez's job-card folders. Sandboxed commands get their own temp folder from Claude Code,
 * so the shared one is closed, except where it is /tmp itself, which holds that private one.
 */
function sharedTempDir(): string | null {
  const t = real(tmpdir());
  return t === '/tmp' || t === '/private/tmp' || t === '/' ? null : t;
}

/**
 * The `--settings` document for a sandboxed Claude Code turn. It goes into Claude Code's
 * own permission and sandbox settings, which `--restricted` keeps (it ignores only the
 * person's user, project and local settings files, so those can't widen it).
 */
export function claudeSandboxSettings(policy: SandboxPolicy, opts: { env?: NodeJS.ProcessEnv; home?: string } = {}) {
  const env = opts.env ?? process.env;
  const home = opts.home ?? homedir();
  const sensitive = [...SENSITIVE_HOME_PATHS.map((p) => join(home, p)), ...SYSTEM_SENSITIVE];
  const temp = sharedTempDir();
  const root = real(policy.root);
  return {
    permissions: {
      // Claude's own Read/Grep/Glob refuse anything outside the worktree, and Write/Edit too.
      blockReadsOutsideWorkingDirectories: true,
      blockWritesOutsideWorkingDirectories: true,
      // A permission rule can't be narrowed again: one that covers the worktree (the default
      // Orchez home is ~/.orchez) would refuse every command. The sandbox rules below still
      // close those folders around the worktree.
      // `/**` covers a folder's contents and the bare path a plain file such as ~/.netrc.
      deny: [
        ...sensitive.filter((p) => !inside(root, real(p)) && !inside(root, p)).flatMap((p) => [`Read(/${p})`, `Read(/${p}/**)`]),
        // A project's linked dependencies: the sandbox keeps Bash from writing them, and these
        // keep Claude's own Write and Edit from it too, through the link in the worktree as well
        // (an Edit rule covers Write and NotebookEdit, and matches a path a link leads to).
        // main/ is outside the worktree and the .git pointer is a path Claude Code protects.
        ...[...new Set((policy.allowRead ?? []).map(real))].filter((p) => !inside(root, p)).flatMap((p) => [`Edit(/${p})`, `Edit(/${p}/**)`]),
      ],
    },
    sandbox: {
      enabled: true,
      // Never run a command unsandboxed because the sandbox couldn't start.
      failIfUnavailable: true,
      // Sandboxed commands need no approval (nobody is there to give it); unsandboxed ones can't happen.
      autoAllowBashIfSandboxed: true,
      allowUnsandboxedCommands: false,
      filesystem: {
        denyRead: [`${real(home)}/`, ...policy.denyRead.map(real), ...sensitive, ...(temp ? [temp] : []), ...tempRootCandidates().map(real)],
        allowRead: [root, ...toolchainReadPaths(env.PATH, home), ...(policy.allowRead ?? []).map(real)],
        denyWrite: policy.denyWrite.map(real),
      },
      network: { allowedDomains: [], strictAllowlist: true },
      credentials: { envVars: secretEnvNames(env).map((name) => ({ name, mode: 'deny' })) },
    },
  };
}
