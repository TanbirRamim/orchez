import { basename } from 'node:path';
import type { CodeAccess, Provider, ProviderActivity, ProviderAvailability, ProviderRequest, ProviderResult, ProviderSetup } from './types.ts';
import { ProviderError } from './types.ts';
import { resolveBin, runProcess, shorten } from './util.ts';
import { combinedPrompt, envWithout, formatDuration, tail, withoutReport, withScratchDir } from './cli-shared.ts';

/**
 * OpenAI Codex CLI in non-interactive mode, signed in with the person's ChatGPT plan.
 *
 * Built from the official docs, not from a real run (we have no plan to test with):
 * - https://learn.chatgpt.com/docs/non-interactive-mode (`codex exec`, `--json` events, stdin prompt)
 * - https://learn.chatgpt.com/docs/developer-commands?surface=cli (`codex exec` flags, `codex login status`)
 * - https://learn.chatgpt.com/docs/agent-approvals-security (sandbox modes, approval policy)
 * - https://github.com/openai/codex/blob/main/codex-rs/exec/src/exec_events.rs (the JSONL event schema)
 *
 * What we pass and why:
 * - `exec --json -`: JSON Lines events on stdout, the prompt on stdin (no argv length limit).
 * - `--sandbox workspace-write` for agents (writes only inside the worktree, no network),
 *   `read-only` for planner calls. Never `danger-full-access` or `--yolo`.
 * - `-c approval_policy="never"`: exec mode cannot answer approval prompts, so the model is
 *   told up front that it can't ask, instead of having requests rejected mid-turn.
 * - `-c features.shell_tool=false` and `-c features.unified_exec=false` unless shell access is
 *   allowed for the run. The second is insurance: `unified_exec` is a separate shell feature.
 *   Codex has no file-reading tool besides its shell, so with shell off it can't open files;
 *   `readsFiles` tells the engine to put the files' text in the briefing instead. Edits
 *   still work, through Codex's `apply_patch` tool.
 * - `--ignore-user-config`: the person's MCP servers, profiles and model provider stay out of
 *   agent turns (the counterpart of Claude Code's `--safe-mode`). Codex still signs in from
 *   CODEX_HOME, exactly as the docs say.
 * - `--ephemeral`, `--skip-git-repo-check`, `-C <worktree>`, and `-m` when a model is chosen.
 *
 * What we never do: pass an API key, read or copy `~/.codex/auth.json`, or call OpenAI
 * ourselves. CODEX_API_KEY and OPENAI_API_KEY are removed from the child's environment,
 * because `codex exec` prefers CODEX_API_KEY over the saved ChatGPT login.
 */
export const CODEX_DOCS = {
  install: 'https://learn.chatgpt.com/docs/codex/cli',
  auth: 'https://learn.chatgpt.com/docs/auth',
  exec: 'https://learn.chatgpt.com/docs/non-interactive-mode',
};

const SETUP_INSTALL: ProviderSetup = {
  steps: ['Install the Codex CLI (macOS and Linux: `curl -fsSL https://chatgpt.com/codex/install.sh | sh`, or `npm install -g @openai/codex`)', 'Run `codex login` and choose "Sign in with ChatGPT"'],
  docsUrl: CODEX_DOCS.install,
};
const SETUP_LOGIN: ProviderSetup = {
  steps: ['Run `codex login` in a terminal and choose "Sign in with ChatGPT"', 'On a machine without a browser, use `codex login --device-auth`'],
  docsUrl: CODEX_DOCS.auth,
};

/** Variables that would make Codex bill an API account instead of the ChatGPT plan, or talk to another server. */
const STRIPPED_ENV = ['CODEX_API_KEY', 'OPENAI_API_KEY', 'OPENAI_BASE_URL'];

export interface CliProviderOptions {
  /** One turn may not run longer than this. Default 20 minutes. */
  timeoutMs?: number;
  /** After a stop or timeout, how long the CLI gets to exit before it is killed. Default 3s. */
  killGraceMs?: number;
}

export class CodexCliProvider implements Provider {
  id = 'codex-cli';
  label = 'Codex (your ChatGPT plan)';
  kind = 'agentic' as const;
  billing = 'subscription-cli' as const;
  /** Not yet run against the real Codex CLI. Stays experimental until a real run passes. */
  experimental = true;
  defaultModel: string | null = null; // whatever the person's Codex defaults to
  private timeoutMs: number;
  private killGraceMs: number;

