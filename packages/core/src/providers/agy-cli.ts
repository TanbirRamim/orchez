import { basename } from 'node:path';
import type { CodeAccess, Provider, ProviderActivity, ProviderAvailability, ProviderRequest, ProviderResult, ProviderSetup } from './types.ts';
import { ProviderError } from './types.ts';
import { resolveBin, runProcess, shorten } from './util.ts';
import { combinedPrompt, envWithout, formatDuration, tail, withoutReport, withScratchDir } from './cli-shared.ts';
import type { CliProviderOptions } from './codex-cli.ts';

/**
 * Google Antigravity CLI in headless mode (stream-json in and out), signed in with the person's Google
 * AI plan. Antigravity replaced the Gemini CLI as the subscription path in 2026, and its
 * terms explicitly allow headless use and being called from another harness.
 *
 * Built from the official docs, not from a real run (we have no plan to test with):
 * - https://antigravity.google/docs/cli/headless (`-p`, `--output-format stream-json`, events, status values, exit codes)
 * - https://antigravity.google/docs/cli/reference (flags; `agy login --status` exits 0 when signed in, 1 otherwise)
 * - https://antigravity.google/docs/cli/modes (`--mode accept-edits` and `auto`)
 * - https://antigravity.google/docs/install (cached Google sign-in; `GEMINI_API_KEY` only with `modelProvider: "gemini"`)
 * - https://github.com/google-antigravity/antigravity-cli/issues/76 (headless bugs fixed in 1.1.1)
 *
 * What we pass and why:
 * - `--output-format stream-json`: one JSON event per line (`init`, `step_update`, `result`).
 * - `--mode accept-edits`: workspace file edits are approved, commands are not. With shell
 *   access allowed, `--mode auto --sandbox`: commands run in Antigravity's terminal sandbox.
 *   Never `--dangerously-skip-permissions`.
 * - `--disable-slash-commands`, so a job card that starts with "/" is not read as a command.
 * - `--input-format stream-json`: the job card and briefing go over stdin as one
 *   `{"event":"user"}` line, never as a `-p` argument. Arguments are visible to every user
 *   of the machine (`ps`) and Linux refuses one over 128 KiB; the Claude Code adapter keeps
 *   its job card out of argv for the same reason. The docs say this mode needs
 *   `--output-format stream-json` and reads prompts only from stdin.
 * - stdin is always closed after that one line, which ends the session (and before 1.1.1
 *   an open stdin made `agy` hang).
 *
 * Assumption, until a real run confirms it: if the CLI ignores `--output-format` and prints
 * plain text (an old version), that text is used as the reply. An exit code of 0 with no
 * output at all is treated as a failure, because before 1.1.1 that is how server-side
 * errors (often an exhausted quota) looked.
 *
 * What we never do: read or copy the CLI's keyring login, or call Google ourselves.
 * GEMINI_API_KEY and GOOGLE_API_KEY are removed from the child's environment so a key set for the Gemini API
 * provider can't move these runs to metered billing.
 */
export const AGY_DOCS = {
  install: 'https://antigravity.google/docs/install',
  headless: 'https://antigravity.google/docs/cli/headless',
};

const SETUP_INSTALL: ProviderSetup = {
  steps: [
    'Install the Antigravity CLI from Google\'s install page (choose the CLI tab)',
    'Run `agy` once in a terminal and sign in with your Google account',
  ],
  docsUrl: AGY_DOCS.install,
};
const SETUP_LOGIN: ProviderSetup = {
  steps: ['Run `agy login` in a terminal and sign in with your Google account', 'Over SSH, use `agy login --no-browser`'],
  docsUrl: AGY_DOCS.install,
};

/** Both names Google's SDKs read a Gemini API key from; Orchez's own Gemini provider accepts both too. */
const STRIPPED_ENV = ['GEMINI_API_KEY', 'GOOGLE_API_KEY'];

export class AgyCliProvider implements Provider {
  id = 'agy-cli';
  label = 'Antigravity (your Google AI plan)';
  kind = 'agentic' as const;
  billing = 'subscription-cli' as const;
  /** Not yet run against the real Antigravity CLI. Stays experimental until a real run passes. */
  experimental = true;
  defaultModel: string | null = null; // whatever the person's Antigravity defaults to
  private timeoutMs: number;
  private killGraceMs: number;

