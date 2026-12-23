import { spawnSync } from 'node:child_process';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { basename, delimiter, join } from 'node:path';
import type { CodeAccess, Provider, ProviderActivity, ProviderAvailability, ProviderRequest, ProviderResult, ProviderSetup } from './types.ts';
import { ProviderError } from './types.ts';
import { runProcess, shorten, which } from './util.ts';
import { claudeSandboxSettings } from '../sandbox.ts';
import { makeTempDir } from '../temp.ts';
import type { ToolStep } from '../suite.ts';

/** What a command printed, as Claude Code reported it: its own stdout/stderr when given, else the result text. */
function toolOutput(result: unknown, content: unknown): string {
  let text = '';
  if (result && typeof result === 'object') {
    const r = result as Record<string, unknown>;
    text = [r.stdout, r.stderr].filter((x) => typeof x === 'string' && x).join('\n');
  } else if (typeof result === 'string') text = result;
  if (!text) {
    if (typeof content === 'string') text = content;
    else if (Array.isArray(content)) text = content.map((c) => (c && typeof c === 'object' && typeof (c as Record<string, unknown>).text === 'string' ? (c as Record<string, string>).text : '')).join('\n');
  }
  // The end is where test runners print their summary.
  return text.length > 200_000 ? text.slice(-200_000) : text;
}

/**
 * Claude Code's sandbox needs Seatbelt (`sandbox-exec`, part of macOS) or, on Linux and WSL2,
 * bubblewrap and socat. Without them a check turn gets no Bash at all instead of an
 * unsandboxed one; the settings also tell Claude Code to refuse to start rather than fall back.
 */
export function claudeSandboxAvailable(platform: NodeJS.Platform = process.platform): boolean {
  if (platform === 'darwin') return existsSync('/usr/bin/sandbox-exec');
  if (platform === 'linux') {
    const bwrap = which('bwrap');
    return !!bwrap && !!which('socat') && bwrapWorks(bwrap);
  }
  return false;
}

const bwrapChecked = new Map<string, boolean>();

/**
 * bubblewrap can be installed and still not work, for example on Ubuntu 24.04, where AppArmor
 * stops unprivileged user namespaces. Then every sandboxed command would fail, so try it once.
 */
export function bwrapWorks(bin: string): boolean {
  let ok = bwrapChecked.get(bin);
  if (ok === undefined) {
    const r = spawnSync(bin, ['--ro-bind', '/', '/', '--dev', '/dev', '--unshare-net', 'true'], { stdio: 'ignore', timeout: 5000, windowsHide: true });
    ok = r.status === 0;
    bwrapChecked.set(bin, ok);
  }
  return ok;
}

/**
 * Drives the user's own installed and logged-in Claude Code CLI in headless mode
 * (`claude -p --output-format stream-json`). We never read, copy or refresh its
 * credentials: the CLI authenticates itself, exactly as when the user runs it by hand.
 *
 * Isolation flags:
 * - `--safe-mode` keeps the user's CLAUDE.md, hooks, plugins and MCP servers out of the agent.
 * - `--restricted` confines file tools to the worktree and drops shell tools unless allowed.
 * - `--permission-prompts none` denies anything that would need a human, instead of hanging.
 * - On a check turn without shell access, Bash runs inside Claude Code's own sandbox
 *   (`--settings`, see sandbox.ts): writes only in the worktree, no network, no home folder.
 * We never pass `--bare`: bare mode ignores the subscription login and would need an API key.
 */
export class ClaudeCliProvider implements Provider {
  id = 'claude-cli';
  label = 'Claude Code (your subscription)';
  kind = 'agentic' as const;
  readonly takesPath = true;
  readonly readsForPlanning = true;
  billing = 'subscription-cli' as const;
  defaultModel: string | null = null; // whatever the user's Claude Code defaults to

  constructor(
    private bin = process.env.ORCHEZ_CLAUDE_BIN || 'claude',
    /** One agent turn may not run longer than this. */
    private timeoutMs = 20 * 60_000,
    /** Whether Claude Code's sandbox can run on this machine. Tests replace it. */
    private sandboxAvailable: () => boolean = claudeSandboxAvailable,
    /**
     * How long Claude Code may stay alive after its final answer. Past that, only what it left
     * running (a hung background test run) keeps it alive, so the turn ends and those are stopped.
     */
    private lingerMs = 5_000,
  ) {}