  constructor(
    private bin = process.env.ORCHEZ_CODEX_BIN || 'codex',
    opts: CliProviderOptions = {},
  ) {
    this.timeoutMs = opts.timeoutMs ?? 20 * 60_000;
    this.killGraceMs = opts.killGraceMs ?? 3000;
  }

  /** Codex reads files through its shell tool; with shell access off it has nothing to read them with. */
  readsFiles({ allowShell }: { allowShell: boolean }): boolean {
    return allowShell;
  }

  /**
   * Commands run only with the person's shell access, inside Codex's workspace-write sandbox
   * (writes in the worktree, no network). That sandbox still reads the whole disk, so Codex
   * gets no sandboxed check turns of its own: with shell access off it runs nothing.
   */
  codeAccess({ allowShell }: { allowShell: boolean }): CodeAccess {
    return allowShell ? 'unconfined' : 'none';
  }

  async available(): Promise<ProviderAvailability> {
    const path = resolveBin(this.bin);
    if (!path) return { ok: false, state: 'not-installed', detail: 'Codex CLI is not installed.', setup: SETUP_INSTALL };
    const r = await runProcess({ cmd: path, args: ['login', 'status'], env: envWithout(STRIPPED_ENV), timeoutMs: 15_000 }).catch(
      (err: Error) => err,
    );
    if (r instanceof Error) return { ok: false, state: 'unknown', detail: `Could not run the Codex CLI: ${shorten(r.message, 160)}`, setup: SETUP_INSTALL };
    if (r.aborted) return { ok: false, state: 'unknown', detail: '`codex login status` did not answer within 15s.', setup: SETUP_LOGIN };
    // `codex login status` prints to stderr and exits 0 when signed in (codex-rs/cli/src/login.rs).
    // We only ever show our own wording: the API-key line includes a masked key.
    const said = `${r.stdout}\n${r.stderr}`;
    if (r.code === 0) {
      if (/logged in using chatgpt/i.test(said)) return { ok: true, state: 'ready', detail: 'Signed in with ChatGPT' };
      if (/api key/i.test(said)) {
        return { ok: true, state: 'ready', detail: 'Signed in with an API key: runs bill your OpenAI API account, not your ChatGPT plan. Run `codex login` to switch.' };
      }
      if (/access token/i.test(said)) return { ok: true, state: 'ready', detail: 'Signed in with a ChatGPT access token' };
      return { ok: true, state: 'ready', detail: 'Signed in' };
    }
    if (/not logged in/i.test(said) || r.code === 1) {
      const why = /error checking login status/i.test(said) ? ` (${shorten(tail(r.stderr, 1), 120)})` : '';
      return { ok: false, state: 'signed-out', detail: `Codex CLI is installed but not signed in${why}.`, setup: SETUP_LOGIN };
    }
    return { ok: false, state: 'unknown', detail: `\`codex login status\` exited with code ${r.code}.`, setup: SETUP_LOGIN };
  }

  buildArgs(req: ProviderRequest, cwd: string): string[] {
    const args = [
      'exec',
      '--json',
      '--ephemeral',
      '--skip-git-repo-check',
      '--ignore-user-config',
      '--sandbox',
      req.textOnly ? 'read-only' : 'workspace-write',
      '-c',
      'approval_policy="never"',
    ];
    if (req.textOnly || !req.allowShell) args.push('-c', 'features.shell_tool=false', '-c', 'features.unified_exec=false');
    args.push('-C', cwd);
    if (req.model) args.push('-m', req.model);
    args.push('-');
    return args;
  }

  async run(req: ProviderRequest): Promise<ProviderResult> {
    const bin = resolveBin(this.bin);
    if (!bin) throw new ProviderError('Codex CLI is not installed. Install it, run `codex login`, then resume.', this.id);
    if (req.textOnly || !req.cwd) return withScratchDir('orchez-codex-', (dir) => this.runIn(bin, req, dir));
    return this.runIn(bin, req, req.cwd);
  }

