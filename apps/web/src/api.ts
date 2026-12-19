import type { Agent, Message, Run, RunEvent, RunSettings, RunSnapshot, Task } from '@orchez/core/types';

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
  createRun: (b: { task: string; providerId: string; model?: string; teamSize?: number; settings?: Partial<RunSettings> }) =>
    call<Run>('POST', '/api/runs', b),
  updateRun: (id: string, b: { title?: string; settings?: Partial<RunSettings> }) => call<Run>('PATCH', `/api/runs/${id}`, b),
  start: (id: string) => call<Run>('POST', `/api/runs/${id}/start`),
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
  deleteRun: (id: string) => call<{ ok: true; folderRemoved: boolean }>('DELETE', `/api/runs/${id}`),
  openResult: (id: string) => call<{ ok: true; path: string }>('POST', `/api/runs/${id}/open`),
  resultFiles: (id: string) => call<ResultFile[]>('GET', `/api/runs/${id}/files`),
  resultFile: (id: string, path: string) => call<ResultFilePreview>('GET', `/api/runs/${id}/file?path=${encodeURIComponent(path)}`),
  health: () => call<{ ok: boolean; version: string; allowShell: boolean }>('GET', '/api/health'),
};

export interface ResultFile {
  path: string;
  size: number;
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