  codeAccess({ allowShell, sandbox }: { allowShell: boolean; sandbox: boolean }): CodeAccess {
    if (allowShell) return 'unconfined';
    return sandbox && this.sandboxAvailable() ? 'sandbox' : 'none';
  }

  async available(): Promise<ProviderAvailability> {
    const path = this.bin.includes('/') ? (existsSync(this.bin) ? this.bin : null) : which(this.bin);
    if (!path) return { ok: false, state: 'not-installed', detail: 'Claude Code is not installed.', setup: CLAUDE_SETUP_INSTALL };
    try {
      // Same environment as a real turn: an ANTHROPIC_API_KEY meant for the Anthropic API
      // provider must not make the subscription look like an API-key login.
      const r = await runProcess({ cmd: path, args: ['auth', 'status'], env: subscriptionEnv(), timeoutMs: 15_000 });
      const info = JSON.parse(r.stdout) as { loggedIn?: boolean; authMethod?: string; subscriptionType?: string };
      if (!info.loggedIn) return { ok: false, state: 'signed-out', detail: 'Claude Code is installed but not signed in.', setup: CLAUDE_SETUP_LOGIN };
      const how = info.authMethod === 'claude.ai' ? `subscription${info.subscriptionType ? ` (${info.subscriptionType})` : ''}` : (info.authMethod ?? 'unknown');
      return { ok: true, state: 'ready', detail: `Signed in with ${how}` };
    } catch {
      // Older CLIs have no `auth status`; assume the user has signed in and let the first run tell.
      return { ok: true, state: 'unknown', detail: 'Installed (sign-in status unknown)' };
    }
  }

  /**
   * `systemFile` holds the job card. It is passed as a file, not as an argument: arguments
   * are visible to every user of the machine (`ps`) and limited in length.
   */
  buildArgs(req: ProviderRequest, systemFile = '<system-prompt-file>', settingsFile = '<settings-file>'): string[] {
    const args = [
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--safe-mode',
      '--strict-mcp-config',
      '--no-session-persistence',
      '--permission-prompts',
      'none',
      '--append-system-prompt-file',
      systemFile,
    ];
    if (req.textOnly) {
      args.push('--tools', '', '--max-turns', '2');
    } else if (req.readOnly) {
      // Reading only: no Write or Edit, no Bash, and no permission to accept edits.
      args.push('--restricted', '--tools', 'Read,Glob,Grep', '--max-turns', String(req.maxSteps ?? 20));
    } else {
      const sandboxed = this.sandboxed(req);
      const tools = ['Read', 'Write', 'Edit', 'Glob', 'Grep'];
      if (req.allowShell || sandboxed) tools.push('Bash');
      args.push('--restricted', '--tools', tools.join(','), '--permission-mode', 'acceptEdits');
      if (req.allowShell || sandboxed) args.push('--allowedTools', 'Bash');
      if (sandboxed) args.push('--settings', settingsFile);
      args.push('--max-turns', String(req.maxSteps ?? 12));
    }
    if (req.model) args.push('--model', req.model);
    return args;
  }

  /** Bash in the sandbox: asked for, possible here, and not already unconfined. */
  private sandboxed(req: ProviderRequest): boolean {
    return !req.textOnly && !req.allowShell && !!req.sandbox && this.sandboxAvailable();
  }

