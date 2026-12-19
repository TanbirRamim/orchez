/**
 * A provider is anything that can turn a system prompt plus a user prompt into text.
 *
 * There are two kinds:
 * - `chat`: plain text in, text out (API keys, Ollama, the mock). The engine applies
 *   file changes the model returns as <file> blocks.
 * - `agentic`: an installed coding CLI (Claude Code, Codex, Antigravity) that edits files in
 *   `cwd` with its own tools. The engine only reads its final report.
 */
export type ProviderKind = 'chat' | 'agentic';

export interface ProviderActivity {
  /** 'tool' = the agent used a tool, 'text' = it said something, 'status' = lifecycle note. */
  kind: 'tool' | 'text' | 'status';
  summary: string;
  detail?: string;
}

export interface ProviderRequest {
  system: string;
  prompt: string;
  /** Working directory for agentic providers. Chat providers ignore it. */
  cwd?: string;
  model?: string | null;
  /** Upper bound on tool-use steps for agentic providers. */
  maxSteps?: number;
  /** Allow shell commands (agentic providers only). */
  allowShell?: boolean;
  /** Planner calls set this: no tools, one reply. */
  textOnly?: boolean;
  signal?: AbortSignal;
  onActivity?: (activity: ProviderActivity) => void;
  /** CLI providers report the pid of the process they started (a process-group leader). */
  onSpawn?: (pid: number) => void;
}

export interface ProviderUsage {
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
  steps?: number;
}

export interface ProviderResult {
  text: string;
  usage?: ProviderUsage;
}

/**
 * Where a provider stands on this machine. Subscription CLIs report the first three;
 * `unknown` means the check itself could not give an answer (it timed out, or the CLI
 * is too old to have a status command).
 */
export type ProviderState = 'ready' | 'not-installed' | 'signed-out' | 'unknown';

/** What the person has to do before a provider can be used, shown next to it in the picker. */
export interface ProviderSetup {
  /** Steps in order. Text in `backticks` is a command to type. */
  steps: string[];
  /** The vendor's own guide for this step. */
  docsUrl?: string;
}

export interface ProviderAvailability {
  ok: boolean;
  detail: string;
  state?: ProviderState;
  setup?: ProviderSetup;
}

export interface Provider {
  id: string;
  label: string;
  kind: ProviderKind;
  /** How the user pays: an API key, their own subscription through an official CLI, local, or nothing. */
  billing: 'api-key' | 'subscription-cli' | 'local' | 'none';
  defaultModel: string | null;
  /** Wired up but not yet verified end to end against the real service. */
  experimental?: boolean;
  available(): Promise<ProviderAvailability>;
  /**
   * Optional: prove the setup works with a free request (API-key providers list models).
   * Must never throw and never spend tokens; reports problems as `ok: false`.
   */
  testConnection?(): Promise<ProviderAvailability>;
  /**
   * Agentic providers only: can the agent open files in its folder with its own tools on
   * a turn with these settings? When it can't, the briefing carries the files' text, as it
   * does for chat providers. Leave it out when the answer is always yes.
   */
  readsFiles?(opts: { allowShell: boolean }): boolean;
  run(req: ProviderRequest): Promise<ProviderResult>;
}

/**
 * True if an agent on this provider can read its worktree by itself. Chat providers never
 * can; an agentic CLI can unless it says otherwise (Codex reads files through its shell tool,
 * so with shell access off it has no way to open them).
 */
export function canReadFiles(provider: Pick<Provider, 'kind' | 'readsFiles'>, allowShell: boolean): boolean {
  if (provider.kind !== 'agentic') return false;
  return provider.readsFiles ? provider.readsFiles({ allowShell }) : true;
}

export class ProviderError extends Error {
  constructor(
    message: string,
    readonly providerId: string,
    readonly retryable = false,
  ) {
    super(message);
    this.name = 'ProviderError';
  }
}