  private async runIn(bin: string, req: ProviderRequest, cwd: string): Promise<ProviderResult> {
    const emit = (a: ProviderActivity) => req.onActivity?.(a);
    const s = new CodexStream(emit);
    const proc = await runProcess({
      cmd: bin,
      args: this.buildArgs(req, cwd),
      cwd,
      stdin: combinedPrompt(req.system, req.prompt),
      env: envWithout(STRIPPED_ENV),
      signal: req.signal,
      timeoutMs: this.timeoutMs,
      killGraceMs: this.killGraceMs,
      onSpawn: req.onSpawn,
      onLine: (line) => s.line(line),
    }).catch((err: Error) => {
      throw new ProviderError(`Could not start the Codex CLI: ${err.message}`, this.id);
    });

    if (req.signal?.aborted) throw new ProviderError('Stopped', this.id);
    if (proc.aborted) {
      throw new ProviderError(`Codex did not finish within ${formatDuration(this.timeoutMs)} and was stopped. The task is back on the board.`, this.id, true);
    }
    if (s.failed !== null) throw this.explain(s.failed || s.lastError || tail(proc.stderr), s);
    if (proc.code !== 0) throw this.explain(s.lastError || tail(proc.stderr) || tail(proc.stdout) || `exit code ${proc.code}`, s);
    if (!s.completed) {
      if (!s.events) {
        throw new ProviderError(
          `Codex's output could not be read: it sent no JSON events${s.junk ? ` (it printed "${shorten(s.junk, 80)}")` : ''}. Check \`codex --version\`; \`codex update\` may help.`,
          this.id,
        );
      }
      throw this.explain(s.lastError || tail(proc.stderr) || 'Codex stopped before the turn finished.', s);
    }
    const text = s.finalText();
    // A blocked command is normal: the model is told and usually works around it. Only when
    // it then gives up without a report is the sandbox the reason the turn went nowhere.
    if (s.denials.length && !text.includes('<report>')) throw this.explain(`sandbox denied: ${s.denials[0]}`, s);
    if (!text.trim()) throw new ProviderError('Codex finished the turn but sent no reply.', this.id, true);
    return { text, usage: s.usage };
  }

  private explain(message: string, s: CodexStream): ProviderError {
    const { text, retryable } = explainCodexError(message, s.denials);
    return new ProviderError(text, this.id, retryable);
  }
}

/** Turn what Codex said into a sentence a person can act on. Exported for tests. */
export function explainCodexError(raw: string, denials: string[] = []): { text: string; retryable: boolean } {
  const said = shorten(raw.replace(/^error:\s*/i, ''), 200);
  if (/not logged in|codex login|unauthori[sz]ed|\b401\b|refresh token|token (has )?expired|sign in again/i.test(raw)) {
    return { text: 'Codex is not signed in, or its sign-in expired. Run `codex login` in a terminal, choose "Sign in with ChatGPT", then resume the run.', retryable: false };
  }
  if (/usage limit|out of credits|spend cap|quota exceeded/i.test(raw)) {
    return { text: `Your ChatGPT plan's Codex usage limit is used up, so the run is paused. Codex said: "${said}"`, retryable: true };
  }
  if (/rate limit|too many requests|\b429\b/i.test(raw)) {
    return { text: `Codex is being rate limited. Wait a little, then resume. Codex said: "${said}"`, retryable: true };
  }
  if (/at capacity|high demand|overloaded|\b50[23]\b|stream disconnected/i.test(raw)) {
    return { text: `Codex's service is busy or the connection dropped. Resume in a few minutes. Codex said: "${said}"`, retryable: true };
  }
  if (/sandbox denied|operation not permitted|read-only file system|approval is not supported in exec mode|declined/i.test(raw) || denials.length) {
    const what = denials.length ? ` It tried: ${shorten(denials[0], 80)}.` : '';
    return {
      text: `Codex's sandbox blocked something this task needed. Agents can only write inside their own folder and have no network.${what} Allow shell access, or split the task.`,
      retryable: false,
    };
  }
  if (/context window|context length|too long/i.test(raw)) {
    return { text: 'The task grew too large for the model\'s context window. Split it into smaller tasks, then resume.', retryable: false };
  }
  if (/model\b.*\b(not found|does not exist|not supported|unknown|not available)|unknown model|invalid model/i.test(raw)) {
    return { text: `Codex does not accept that model. Clear the model box to use Codex's default, or pick one from \`codex\` → /model. Codex said: "${said}"`, retryable: false };
  }
  return { text: `Codex failed: ${said || 'no details'}`, retryable: true };
}

/** Reads `codex exec --json` events one line at a time. */
class CodexStream {
  events = 0;
  junk = '';
  completed = false;
  /** Message from `turn.failed`; null while the turn has not failed. */
  failed: string | null = null;
  /** Last top-level `error` event. Codex also sends these for retries it recovers from. */
  lastError = '';
  denials: string[] = [];
  messages: string[] = [];
  usage: ProviderResult['usage'] = undefined;
  private steps = 0;

