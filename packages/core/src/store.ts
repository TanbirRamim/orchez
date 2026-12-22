import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import type {
  Agent,
  Criterion,
  EventType,
  Message,
  ProjectRef,
  Run,
  RunEvent,
  RunSettings,
  RunSnapshot,
  RunStatus,
  Task,
  TaskAnswer,
} from './types.ts';
import { DEFAULT_SETTINGS } from './types.ts';

// node:sqlite prints an ExperimentalWarning on first load. It is stable enough for a
// local state file, so silence that one warning instead of teaching every user to ignore it.
const originalEmitWarning = process.emitWarning;
process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
  const text = typeof warning === 'string' ? warning : warning?.message;
  if (text && text.includes('SQLite')) return;
  return (originalEmitWarning as (...a: unknown[]) => void).call(process, warning, ...rest);
}) as typeof process.emitWarning;

// getBuiltinModule rather than createRequire(import.meta.url): bundled builds (the npm
// package, the desktop app's single executable) have no file URL to resolve from.
const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite');
type Db = InstanceType<typeof DatabaseSync>;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  task TEXT NOT NULL,
  status TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  model TEXT,
  workspace TEXT NOT NULL,
  settings TEXT NOT NULL,
  turns_used INTEGER NOT NULL DEFAULT 0,
  status_note TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  owner TEXT,
  heartbeat_at INTEGER,
  tested INTEGER,
  notes INTEGER,
  project TEXT,
  acceptance TEXT
);
CREATE TABLE IF NOT EXISTS agents (
  run_id TEXT NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  role TEXT NOT NULL,
  prompt TEXT NOT NULL,
  provider_id TEXT,
  model TEXT,
  status TEXT NOT NULL,
  position INTEGER NOT NULL,
  rev INTEGER NOT NULL DEFAULT 1,
  turns INTEGER NOT NULL DEFAULT 0,
  inbox_cursor INTEGER NOT NULL DEFAULT 0,
  current_task_id TEXT,
  PRIMARY KEY (run_id, id)
);
CREATE TABLE IF NOT EXISTS tasks (
  run_id TEXT NOT NULL,
  id TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'work',
  assignee TEXT,
  reviewer TEXT,
  status TEXT NOT NULL,
  depends_on TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  note TEXT,
  created_by TEXT NOT NULL,
  position INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  question TEXT,
  answers TEXT NOT NULL DEFAULT '[]',
  PRIMARY KEY (run_id, id)
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  sender TEXT NOT NULL,
  recipient TEXT NOT NULL,
  body TEXT NOT NULL,
  task_id TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_run ON messages(run_id, id);
CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  type TEXT NOT NULL,
  agent_id TEXT,
  task_id TEXT,
  data TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS events_run ON events(run_id, seq);
CREATE INDEX IF NOT EXISTS events_run_type ON events(run_id, type, seq);
CREATE TABLE IF NOT EXISTS processes (
  run_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  pid INTEGER NOT NULL,
  host TEXT NOT NULL,
  owner TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  PRIMARY KEY (run_id, agent_id)
);
`;

/** A child process (an agent's CLI) started for a turn, recorded so another process can clean it up. */
export interface ProcessRecord {
  runId: string;
  agentId: string;
  /** Also the process group id: agents are started as group leaders. */
  pid: number;
  host: string;
  /** The lease owner that started it. */
  owner: string;
  startedAt: number;
}

type Row = Record<string, unknown>;

const str = (v: unknown) => (v === null || v === undefined ? null : String(v));
const num = (v: unknown) => Number(v ?? 0);

function rowToRun(r: Row): Run {
  return {
    id: String(r.id),
    title: String(r.title),
    task: String(r.task),
    status: r.status as RunStatus,
    providerId: String(r.provider_id),
    model: str(r.model),
    workspace: String(r.workspace),
    settings: { ...DEFAULT_SETTINGS, ...JSON.parse(String(r.settings)) },
    turnsUsed: num(r.turns_used),
    statusNote: str(r.status_note),
    createdAt: num(r.created_at),
    updatedAt: num(r.updated_at),
    owner: str(r.owner),
    heartbeatAt: r.heartbeat_at === null ? null : num(r.heartbeat_at),
    tested: r.tested === null || r.tested === undefined ? null : num(r.tested) === 1,
    notes: r.notes === null || r.notes === undefined ? null : num(r.notes),
    project: parseProject(r.project),
    acceptance: parseAcceptance(r.acceptance),
  };
}

function parseAcceptance(v: unknown): Criterion[] {
  if (typeof v !== 'string' || !v) return [];
  try {
    const list = JSON.parse(v) as unknown;
    return Array.isArray(list) ? list.filter((c): c is Criterion => !!c && typeof c.id === 'string' && typeof c.text === 'string') : [];
  } catch {
    return [];
  }
}

function parseProject(v: unknown): ProjectRef | null {
  if (typeof v !== 'string' || !v) return null;
  try {
    const p = JSON.parse(v) as ProjectRef;
    return p && typeof p.root === 'string' && typeof p.base === 'string' ? p : null;
  } catch {
    return null;
  }
}

function rowToAgent(r: Row): Agent {
  return {
    id: String(r.id),
    runId: String(r.run_id),
    name: String(r.name),
    role: String(r.role),
    prompt: String(r.prompt),
    providerId: str(r.provider_id),
    model: str(r.model),
    status: r.status as Agent['status'],
    position: num(r.position),
    rev: num(r.rev),
    turns: num(r.turns),
    inboxCursor: num(r.inbox_cursor),
    currentTaskId: str(r.current_task_id),
  };
}

function parseAnswers(v: unknown): TaskAnswer[] {
  try {
    const list = JSON.parse(typeof v === 'string' ? v : '[]');
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function rowToTask(r: Row): Task {
  return {
    id: String(r.id),
    runId: String(r.run_id),
    title: String(r.title),
    description: String(r.description),
    kind: r.kind === 'check' ? 'check' : 'work',
    assignee: str(r.assignee),
    reviewer: str(r.reviewer),
    status: r.status as Task['status'],
    dependsOn: JSON.parse(String(r.depends_on)),
    attempts: num(r.attempts),
    note: str(r.note),
    question: str(r.question),
    answers: parseAnswers(r.answers),
    createdBy: String(r.created_by),
    position: num(r.position),
    updatedAt: num(r.updated_at),
  };
}

function rowToMessage(r: Row): Message {
  return {
    id: num(r.id),
    runId: String(r.run_id),
    from: String(r.sender),
    to: String(r.recipient),
    body: String(r.body),
    taskId: str(r.task_id),
    createdAt: num(r.created_at),
  };
}

function rowToEvent(r: Row): RunEvent {
  return {
    seq: num(r.seq),
    runId: String(r.run_id),
    type: r.type as EventType,
    agentId: str(r.agent_id),
    taskId: str(r.task_id),
    data: JSON.parse(String(r.data)),
    createdAt: num(r.created_at),
  };
}

export function newRunId(): string {
  return 'r' + randomBytes(5).toString('hex');
}

/**
 * Everything persistent lives in one SQLite file. The database is also the control
 * plane: the daemon, the CLI and a crashed-then-restarted process all read the same
 * rows, so pausing from one place is seen by the loop running in another.
 */
export class Store {
  readonly db: Db;
  private listeners = new Set<(e: RunEvent) => void>();

  constructor(readonly path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
    this.db.exec(SCHEMA);
    this.migrate();
  }

  /**
   * Bring a database written by an older Orchez up to date. Columns are only ever added,
   * with a default, so an older Orchez can still open the file afterwards.
   */
  private migrate() {
    const cols = (table: string) => new Set((this.db.prepare(`PRAGMA table_info(${table})`).all() as Row[]).map((r) => String(r.name)));
    // 0.2.0: check tasks (the final check, a tester's checks) are told apart from work.
    if (!cols('tasks').has('kind')) this.db.exec("ALTER TABLE tasks ADD COLUMN kind TEXT NOT NULL DEFAULT 'work'");
    // 0.2.0: whether a finished run's checks ran the work or opened the page.
    if (!cols('runs').has('tested')) this.db.exec('ALTER TABLE runs ADD COLUMN tested INTEGER');
    if (!cols('runs').has('notes')) this.db.exec('ALTER TABLE runs ADD COLUMN notes INTEGER');
    // After 0.2.0: a task's open question to the person, and the person's answers.
    if (!cols('tasks').has('question')) this.db.exec('ALTER TABLE tasks ADD COLUMN question TEXT');
    if (!cols('tasks').has('answers')) this.db.exec("ALTER TABLE tasks ADD COLUMN answers TEXT NOT NULL DEFAULT '[]'");
    // After 0.2.0: runs in the person's own project (null: a run that starts from an empty folder).
    if (!cols('runs').has('project')) this.db.exec('ALTER TABLE runs ADD COLUMN project TEXT');
    // After 0.2.0: the job's acceptance criteria, from the planner.
    if (!cols('runs').has('acceptance')) this.db.exec('ALTER TABLE runs ADD COLUMN acceptance TEXT');
  }

  close() {
    this.db.close();
  }

  /** In-process subscribers get events immediately; other processes poll `eventsAfter`. */
  subscribe(fn: (e: RunEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  // -- runs -----------------------------------------------------------------

  createRun(input: {
    id?: string;
    title: string;
    task: string;
    providerId: string;
    model?: string | null;
    workspace: string;
    settings?: Partial<RunSettings>;
    status?: RunStatus;
    /** Take the lease in the same statement, so no sweep ever sees the run without an owner. */
    owner?: string | null;
    project?: ProjectRef | null;
  }): Run {
    const now = Date.now();
    const id = input.id ?? newRunId();
    this.db
      .prepare(
        `INSERT INTO runs (id, title, task, status, provider_id, model, workspace, settings, created_at, updated_at, owner, heartbeat_at, project)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.title,
        input.task,
        input.status ?? 'planning',
        input.providerId,
        input.model ?? null,
        input.workspace,
        JSON.stringify({ ...DEFAULT_SETTINGS, ...input.settings }),
        now,
        now,
        input.owner ?? null,
        input.owner ? now : null,
        input.project ? JSON.stringify(input.project) : null,
      );
    return this.getRun(id)!;
  }

  getRun(id: string): Run | null {
    const r = this.db.prepare('SELECT * FROM runs WHERE id = ?').get(id) as Row | undefined;
    return r ? rowToRun(r) : null;
  }

  listRuns(): Run[] {
    return (this.db.prepare('SELECT * FROM runs ORDER BY created_at DESC').all() as Row[]).map(rowToRun);
  }

  updateRun(
    id: string,
    patch: Partial<Pick<Run, 'title' | 'status' | 'statusNote' | 'turnsUsed' | 'providerId' | 'model' | 'settings' | 'tested' | 'notes' | 'project' | 'acceptance'>>,
  ): Run {
    const cols: string[] = [];
    const vals: (string | number | null)[] = [];
    const set = (c: string, v: string | number | null) => {
      cols.push(`${c} = ?`);
      vals.push(v);
    };
    if (patch.title !== undefined) set('title', patch.title);
    if (patch.status !== undefined) set('status', patch.status);
    if (patch.statusNote !== undefined) set('status_note', patch.statusNote);
    if (patch.turnsUsed !== undefined) set('turns_used', patch.turnsUsed);
    if (patch.providerId !== undefined) set('provider_id', patch.providerId);
    if (patch.model !== undefined) set('model', patch.model);
    if (patch.settings !== undefined) set('settings', JSON.stringify(patch.settings));
    if (patch.tested !== undefined) set('tested', patch.tested === null ? null : patch.tested ? 1 : 0);
    if (patch.notes !== undefined) set('notes', patch.notes);
    if (patch.project !== undefined) set('project', patch.project ? JSON.stringify(patch.project) : null);
    if (patch.acceptance !== undefined) set('acceptance', patch.acceptance.length ? JSON.stringify(patch.acceptance) : null);
    set('updated_at', Date.now());
    this.db.prepare(`UPDATE runs SET ${cols.join(', ')} WHERE id = ?`).run(...vals, id);
    return this.getRun(id)!;
  }

  deleteRun(id: string) {
    for (const t of ['agents', 'tasks', 'messages', 'events', 'processes']) {
      this.db.prepare(`DELETE FROM ${t} WHERE run_id = ?`).run(id);
    }
    this.db.prepare('DELETE FROM runs WHERE id = ?').run(id);
  }

  /**
   * Take ownership of a run's loop. Succeeds if nobody owns it, we already own it,
   * or the owner stopped sending heartbeats (crashed or was killed).
   */
  acquireLease(runId: string, owner: string, staleAfterMs = 15_000): boolean {
    const now = Date.now();
    const res = this.db
      .prepare(
        `UPDATE runs SET owner = ?, heartbeat_at = ?
         WHERE id = ? AND (owner IS NULL OR owner = ? OR heartbeat_at IS NULL OR heartbeat_at < ?)`,
      )
      .run(owner, now, runId, owner, now - staleAfterMs);
    return Number(res.changes) === 1;
  }

  /** Returns false when `owner` no longer holds the lease: another process took the run over. */
  heartbeat(runId: string, owner: string): boolean {
    const res = this.db.prepare('UPDATE runs SET heartbeat_at = ? WHERE id = ? AND owner = ?').run(Date.now(), runId, owner);
    return Number(res.changes) === 1;
  }

  ownsRun(runId: string, owner: string): boolean {
    const r = this.db.prepare('SELECT owner FROM runs WHERE id = ?').get(runId) as Row | undefined;
    return !!r && r.owner === owner;
  }

  releaseLease(runId: string, owner: string) {
    this.db.prepare('UPDATE runs SET owner = NULL, heartbeat_at = NULL WHERE id = ? AND owner = ?').run(runId, owner);
  }

  // -- agent processes ------------------------------------------------------

  setProcess(rec: ProcessRecord) {
    this.db
      .prepare('INSERT OR REPLACE INTO processes (run_id, agent_id, pid, host, owner, started_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(rec.runId, rec.agentId, rec.pid, rec.host, rec.owner, rec.startedAt);
  }

  /** Forget an agent's process; with `pid`, only if it is still that one. */
  clearProcess(runId: string, agentId: string, pid?: number) {
    if (pid === undefined) this.db.prepare('DELETE FROM processes WHERE run_id = ? AND agent_id = ?').run(runId, agentId);
    else this.db.prepare('DELETE FROM processes WHERE run_id = ? AND agent_id = ? AND pid = ?').run(runId, agentId, pid);
  }

  processes(runId: string): ProcessRecord[] {
    return (this.db.prepare('SELECT * FROM processes WHERE run_id = ?').all(runId) as Row[]).map((r) => ({
      runId: String(r.run_id),
      agentId: String(r.agent_id),
      pid: num(r.pid),
      host: String(r.host),
      owner: String(r.owner),
      startedAt: num(r.started_at),
    }));
  }

  // -- agents ---------------------------------------------------------------

  addAgent(a: Omit<Agent, 'turns' | 'inboxCursor' | 'currentTaskId' | 'status' | 'position' | 'rev'> & Partial<Agent>): Agent {
    const position =
      a.position ??
      num(
        (this.db.prepare('SELECT COALESCE(MAX(position), -1) + 1 AS p FROM agents WHERE run_id = ?').get(a.runId) as Row)
          .p,
      );
    this.db
      .prepare(
        `INSERT INTO agents (run_id, id, name, role, prompt, provider_id, model, status, position, turns, inbox_cursor, current_task_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, NULL)`,
      )
      .run(a.runId, a.id, a.name, a.role, a.prompt, a.providerId ?? null, a.model ?? null, a.status ?? 'idle', position);
    return this.getAgent(a.runId, a.id)!;
  }

  getAgent(runId: string, id: string): Agent | null {
    const r = this.db.prepare('SELECT * FROM agents WHERE run_id = ? AND id = ?').get(runId, id) as Row | undefined;
    return r ? rowToAgent(r) : null;
  }

  getAgents(runId: string, opts: { includeRemoved?: boolean } = {}): Agent[] {
    const rows = this.db.prepare('SELECT * FROM agents WHERE run_id = ? ORDER BY position').all(runId) as Row[];
    return rows.map(rowToAgent).filter((a) => opts.includeRemoved || a.status !== 'removed');
  }

  updateAgent(
    runId: string,
    id: string,
    patch: Partial<
      Pick<Agent, 'name' | 'role' | 'prompt' | 'providerId' | 'model' | 'status' | 'turns' | 'inboxCursor' | 'currentTaskId' | 'rev'>
    >,
  ): Agent {
    const map: Record<string, string> = {
      name: 'name',
      role: 'role',
      prompt: 'prompt',
      providerId: 'provider_id',
      model: 'model',
      status: 'status',
      turns: 'turns',
      inboxCursor: 'inbox_cursor',
      currentTaskId: 'current_task_id',
      rev: 'rev',
    };
    const cols: string[] = [];
    const vals: (string | number | null)[] = [];
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined || !(k in map)) continue;
      cols.push(`${map[k]} = ?`);
      vals.push(v as string | number | null);
    }
    if (cols.length) this.db.prepare(`UPDATE agents SET ${cols.join(', ')} WHERE run_id = ? AND id = ?`).run(...vals, runId, id);
    return this.getAgent(runId, id)!;
  }

  // -- tasks ----------------------------------------------------------------

  nextTaskId(runId: string): string {
    const rows = this.db.prepare('SELECT id FROM tasks WHERE run_id = ?').all(runId) as Row[];
    const max = rows.reduce((m, r) => Math.max(m, Number(String(r.id).replace(/^T/, '')) || 0), 0);
    return `T${max + 1}`;
  }

  addTask(t: {
    runId: string;
    id?: string;
    title: string;
    description: string;
    kind?: Task['kind'];
    assignee: string | null;
    reviewer?: string | null;
    dependsOn?: string[];
    createdBy: string;
    status?: Task['status'];
  }): Task {
    const id = t.id ?? this.nextTaskId(t.runId);
    const position = num(
      (this.db.prepare('SELECT COALESCE(MAX(position), -1) + 1 AS p FROM tasks WHERE run_id = ?').get(t.runId) as Row).p,
    );
    this.db
      .prepare(
        `INSERT INTO tasks (run_id, id, title, description, kind, assignee, reviewer, status, depends_on, attempts, note, created_by, position, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, ?)`,
      )
      .run(
        t.runId,
        id,
        t.title,
        t.description,
        t.kind === 'check' ? 'check' : 'work',
        t.assignee,
        t.reviewer ?? null,
        t.status ?? 'todo',
        JSON.stringify(t.dependsOn ?? []),
        t.createdBy,
        position,
        Date.now(),
      );
    return this.getTask(t.runId, id)!;
  }

  getTask(runId: string, id: string): Task | null {
    const r = this.db.prepare('SELECT * FROM tasks WHERE run_id = ? AND id = ?').get(runId, id) as Row | undefined;
    return r ? rowToTask(r) : null;
  }

  getTasks(runId: string): Task[] {
    return (this.db.prepare('SELECT * FROM tasks WHERE run_id = ? ORDER BY position').all(runId) as Row[]).map(rowToTask);
  }

  /** Several writes that must land together, or not at all (a crash between them leaves neither). */
  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  updateTask(
    runId: string,
    id: string,
    patch: Partial<Pick<Task, 'title' | 'description' | 'kind' | 'assignee' | 'reviewer' | 'status' | 'dependsOn' | 'attempts' | 'note' | 'question' | 'answers'>>,
  ): Task {
    const cols: string[] = [];
    const vals: (string | number | null)[] = [];
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) continue;
      const col = k === 'dependsOn' ? 'depends_on' : k;
      cols.push(`${col} = ?`);
      vals.push(k === 'dependsOn' || k === 'answers' ? JSON.stringify(v) : (v as string | number | null));
    }
    cols.push('updated_at = ?');
    vals.push(Date.now());
    this.db.prepare(`UPDATE tasks SET ${cols.join(', ')} WHERE run_id = ? AND id = ?`).run(...vals, runId, id);
    return this.getTask(runId, id)!;
  }

  // -- messages -------------------------------------------------------------

  addMessage(m: { runId: string; from: string; to: string; body: string; taskId?: string | null }): Message {
    const res = this.db
      .prepare('INSERT INTO messages (run_id, sender, recipient, body, task_id, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(m.runId, m.from, m.to, m.body, m.taskId ?? null, Date.now());
    const msg = rowToMessage(
      this.db.prepare('SELECT * FROM messages WHERE id = ?').get(Number(res.lastInsertRowid)) as Row,
    );
    return msg;
  }

  getMessages(runId: string, afterId = 0): Message[] {
    return (
      this.db.prepare('SELECT * FROM messages WHERE run_id = ? AND id > ? ORDER BY id').all(runId, afterId) as Row[]
    ).map(rowToMessage);
  }

  /** Messages addressed to an agent (directly or to everyone) that it has not seen yet. */
  inbox(runId: string, agentId: string, afterId: number): Message[] {
    return this.getMessages(runId, afterId).filter(
      (m) => m.from !== agentId && (m.to === agentId || m.to === 'all'),
    );
  }

  // -- events ---------------------------------------------------------------

  addEvent(
    runId: string,
    type: EventType,
    data: Record<string, unknown> = {},
    ref: { agentId?: string | null; taskId?: string | null } = {},
  ): RunEvent {
    const res = this.db
      .prepare('INSERT INTO events (run_id, type, agent_id, task_id, data, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(runId, type, ref.agentId ?? null, ref.taskId ?? null, JSON.stringify(data), Date.now());
    const ev = rowToEvent(this.db.prepare('SELECT * FROM events WHERE seq = ?').get(Number(res.lastInsertRowid)) as Row);
    for (const fn of this.listeners) {
      try {
        fn(ev);
      } catch {
        // a broken subscriber must never break the engine
      }
    }
    return ev;
  }

  eventsAfter(runId: string, afterSeq = 0, limit = 500): RunEvent[] {
    return (
      this.db
        .prepare('SELECT * FROM events WHERE run_id = ? AND seq > ? ORDER BY seq LIMIT ?')
        .all(runId, afterSeq, limit) as Row[]
    ).map(rowToEvent);
  }

  /** Every event of one type in a run, oldest first (the run report reads only turn ends). */
  eventsOfType(runId: string, type: string): RunEvent[] {
    return (this.db.prepare('SELECT * FROM events WHERE run_id = ? AND type = ? ORDER BY seq').all(runId, type) as Row[]).map(rowToEvent);
  }

  /** The most recent event of one type for a task, e.g. which kind of turn last started on it. */
  lastTaskEvent(runId: string, taskId: string, type: string): RunEvent | null {
    const row = this.db
      .prepare('SELECT * FROM events WHERE run_id = ? AND task_id = ? AND type = ? ORDER BY seq DESC LIMIT 1')
      .get(runId, taskId, type) as Row | undefined;
    return row ? rowToEvent(row) : null;
  }

  lastSeq(runId: string): number {
    return num((this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS s FROM events WHERE run_id = ?').get(runId) as Row).s);
  }

  snapshot(runId: string): RunSnapshot | null {
    const run = this.getRun(runId);
    if (!run) return null;
    return {
      run,
      agents: this.getAgents(runId),
      tasks: this.getTasks(runId),
      messages: this.getMessages(runId),
      lastSeq: this.lastSeq(runId),
    };
  }
}