  constructor(
    private bin = process.env.ORCHEZ_AGY_BIN || 'agy',
    opts: CliProviderOptions = {},
  ) {
    this.timeoutMs = opts.timeoutMs ?? 20 * 60_000;
    this.killGraceMs = opts.killGraceMs ?? 3000;
  }

  /**
   * The docs only name `run_command`, not the file tools Antigravity has in `accept-edits`
   * mode, and it has never run here. Until a real run shows it can open files, its briefing
   * carries the files' text, like a chat model's. That costs tokens, never correctness.
   */
  readsFiles(): boolean {
    return false;
  }

  /**
   * Commands run only with the person's shell access. Antigravity then runs them in its own
   * terminal sandbox (`--mode auto --sandbox`), but that is not confined the way Claude Code's
   * sandbox is for reads, so it counts as unconfined.
   */
  codeAccess({ allowShell }: { allowShell: boolean }): CodeAccess {
    return allowShell ? 'unconfined' : 'none';
  }

  async available(): Promise<ProviderAvailability> {
    const path = resolveBin(this.bin);
    if (!path) return { ok: false, state: 'not-installed', detail: 'Antigravity CLI is not installed.', setup: SETUP_INSTALL };
    const r = await runProcess({ cmd: path, args: ['login', '--status'], env: envWithout(STRIPPED_ENV), timeoutMs: 15_000 }).catch(
      (err: Error) => err,
    );
    if (r instanceof Error) return { ok: false, state: 'unknown', detail: `Could not run the Antigravity CLI: ${shorten(r.message, 160)}`, setup: SETUP_INSTALL };
    if (r.aborted) return { ok: false, state: 'unknown', detail: '`agy login --status` did not answer within 15s.', setup: SETUP_LOGIN };
    // The docs define only the exit code, so the output is never shown (it may name the account).
    if (r.code === 0) return { ok: true, state: 'ready', detail: 'Signed in with Google' };
    if (r.code === 1) return { ok: false, state: 'signed-out', detail: 'Antigravity CLI is installed but not signed in.', setup: SETUP_LOGIN };
    return {
      ok: false,
      state: 'unknown',
      detail: `\`agy login --status\` exited with code ${r.code}. Your Antigravity CLI may be too old; run \`agy update\`.`,
      setup: SETUP_LOGIN,
    };
  }