  constructor(private emit: (a: ProviderActivity) => void) {}

  line(line: string) {
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(line);
    } catch {
      // Not ours to show: progress text, a warning from a wrapper script, or a broken line.
      if (!this.junk) this.junk = line;
      return;
    }
    if (!ev || typeof ev !== 'object' || typeof ev.type !== 'string') return;
    this.events++;
    switch (ev.type) {
      case 'thread.started':
        this.emit({ kind: 'status', summary: 'Codex started' });
        break;
      case 'turn.completed': {
        this.completed = true;
        const u = (ev.usage ?? {}) as Record<string, number>;
        this.usage = { inputTokens: u.input_tokens, outputTokens: u.output_tokens, steps: this.steps || undefined };
        break;
      }
      case 'turn.failed': {
        const err = (ev.error ?? {}) as { message?: string };
        this.failed = typeof err.message === 'string' ? err.message : '';
        break;
      }
      case 'error': {
        const msg = typeof ev.message === 'string' ? ev.message : '';
        this.lastError = msg;
        if (msg) this.emit({ kind: 'status', summary: `Codex: ${shorten(msg, 120)}`, detail: msg });
        break;
      }
      case 'item.started':
      case 'item.completed':
        this.item(ev.type, (ev.item ?? {}) as Record<string, unknown>);
        break;
      default:
        break; // turn.started, item.updated and anything newer
    }
  }

  private item(phase: string, item: Record<string, unknown>) {
    const done = phase === 'item.completed';
    switch (item.type) {
      case 'agent_message': {
        if (!done || typeof item.text !== 'string') return;
        this.messages.push(item.text);
        const visible = withoutReport(item.text);
        if (visible) this.emit({ kind: 'text', summary: shorten(visible), detail: visible });
        return;
      }
      case 'command_execution': {
        if (!done) return;
        this.steps++;
        const cmd = String(item.command ?? '');
        const out = String(item.aggregated_output ?? '');
        if (item.status === 'declined' || /operation not permitted|read-only file system|sandbox denied/i.test(out)) {
          this.denials.push(cmd);
          this.emit({ kind: 'status', summary: `Codex's sandbox blocked: ${shorten(cmd, 60)}`, detail: out || undefined });
          return;
        }
        const code = typeof item.exit_code === 'number' && item.exit_code !== 0 ? ` (exit ${item.exit_code})` : '';
        this.emit({ kind: 'tool', summary: `Ran ${shorten(cmd, 60)}${code}`, detail: cmd });
        return;
      }
      case 'file_change': {
        if (!done) return;
        this.steps++;
        const changes = (Array.isArray(item.changes) ? item.changes : []) as { path?: string; kind?: string }[];
        if (item.status === 'failed') {
          this.emit({ kind: 'status', summary: `Could not change ${changes.map((c) => basename(String(c.path ?? ''))).join(', ') || 'files'}` });
          return;
        }
        for (const c of changes) {
          const verb = c.kind === 'add' ? 'Wrote' : c.kind === 'delete' ? 'Deleted' : 'Edited';
          this.emit({ kind: 'tool', summary: `${verb} ${basename(String(c.path ?? 'a file'))}` });
        }
        return;
      }
      case 'mcp_tool_call':
        if (done) this.emit({ kind: 'tool', summary: `Used ${String(item.server ?? 'a tool')}.${String(item.tool ?? '')}` });
        return;
      case 'web_search':
        if (done) this.emit({ kind: 'tool', summary: `Searched the web for "${shorten(String(item.query ?? ''), 50)}"` });
        return;
      case 'todo_list':
        if (!done) this.emit({ kind: 'tool', summary: 'Updated its checklist' });
        return;
      case 'error':
        if (done && typeof item.message === 'string') this.emit({ kind: 'status', summary: `Codex warning: ${shorten(item.message, 120)}`, detail: item.message });
        return;
      default:
        return; // reasoning, tool_call, collab_tool_call, ...
    }
  }

  /** The reply to hand to the protocol parser: the last message with a report, or everything said. */
  finalText(): string {
    for (let i = this.messages.length - 1; i >= 0; i--) if (this.messages[i].includes('<report>')) return this.messages[i];
    return this.messages.join('\n\n');
  }
}
