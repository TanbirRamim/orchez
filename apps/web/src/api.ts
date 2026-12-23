import type { Agent, HandBack, Message, ProjectEnv, Run, RunEvent, RunSettings, RunSnapshot, Task } from '@orchez/core/types';

export interface ProviderInfo {
  id: string;
  label: string;
  kind: 'chat' | 'agentic';
  billing: 'api-key' | 'subscription-cli' | 'local' | 'none';
  defaultModel: string | null;
  experimental: boolean;
  /** Has a free "Test connection" check. */
  testable: boolean;
  availability: {
    ok: boolean;
    detail: string;
    /** Subscription CLIs: installed and signed in, not installed, or not signed in. */
    state?: 'ready' | 'not-installed' | 'signed-out' | 'unknown';
    /** What to do to make it ready. Text in `backticks` is a command. */
    setup?: { steps: string[]; docsUrl?: string };
  };
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      headers: { 'x-orchez': '1', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError('Cannot reach the Orchez daemon on this machine.', 0);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError((data as { error?: string }).error ?? `Request failed (${res.status})`, res.status);
  return data as T;
}

export const api = {
  providers: () => call<ProviderInfo[]>('GET', '/api/providers'),
  testProvider: (id: string) => call<{ ok: boolean; detail: string }>('POST', `/api/providers/${encodeURIComponent(id)}/test`),
  runs: () => call<Run[]>('GET', '/api/runs'),
  run: (id: string) => call<RunSnapshot>('GET', `/api/runs/${id}`),
  createRun: (b: { task: string; providerId: string; model?: string; teamSize?: number; settings?: Partial<RunSettings>; project?: string }) =>
    call<Run>('POST', '/api/runs', b),
  /** Can a run work in this folder? What Orchez found there, or why not (as the error). */
  inspectProject: (path: string) => call<ProjectInfo>('POST', '/api/projects/inspect', { path }),
  recentProjects: () => call<{ root: string; name: string; lastUsed: number }[]>('GET', '/api/projects/recent'),
  changes: (id: string) => call<ProjectChanges>('GET', `/api/runs/${id}/changes`),
  fileDiff: (id: string, path: string) => call<FileDiff>('GET', `/api/runs/${id}/diff?path=${encodeURIComponent(path)}`),
  /** Make (or move) the branch in the person's repository with what the team merged so far. */
  handBack: (id: string) => call<{ handback: HandBack | null }>('POST', `/api/runs/${id}/handback`),
  usage: (id: string) => call<RunUsage>('GET', `/api/runs/${id}/usage`),
  updateRun: (id: string, b: { title?: string; settings?: Partial<RunSettings> }) => call<Run>('PATCH', `/api/runs/${id}`, b),
  /** Start or continue; `addTurns` raises a used-up budget by that many. */
  start: (id: string, addTurns?: number) => call<Run>('POST', `/api/runs/${id}/start`, addTurns ? { addTurns } : undefined),
  pause: (id: string) => call<Run>('POST', `/api/runs/${id}/pause`),
  /** Plan a run again after its planning failed (no team was written yet). */
  replan: (id: string) => call<Run>('POST', `/api/runs/${id}/plan`),
  stop: (id: string) => call<Run>('POST', `/api/runs/${id}/stop`),
  updateAgent: (id: string, agentId: string, b: Partial<Pick<Agent, 'name' | 'role' | 'prompt' | 'providerId' | 'model' | 'rev'>>) =>
    call<Agent>('PATCH', `/api/runs/${id}/agents/${agentId}`, b),
  addAgent: (id: string, b: { name: string; role?: string }) => call<Agent>('POST', `/api/runs/${id}/agents`, b),
  removeAgent: (id: string, agentId: string) => call<{ ok: true }>('DELETE', `/api/runs/${id}/agents/${agentId}`),
  addTask: (id: string, b: { title: string; description?: string; assignee?: string | null; reviewer?: string | null }) =>
    call<Task>('POST', `/api/runs/${id}/tasks`, b),
  updateTask: (id: string, taskId: string, b: Partial<Pick<Task, 'status' | 'assignee' | 'reviewer' | 'title' | 'description'>>) =>
    call<Task>('PATCH', `/api/runs/${id}/tasks/${taskId}`, b),
  message: (id: string, b: { to: string; body: string }) => call<Message>('POST', `/api/runs/${id}/messages`, b),
  answer: (id: string, taskId: string, body: string) => call<Task>('POST', `/api/runs/${id}/tasks/${taskId}/answer`, { body }),
  deleteRun: (id: string) => call<{ ok: true; folderRemoved: boolean }>('DELETE', `/api/runs/${id}`),
  openResult: (id: string) => call<{ ok: true; path: string }>('POST', `/api/runs/${id}/open`),
  resultFiles: (id: string) => call<ResultFile[]>('GET', `/api/runs/${id}/files`),
  resultFile: (id: string, path: string) => call<ResultFilePreview>('GET', `/api/runs/${id}/file?path=${encodeURIComponent(path)}`),
  report: (id: string) => call<RunCheckReport>('GET', `/api/runs/${id}/report`),
  /** A page try's screenshot, for an <img>. */
  shotUrl: (id: string, check: string, shot: string) => `/api/runs/${encodeURIComponent(id)}/checks/${encodeURIComponent(check)}/${encodeURIComponent(shot)}`,
  /** Serve the result folder read-only on its own 127.0.0.1 port; returns the page's address. */
  openSite: (id: string) => call<{ url: string; page: string }>('POST', `/api/runs/${id}/site`),
  health: () => call<{ ok: boolean; version: string; allowShell: boolean }>('GET', '/api/health'),
};

export type CheckMethod = 'executed' | 'interacted' | 'rendered' | 'read' | 'none';

/** Steps Orchez tried on the page for a check, with a screenshot after each. */
export interface PageTry {
  /** The screenshots' folder: GET /api/runs/:id/checks/:id/:shot. */
  id: string | null;
  entry: string;
  outcome: 'passed' | 'failed' | 'error' | 'invalid';
  error: string | null;
  steps: { n: number; label: string; ok: boolean; error?: string; shot: string | null }[];
  skipped: number;
}

export interface CheckedTask {
  taskId: string;
  title: string;
  by: string | null;
  method: CheckMethod;
  how: string;
  stated: boolean;
  downgraded: string | null;
  /** The check relied on a recorded run of the test suite on exactly this code. */
  reused?: { by: string; command: string; commit: string; counts: string };
  /** A final check skipped because this task's review already ran the work on the same code. */
  coveredBy?: string;
  interaction?: PageTry | null;
  /** Nobody reviewed it (or its review only read it): the final check that covered it. */
  inFinalCheck?: string | null;
}

/**
 * Something to read before relying on the result: a check's reservation, flaky or new test
 * failures. Blocking and worth-a-look notes make the result amber; info notes are folded away.
 * Older daemons send no level: treat that as worth a look.
 */
export interface RunNote {
  kind: 'concern' | 'flaky' | 'new-failures' | 'untested' | 'acceptance' | 'hygiene' | 'proof';
  level?: 'blocking' | 'worth-a-look' | 'info';
  taskId?: string;
  by?: string;
  text: string;
}

/** One run of the project's test command, as Orchez recorded it. */
export interface SuiteRecord {
  command: string;
  commit: string;
  by: string;
  outcome: 'passed' | 'failed' | 'error';
  counts: { passed: number | null; failed: number; errors: number; skipped: number } | null;
  failing: string[];
  why?: string;
}

export interface SuiteSummary {
  command: string;
  baseline: SuiteRecord | null;
  alreadyFailing: string[];
  final: { record: SuiteRecord; verdict: { state: 'passed' | 'known-failures' | 'new-failures' | 'unknown'; newFailures: string[]; known: string[] } } | null;
  flaky: string[];
}

/** One acceptance criterion the planner set, and what the latest check said about it. */
export interface AcceptanceItem {
  id: string;
  text: string;
  state: 'met' | 'not-met' | 'open';
  evidence: string | null;
  by: string | null;
  taskId: string | null;
}

/** The Python versions and checkers Orchez prepared for the team. */
export interface Toolchain {
  pythons: { version: string; packages: boolean }[];
  tools: string[];
  notes: string[];
}

/** GET /api/runs/:id/report: what was checked and how, what wasn't, and what the team asks. */
export interface RunCheckReport {
  tested: boolean;
  verified: CheckedTask[];
  notVerified: CheckedTask[];
  requests: { from: string; taskId: string | null; body: string; at: number }[];
  /** What to read before relying on the result: amber unless every one is info. */
  notes: RunNote[];
  /** The project's test suite before the run and on the final code (project runs with a test command). */
  suite: SuiteSummary | null;
  /** Every try on the page, oldest first, including the ones that sent work back. */
  tries?: (PageTry & { taskId: string; by: string | null; at: number })[];
  /** What reviewers and checkers wrote beside an approval, for the person. Never sent back. */
  remarks?: { taskId: string; by: string | null; text: string; at: number }[];
  /** The result's web page (index.html), if it has one. */
  page: string | null;
  /** What the finished job must do, ticked by the checks (older daemons leave it out). */
  acceptance?: AcceptanceItem[];
  toolchain?: Toolchain | null;
  abilities: { checksRunCode: 'none' | 'sandbox' | 'unconfined'; workRunsCode: 'none' | 'sandbox' | 'unconfined'; pageCheck: boolean } | null;
}

/** POST /api/projects/inspect: a folder a run can work in. */
export interface ProjectInfo {
  root: string;
  name: string;
  subdir: string | null;
  head: string;
  branch: string | null;
  files: number;
  untracked: number;
  submodules: string[];
  envs: ProjectEnv[];
  testCommand: string | null;
  warnings: string[];
}

export interface ChangedFile {
  path: string;
  status: 'A' | 'M' | 'D' | 'T';
  additions: number | null;
  deletions: number | null;
  /** When the file is a symbolic link: where it points. */
  link?: string;
}

/** GET /api/runs/:id/changes: what the team changed in the person's project, and where it went back. */
export interface ProjectChanges {
  base: string;
  files: ChangedFile[];
  handback: HandBack | null;
  steps: string[];
}

export interface FileDiff {
  path: string;
  diff: string | null;
  reason?: string;
}

/** GET /api/runs/:id/usage: planning plus every agent turn. Costs are what the providers reported. */
export interface RunUsage {
  costUsd: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  planning: { costUsd: number | null; inputTokens: number | null; outputTokens: number | null; ms: number | null };
  turns: number;
  turnMs: number;
  agents: { agentId: string; turns: number; costUsd: number | null; ms: number }[];
  billing: ProviderInfo['billing'] | null;
}

export interface ResultFile {
  path: string;
  size: number;
  /** Last change, in ms. */
  mtime?: number;
}

export interface ResultFilePreview extends ResultFile {
  text: string | null;
  reason?: string;
}

/** Follow a run's events. EventSource reconnects by itself and resumes from Last-Event-ID. */
export function followEvents(runId: string, after: number, onEvent: (e: RunEvent) => void, onState: (live: boolean) => void) {
  const es = new EventSource(`/api/runs/${runId}/events?after=${after}`);
  es.addEventListener('event', (m) => onEvent(JSON.parse((m as MessageEvent).data)));
  es.onopen = () => onState(true);
  es.onerror = () => onState(false);
  return () => es.close();
}