  async run(req: ProviderRequest): Promise<ProviderResult> {
    const texts: string[] = [];
    let commands = 0;
    const steps: ToolStep[] = [];
    const byId = new Map<string, ToolStep>();
    let result: Record<string, unknown> | null = null;
    let apiKeyWarning = false;
    // Claude Code stays alive after its answer while commands it started in the background run.
    // Once the answer with the report is out, the turn's work is done: it ends instead of waiting.
    const end = new AbortController();
    let lingerTimer: NodeJS.Timeout | undefined;
    const emit = (a: ProviderActivity) => req.onActivity?.(a);

    const env = subscriptionEnv();
    if (req.path?.length && !req.textOnly) env.PATH = [...req.path, env.PATH ?? ''].filter(Boolean).join(delimiter);

    // A folder only this user can read (mkdtemp makes it 0700), removed after the turn.
    const dir = makeTempDir('orchez-card-');
    const systemFile = join(dir, 'job-card.md');
    writeFileSync(systemFile, req.system, { mode: 0o600 });
    const settingsFile = join(dir, 'settings.json');
    if (this.sandboxed(req)) writeFileSync(settingsFile, JSON.stringify(claudeSandboxSettings(req.sandbox!, { env })), { mode: 0o600 });
    const proc = await runProcess({
      cmd: this.bin,
      args: this.buildArgs(req, systemFile, settingsFile),
      cwd: req.cwd,
      stdin: req.prompt,
      env,
      signal: req.signal,
      timeoutMs: this.timeoutMs,
      onSpawn: req.onSpawn,
      onLine: (line) => {
        let ev: Record<string, unknown>;
        try {
          ev = JSON.parse(line);
        } catch {
          return;
        }
        // Anything after the answer but another answer means Claude Code went on (a background
        // command finished and it started a new turn): let that turn finish too.
        if (ev.type !== 'result' && lingerTimer) {
          clearTimeout(lingerTimer);
          lingerTimer = undefined;
        }
        if (ev.type === 'system' && ev.subtype === 'init') {
          const src = ev.apiKeySource as string | undefined;
          if (src && src !== 'none' && !apiKeyWarning) {
            apiKeyWarning = true;
            emit({ kind: 'status', summary: `Claude Code is using an API key (${src}), not your subscription` });
          }
          emit({ kind: 'status', summary: `Claude Code started${ev.model ? ` (${ev.model})` : ''}` });
        } else if (ev.type === 'assistant') {
          const content = ((ev.message as Record<string, unknown>)?.content ?? []) as Record<string, unknown>[];
          for (const block of content) {
            if (block.type === 'text' && typeof block.text === 'string') {
              texts.push(block.text);
              const visible = block.text.replace(/<report>[\s\S]*?<\/report>/g, '').trim();
              if (visible) emit({ kind: 'text', summary: shorten(visible), detail: visible });
            } else if (block.type === 'tool_use') {
              if (block.name === 'Bash') commands++;
              const input = (block.input ?? {}) as Record<string, unknown>;
              const step: ToolStep = { tool: String(block.name), ...(block.name === 'Bash' ? { command: String(input.command ?? ''), ...(input.run_in_background === true ? { background: true } : {}) } : {}) };
              steps.push(step);
              if (typeof block.id === 'string') byId.set(block.id, step);
              emit({ kind: 'tool', ...describeToolUse(String(block.name), (block.input ?? {}) as Record<string, unknown>) });
            }
          }
        } else if (ev.type === 'user') {
          const content = ((ev.message as Record<string, unknown>)?.content ?? []) as Record<string, unknown>[];
          const blocks = Array.isArray(content) ? content : [];
          // tool_use_result is for the event as a whole: it belongs to a result only when it is the only one.
          const single = blocks.filter((b) => b.type === 'tool_result').length === 1;
          for (const block of blocks) {
            const step = block.type === 'tool_result' && typeof block.tool_use_id === 'string' ? byId.get(block.tool_use_id) : undefined;
            if (!step || step.tool !== 'Bash') continue;
            const tur = single ? (ev.tool_use_result as Record<string, unknown> | string | undefined) : undefined;
            step.failed = block.is_error === true;
            step.output = toolOutput(tur, block.content);
            if (tur && typeof tur === 'object' && tur.interrupted === true) step.interrupted = true;
          }
        } else if (ev.type === 'result') {
          result = ev;
          if (lingerTimer) clearTimeout(lingerTimer);
          lingerTimer = undefined;
          if (!ev.is_error && typeof ev.result === 'string' && ev.result.includes('<report>')) {
            lingerTimer = setTimeout(() => {
              emit({ kind: 'status', summary: 'Claude Code answered; Orchez stopped the commands it left running' });
              end.abort();
            }, this.lingerMs);
          }
        }
      },
      end: end.signal,
    })
      .catch((err: Error) => {
        throw new ProviderError(`Could not start Claude Code: ${err.message}`, this.id);
      })
      .finally(() => {
        if (lingerTimer) clearTimeout(lingerTimer);
        rmSync(dir, { recursive: true, force: true });
      });

    if (proc.aborted && req.signal?.aborted) throw new ProviderError('Stopped', this.id);
    const res = result as Record<string, unknown> | null;
    if (proc.aborted) {
      // Out of time. An answer it already gave is the turn's work: keep it rather than lose it.
      if (!res || res.is_error) throw new ProviderError(`Claude Code did not finish within ${Math.round(this.timeoutMs / 1000)}s and was stopped.`, this.id, true);
      emit({ kind: 'status', summary: `Claude Code did not finish within ${Math.round(this.timeoutMs / 1000)}s; Orchez kept the answer it had given` });
    }
    if (!res) {
      const why = proc.stderr.trim() || proc.stdout.trim().slice(-500) || `exit code ${proc.code}`;
      if (this.sandboxed(req) && /sandbox/i.test(why)) {
        throw new ProviderError(
          `Claude Code's sandbox could not start, so the check did not run anything. Turn off "Checks run code" for this run, or fix the sandbox (on Linux it needs bubblewrap and socat). Claude Code said: ${shorten(why, 300)}`,
          this.id,
        );
      }
      throw new ProviderError(`Claude Code exited without a result: ${shorten(why, 400)}`, this.id, true);
    }
    const usage = (res.usage ?? {}) as Record<string, number>;
    const subtype = String(res.subtype ?? '');
    if (res.is_error && subtype !== 'error_max_turns') {
      const msg = typeof res.result === 'string' ? res.result : subtype;
      throw new ProviderError(`Claude Code reported an error: ${shorten(String(msg), 400)}`, this.id, /limit|overloaded|rate/i.test(String(msg)));
    }
    if (subtype === 'error_max_turns') emit({ kind: 'status', summary: 'Hit the step limit for this turn' });
    const final = typeof res.result === 'string' ? res.result : '';
    // A planner that read code narrated along the way: its answer is the final reply, not the narration.
    const text = final.includes('<report>') || (req.readOnly && !req.textOnly && final.trim()) ? final : texts.join('\n\n') || final;
    return {
      text,
      commandsRun: commands,
      steps,
      usage: {
        inputTokens: usage.input_tokens,
        outputTokens: usage.output_tokens,
        costUsd: typeof res.total_cost_usd === 'number' ? res.total_cost_usd : undefined,
        steps: typeof res.num_turns === 'number' ? res.num_turns : undefined,
      },
    };
  }
}

