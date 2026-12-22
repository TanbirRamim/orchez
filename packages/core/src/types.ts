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
  /**
   * For a finished run: how many blocking or worth-a-look notes its finish has (a check's
   * reservations, new or flaky test failures, unmet criteria). More than 0 shows as "Done, with
   * notes"; info notes don't count. Null while the run isn't done.
   */
  notes: number | null;
  /** The person's own project the run works in, or null for a run that starts from an empty folder. */
  project: ProjectRef | null;
  /**
   * What the finished job must do, as the planner read it from the job's own wording (each case
   * it shows, each behaviour it asks to match). Checks tick each one with evidence; an unticked
   * one makes a finished run "Done, with notes". Empty for runs planned without them.
   */
  acceptance: Criterion[];
}

/** One acceptance criterion: A1, A2… */
export interface Criterion extends PlannedCriterion {
  id: string;
}

/** A criterion as the planner wrote it, before it gets its id. */
export interface PlannedCriterion {
  /** What the finished result does, in one sentence. */
  text: string;
  /**
   * For a criterion that asks to match something that exists ("the same way as options"): what
   * that reference does today in exactly this case, and where in the code.
   */
  reference?: string;
  /** One concrete way to try it: the command, input or test, and what it must show. */
  check?: string;
}

/** A Python virtual environment or a node_modules folder in the person's project, linked read-only into each agent's folder. */
export interface ProjectEnv {
  /** The folder's name at the project's top: `.venv`, `venv`, `env` or `node_modules`. */
  name: string;
  kind: 'python' | 'node';
  /** Where it really is. */
  path: string;
  /** Folders a sandboxed command must be able to read for it to work (the folder itself, a venv's Python). */
  readPaths: string[];
}

/** Where the work went back: a branch in the person's repository. */
export interface HandBack {
  branch: string;
  /** The commit the branch points at. */
  sha: string;
  /** Changed files in it. */
  files: number;
  at: number;
}

export interface ProjectRef {
  /** The repository's top folder (real path, no links). */
  root: string;
  name: string;
  /** The folder the person picked, relative to the top, when it was inside the repository. */
  subdir: string | null;
  /** The commit the run started from: the repository's HEAD at the time. */
  base: string;
  /** The branch that was checked out then, or null for a detached HEAD. */
  branch: string | null;
  /** How the project runs its tests, when Orchez could tell. */
  testCommand: string | null;
  envs: ProjectEnv[];
  submodules: string[];
  /** The latest hand-back, or null before the first one. */
  handback: HandBack | null;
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
  | 'run.handback'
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
  | 'git.conflict'
  | 'suite.baseline'
  | 'suite.run'
  | 'toolchain.ready'
  | 'hygiene.checked'
  | 'tests.proof';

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
  /** Acceptance criteria for the whole job, in the planner's words. */
  acceptance?: PlannedCriterion[];
}