  /** Arguments and stdin for one call. Exported shape for tests. */
  buildInvocation(req: ProviderRequest): { args: string[]; stdin: string } {
    const prompt = combinedPrompt(req.system, req.prompt);
    const shell = !req.textOnly && !!req.allowShell;
    const args = ['--output-format', 'stream-json', '--mode', shell ? 'auto' : 'accept-edits'];
    if (shell) args.push('--sandbox');
    args.push('--disable-slash-commands');
    if (req.model) args.push('--model', req.model);
    args.push('--input-format', 'stream-json');
    return { args, stdin: JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n' };
  }

  async run(req: ProviderRequest): Promise<ProviderResult> {
    const bin = resolveBin(this.bin);
    if (!bin) throw new ProviderError('Antigravity CLI is not installed. Install it, run `agy` once and sign in with Google, then resume.', this.id);
    if (req.textOnly || !req.cwd) return withScratchDir('orchez-agy-', (dir) => this.runIn(bin, req, dir));
    return this.runIn(bin, req, req.cwd);
  }

  private async runIn(bin: string, req: ProviderRequest, cwd: string): Promise<ProviderResult> {
    const emit = (a: ProviderActivity) => req.onActivity?.(a);
    const s = new AgyStream(emit);
    const { args, stdin } = this.buildInvocation(req);
    const proc = await runProcess({
      cmd: bin,
      args,
      cwd,
      stdin,
      env: envWithout(STRIPPED_ENV),
      signal: req.signal,
      timeoutMs: this.timeoutMs,
      killGraceMs: this.killGraceMs,
      onSpawn: req.onSpawn,
      onLine: (line) => s.line(line),
    }).catch((err: Error) => {
      throw new ProviderError(`Could not start the Antigravity CLI: ${err.message}`, this.id);
    });

    if (req.signal?.aborted) throw new ProviderError('Stopped', this.id);
    if (proc.aborted) {
      throw new ProviderError(`Antigravity did not finish within ${formatDuration(this.timeoutMs)} and was stopped. The task is back on the board.`, this.id, true);
    }
    // Soft-denied tools exit 0 with a notice on stderr; show it so a missing file has a reason.
    for (const notice of permissionNotices(proc.stderr)) emit({ kind: 'status', summary: `Antigravity skipped an action: ${shorten(notice, 110)}`, detail: notice });

    const res = s.result;
    if (res) {
      const status = String(res.status ?? '');
      if (status !== 'SUCCESS') throw this.explain(status, String(res.error ?? '') || tail(proc.stderr));
      const text = typeof res.response === 'string' && res.response.trim() ? res.response : s.streamedText();
      if (!text.trim()) throw new ProviderError('Antigravity finished the turn but sent no reply.', this.id, true);
      return { text, usage: s.usage(res) };
    }
    if (proc.code !== 0) throw this.explain('', tail(proc.stderr) || tail(proc.stdout) || `exit code ${proc.code}`);
    // A clean exit without a result event. The docs say every stream ends with one.
    if (s.broken) {
      throw new ProviderError('Antigravity\'s output could not be read: its JSON events were cut off or garbled. Run `agy update`, then resume.', this.id, true);
    }
    if (s.events > 0) {
      // Keep a finished report if one arrived; anything less is a turn cut short.
      const text = s.streamedText();
      if (text.includes('<report>')) return { text, usage: s.usage(null) };
      throw new ProviderError('Antigravity stopped before the turn finished and sent no result.', this.id, true);
    }
    // Plain text: an older CLI that ignored --output-format (see the assumption above).
    const plain = s.plainText().trim();
    if (plain) {
      emit({ kind: 'status', summary: 'Antigravity answered in plain text, not JSON events; using it as the reply' });
      return { text: plain };
    }
    const why = tail(proc.stderr);
    if (why) throw this.explain('', why);
    throw new ProviderError(
      'Antigravity exited without any output. Versions before 1.1.1 did this when a request failed (often a used-up quota). Run `agy update`, check `agy usage`, then resume.',
      this.id,
      true,
    );
  }

  private explain(status: string, message: string): ProviderError {
    const { text, retryable } = explainAgyError(status, message);
    return new ProviderError(text, this.id, retryable);
  }
}

/** Turn a result status and error text into a sentence a person can act on. Exported for tests. */
export function explainAgyError(status: string, raw: string): { text: string; retryable: boolean } {
  const said = shorten(raw, 180);
  if (/authentication required|not signed in|not logged in|sign in|unauthenticated|\b401\b|login/i.test(raw)) {
    return { text: 'Antigravity is not signed in. Run `agy login` in a terminal and sign in with Google, then resume the run.', retryable: false };
  }
  if (/GEMINI_API_KEY/.test(raw)) {
    return {
      text: 'Antigravity is set to use a Gemini API key (modelProvider "gemini" in its settings). Orchez runs it only on your Google sign-in. Remove modelProvider, or use the Google Gemini API provider instead.',
      retryable: false,
    };
  }
  if (/resource_exhausted|quota|\b429\b|rate limit|usage limit/i.test(raw)) {
    return { text: `Your Google AI plan's Antigravity quota is used up for now, so the run is paused. Check \`agy usage\`. Antigravity said: "${said}"`, retryable: true };
  }
  if (/invalid model selection|not recognized as a known model|unknown model/i.test(raw)) {
    return { text: 'Antigravity does not know that model. Run `agy models` for the list, or clear the model box to use your default.', retryable: false };
  }
  if (/sandbox/i.test(raw)) {
    return { text: `Antigravity's terminal sandbox is not available on this machine, which shell access needs. Turn shell access off, or see Antigravity's sandbox docs. Antigravity said: "${said}"`, retryable: false };
  }
  if (/unavailable|\b50[03]\b|overloaded|deadline exceeded/i.test(raw)) {
    return { text: `Antigravity's service is busy or unreachable. Resume in a few minutes. Antigravity said: "${said}"`, retryable: true };
  }
  if (status === 'CANCELED' || status === 'INTERRUPTED') return { text: 'Antigravity\'s run was interrupted before it finished.', retryable: true };
  if (status === 'WAITING') {
    return { text: 'Antigravity stopped to wait for input, which headless mode cannot give (usually a permission prompt). Allow shell access or simplify the task.', retryable: false };
  }
  const prefix = status && status !== 'ERROR' ? `Antigravity ended with status ${status}` : 'Antigravity failed';
  return { text: `${prefix}: ${said || 'no details'}`, retryable: true };
}

/** Lines on stderr that look like a soft-denied tool (the docs say it "names the tool and how to allow it"). */
function permissionNotices(stderr: string): string[] {
  return stderr
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => /permission|denied|not allowed|requires approval/i.test(l))
    .slice(0, 3);
}