const CLAUDE_SETUP_INSTALL: ProviderSetup = {
  steps: ['Install Claude Code with the command on its setup page (macOS and Linux: `curl -fsSL https://claude.ai/install.sh | bash`)', 'Run `claude` once in a terminal and sign in with your Claude account'],
  docsUrl: 'https://code.claude.com/docs/en/setup',
};
const CLAUDE_SETUP_LOGIN: ProviderSetup = {
  steps: ['Run `claude` in a terminal and sign in with your Claude account'],
  docsUrl: 'https://code.claude.com/docs/en/setup',
};

/** The subscription path must not silently fall back to a metered API key from the environment. */
function subscriptionEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.ANTHROPIC_API_KEY;
  delete env.ANTHROPIC_AUTH_TOKEN;
  // Another server would receive the subscription's sign-in; the Codex adapter drops OPENAI_BASE_URL for the same reason.
  delete env.ANTHROPIC_BASE_URL;
  delete env.CLAUDE_CODE_SIMPLE;
  return env;
}

export function describeToolUse(name: string, input: Record<string, unknown>): { summary: string; detail?: string } {
  const file = typeof input.file_path === 'string' ? basename(input.file_path) : typeof input.path === 'string' ? basename(input.path) : '';
  switch (name) {
    case 'Write':
      return { summary: `Wrote ${file}` };
    case 'Edit':
    case 'MultiEdit':
      return { summary: `Edited ${file}` };
    case 'Read':
      return { summary: `Read ${file}` };
    case 'Glob':
      return { summary: `Looked for ${String(input.pattern ?? 'files')}` };
    case 'Grep':
      return { summary: `Searched for "${shorten(String(input.pattern ?? ''), 40)}"` };
    case 'Bash':
      return { summary: `Ran ${shorten(String(input.command ?? ''), 60)}`, detail: String(input.command ?? '') };
    case 'TodoWrite':
      return { summary: 'Updated its checklist' };
    default:
      return { summary: `Used ${name}` };
  }
}
