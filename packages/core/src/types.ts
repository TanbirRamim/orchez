// Shared domain types. Everything the daemon, CLI and web UI exchange lives here.

export type RunStatus =
  | 'planning' // the planner is drafting a team
  | 'draft' // team proposed, waiting for the user to review and start
  | 'running'
  | 'paused'
  | 'done' // every task on the board is done
  | 'stopped' // stopped by the user or by the turn budget
  | 'failed';

export interface RunSettings {
  /** Total agent turns the run may spend before it stops itself. */
  maxTurns: number;
  /** How many times a task can bounce between review and fix before it is marked blocked. */
  maxFixCycles: number;
  /** How many agents may work at the same time. */
  parallel: number;
  /** Tool-use steps one agent turn may take (only for agentic CLI providers). */
  agentMaxSteps: number;
  /**
   * Let agentic CLI providers run shell commands. Off by default. The commands are not
   * confined to the worktree: they run as the user, with the user's permissions.
   */
  allowShell: boolean;
  /**
   * Let reviews and check tasks verify for real: Orchez opens web pages in headless Chrome
   * for them, and on providers with a sandbox (Claude Code) they may run code inside it,
   * confined to their own folder, with no network. On by default.
   */
  verify: boolean;
}

export const DEFAULT_SETTINGS: RunSettings = {
  maxTurns: 24,
  maxFixCycles: 2,
  parallel: 2,
  agentMaxSteps: 12,
  allowShell: false,
  verify: true,
};

export interface Run {
  id: string;
  title: string;
  task: string;
  status: RunStatus;
  providerId: string;
  model: string | null;
  workspace: string;
  settings: RunSettings;
  turnsUsed: number;
  /** Why the run is in its current state, in plain words (e.g. "Waiting for you: T3 is blocked"). */
  statusNote: string | null;
  createdAt: number;
  updatedAt: number;
  owner: string | null;
  heartbeatAt: number | null;
  /**
   * For a finished run: did any check run the work or open the page? False shows as
   * "Done, not tested". Null while the run isn't done.
   */
  tested: boolean | null;
}

export type AgentStatus = 'idle' | 'working' | 'removed';

export interface Agent {
  id: string; // slug, unique within a run
  runId: string;
  name: string;
  /** One-line role, shown on the card. */
  role: string;
  /** The full system prompt. Single source of truth; the summary view edits sections of it. */
  prompt: string;
  /** Optional per-agent provider override. Null means "use the run's provider". */
  providerId: string | null;
  model: string | null;
  status: AgentStatus;
  position: number;
  /** Bumped on every edit of the job card. Turns record the rev they ran with. */
  rev: number;
  turns: number;
  /** Id of the last message this agent has seen. */
  inboxCursor: number;
  currentTaskId: string | null;
}

export type TaskStatus = 'todo' | 'doing' | 'review' | 'changes' | 'done' | 'blocked';

/** 'work' produces something; 'check' tests or checks work that others produced (the final check). */
export type TaskKind = 'work' | 'check';

export interface Task {
  id: string; // T1, T2 ...
  runId: string;
  title: string;
  description: string;
  kind: TaskKind;
  assignee: string | null;
  reviewer: string | null;
  status: TaskStatus;
  dependsOn: string[];
  /** Review/fix round trips so far. */
  attempts: number;
  /** Latest note from a reviewer, a blocker reason or the agent's own summary. */
  note: string | null;
  /**
   * A question to the person that is still open. While it is open the task can't be done:
   * it waits under "Needs you" until the person answers it.
   */
  question: string | null;
  /** The person's answers on this task, oldest first. Every later briefing in the run shows them. */
  answers: TaskAnswer[];
  createdBy: string; // 'planner' | 'user' | agent id
  position: number;
  updatedAt: number;
}

export interface TaskAnswer {
  question: string;
  answer: string;
  at: number;
}

export interface Message {
  id: number;
  runId: string;
  from: string; // agent id, 'user' or 'system'
  to: string; // agent id or 'all'
  body: string;
  taskId: string | null;
  createdAt: number;
}

export type EventType =
  | 'run.created'
  | 'run.planned'
  | 'run.status'
  | 'run.updated'
  | 'run.recovered'
  | 'run.warning'
  | 'agent.added'
  | 'agent.updated'
  | 'agent.removed'
  | 'turn.start'
  | 'turn.activity'
  | 'turn.end'
  | 'turn.error'
  | 'task.created'
  | 'task.updated'
  | 'message'
  | 'git.merged'
  | 'git.conflict';

export interface RunEvent {
  seq: number;
  runId: string;
  type: EventType;
  agentId: string | null;
  taskId: string | null;
  data: Record<string, unknown>;
  createdAt: number;
}

export interface RunSnapshot {
  run: Run;
  agents: Agent[];
  tasks: Task[];
  messages: Message[];
  lastSeq: number;
}

// ---------------------------------------------------------------------------
// Planner output

export interface AgentBlueprint {
  id: string;
  name: string;
  /** One sentence: what this agent does. */
  role: string;
  /** One line: why the team needs it. */
  why: string;
  responsibilities: string[];
  rules: string[];
  handoffs: string[];
  reviewCriteria: string[];
}

export interface TaskBlueprint {
  title: string;
  description: string;
  assignee: string;
  reviewer?: string | null;
  dependsOn?: number[]; // 1-based indexes into the task list
  /** True for a task that tests or checks work instead of producing it. */
  check?: boolean;
}

export interface TeamPlan {
  title: string;
  agents: AgentBlueprint[];
  tasks: TaskBlueprint[];
}