/** Reads `agy --output-format stream-json` events one line at a time. */
class AgyStream {
  events = 0;
  /** Lines that looked like JSON events but could not be read. */
  broken = 0;
  result: Record<string, unknown> | null = null;
  private plain: string[] = [];
  /** Text of each agent_response step, in step order. */
  private responses = new Map<number, string>();
  private tools = 0;

  constructor(private emit: (a: ProviderActivity) => void) {}

  line(line: string) {
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(line);
    } catch {
      if (line.startsWith('{')) this.broken++;
      else this.plain.push(line);
      return;
    }
    if (!ev || typeof ev !== 'object' || typeof ev.event !== 'string') {
      this.broken++;
      return;
    }
    this.events++;
    if (ev.event === 'init') {
      const init = (ev.init ?? {}) as Record<string, unknown>;
      this.emit({ kind: 'status', summary: `Antigravity started${typeof init.model === 'string' ? ` (${init.model})` : ''}` });
      if (init.permission_mode === 'always-proceed') {
        this.emit({ kind: 'status', summary: 'Antigravity is auto-approving every action (always-proceed), because of its own settings' });
      }
    } else if (ev.event === 'step_update') {
      this.step((ev.step_update ?? {}) as Record<string, unknown>);
    } else if (ev.event === 'result') {
      // In a streamed session each turn ends with a result; we send one turn, so the last one wins.
      this.result = (ev.result ?? {}) as Record<string, unknown>;
    }
  }

  private step(st: Record<string, unknown>) {
    const idx = typeof st.step_index === 'number' ? st.step_index : -1;
    const done = st.state === 'DONE';
    if (st.step_type === 'agent_response') {
      if (typeof st.text_delta === 'string') this.responses.set(idx, (this.responses.get(idx) ?? '') + st.text_delta);
      const full = this.responses.get(idx) ?? '';
      const visible = withoutReport(full);
      if (done && visible) this.emit({ kind: 'text', summary: shorten(visible), detail: visible });
    } else if (st.step_type === 'tool' && done) {
      this.tools++;
      const info = (st.tool_info ?? {}) as { name?: string; parameters?: Record<string, unknown>; error?: { message?: string } };
      const name = String(st.tool_name ?? info.name ?? 'a tool');
      if (info.error) {
        this.emit({ kind: 'status', summary: `${name} failed: ${shorten(String(info.error.message ?? ''), 100)}` });
        return;
      }
      this.emit({ kind: 'tool', ...describeAgyTool(name, info.parameters ?? {}) });
    }
  }

  streamedText(): string {
    return [...this.responses.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, t]) => t)
      .join('');
  }

  plainText(): string {
    return this.plain.join('\n');
  }

  usage(res: Record<string, unknown> | null): ProviderResult['usage'] {
    const u = (res?.usage ?? {}) as Record<string, number>;
    return { inputTokens: u.input_tokens, outputTokens: u.output_tokens, steps: this.tools || undefined };
  }
}

/** Antigravity's tool names, from the docs' examples (`run_command`, `write_to_file`) plus a fallback. */
export function describeAgyTool(name: string, params: Record<string, unknown>): { summary: string; detail?: string } {
  const pathParam = ['TargetFile', 'AbsolutePath', 'FilePath', 'Path', 'path', 'file_path'].map((k) => params[k]).find((v) => typeof v === 'string') as string | undefined;
  const file = pathParam ? basename(pathParam) : '';
  if (name === 'run_command') {
    const cmd = String(params.CommandLine ?? params.command ?? '');
    return { summary: `Ran ${shorten(cmd, 60)}`, detail: cmd };
  }
  if (/write|create/i.test(name)) return { summary: `Wrote ${file || 'a file'}` };
  if (/edit|replace/i.test(name)) return { summary: `Edited ${file || 'a file'}` };
  if (/view|read/i.test(name)) return { summary: `Read ${file || 'a file'}` };
  if (/search|grep|find/i.test(name)) return { summary: 'Searched the files' };
  return { summary: `Used ${name}` };
}
