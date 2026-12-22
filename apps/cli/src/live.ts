// What a run looks like in the terminal: the team and board, the live feed with its status
// line, and the summary at the end.

import {
  Workspace,
  describeEvent,
  handBackSteps,
  runUsage,
  estimateTurns,
  findEntryPage,
  moreTurns,
  runReport,
  amberNotes,
  countsText,
  openQuestions,
  toJobCard,
  toolchainSummary,
  type Agent,
  type RunNote,
  type DescribedEvent,
  type Engine,
  type Run,
  type RunEvent,
  type Task,
  type Tone,
} from '@orchez/core';
import { clock, formatDuration, relativeTime, StatusLine, table, tildify, warn, wrap, type Cell, type Printer, type Ui, stripAnsi } from './ui.ts';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { OPENER } from './open.ts';

export interface Ctx {
  ui: Ui;
  engine: Engine;
}

// ---------------------------------------------------------------------------
// Agent colours: stable per agent, in team order, like turbo's task prefixes.

const PALETTE = ['cyan', 'magenta', 'blue', 'green', 'yellow'] as const;

export function agentStyler(p: Printer, agents: Pick<Agent, 'name' | 'position'>[]) {
  const order = [...agents].sort((a, b) => a.position - b.position).map((a) => a.name);
  return (name: string | null) => {
    if (!name) return (s: string) => s;
    if (name === 'You') return (s: string) => p.c.bold(s);
    const i = order.indexOf(name);
    if (i < 0) return (s: string) => p.c.bold(s);
    const col = p.c[PALETTE[i % PALETTE.length]];
    return (s: string) => p.c.bold(col(s));
  };
}

export function toneMark(p: Printer, tone: Tone) {
  const { sym, c } = p;
  switch (tone) {
    case 'progress':
      return c.cyan(sym.active);
    case 'success':
      return c.green(sym.ok);
    case 'warning':
      return c.yellow(sym.warn);
    case 'danger':
      return c.red(sym.fail);
    case 'user':
      return c.blue(sym.hint);
    default:
      return c.dim(sym.dot);
  }
}

/** `14:02:07  Builder   ● Working on T1: Build the first version` */
export function feedLine(p: Printer, d: DescribedEvent, style: (name: string | null) => (s: string) => string, nameWidth: number) {
  const who = (d.who ?? '').slice(0, nameWidth).padEnd(nameWidth);
  const head = `${p.c.dim(clock(d.at))}  ${style(d.who)(who)} ${toneMark(p, d.tone)} `;
  const indent = 8 + 2 + nameWidth + 3;
  const text = d.tone === 'danger' ? p.c.red(d.text) : d.text;
  return head + (p.tty ? wrap(text, p.width - 1, indent) : text.replace(/\s*\n\s*/g, ' '));
}

export const nameWidthFor = (agents: Pick<Agent, 'name'>[]) => Math.min(14, Math.max(8, ...agents.map((a) => a.name.length)));

// ---------------------------------------------------------------------------
// Team and board

const TASK_MARK: Record<Task['status'], { mark: (p: Printer) => string; word: string }> = {
  todo: { mark: (p) => p.c.dim(p.sym.idle), word: 'todo' },
  doing: { mark: (p) => p.c.cyan(p.sym.active), word: 'doing' },
  review: { mark: (p) => p.c.blue(p.sym.active), word: 'review' },
  changes: { mark: (p) => p.c.yellow(p.sym.warn), word: 'changes' },
  done: { mark: (p) => p.c.green(p.sym.ok), word: 'done' },
  blocked: { mark: (p) => p.c.red(p.sym.fail), word: 'blocked' },
};

export function runHeader(p: Printer, run: Run) {
  p.line(p.c.bold(run.title));
  const bits = [run.id, run.status, run.providerId + (run.model ? ` (${run.model})` : ''), `${run.turnsUsed} of ${run.settings.maxTurns} turns`, `created ${relativeTime(run.createdAt)}`];
  p.line(p.c.dim(bits.join(` ${p.sym.dot} `)));
  if (run.statusNote) p.line(wrap(run.statusNote, p.width - 1));
}

export function printTeam(ctx: Ctx, runId: string) {
  const p = ctx.ui.out;
  const store = ctx.engine.store;
  const run = store.getRun(runId)!;
  const agents = store.getAgents(runId);
  const style = agentStyler(p, store.getAgents(runId, { includeRemoved: true }));
  runHeader(p, run);
  p.line();
  p.line(p.c.bold('Team'));
  const w = nameWidthFor(agents);
  for (const a of agents) {
    const card = toJobCard(a.prompt);
    const working = a.status === 'working' ? `  ${p.c.cyan(`${p.sym.active} working on ${a.currentTaskId}`)}` : '';
    p.line(`  ${style(a.name)(a.name.padEnd(w))}  ${p.c.dim(`${a.id} ${p.sym.dot} rev ${a.rev}`)}${working}`);
    const body = card.summary || a.role;
    if (body) p.line(' '.repeat(w + 4) + wrap(body, p.width - 1, w + 4));
    if (card.why) p.line(' '.repeat(w + 4) + p.c.dim(wrap(`Why: ${card.why}`, p.width - 1, w + 4)));
  }
  p.line();
  printBoard(ctx, runId);
  // What the finished job must do, as the planner read it from the job; the checks tick these.
  if (run.acceptance.length && run.status !== 'done') {
    p.line();
    p.line(p.c.bold('Done when'));
    const idW = Math.max(...run.acceptance.map((c) => c.id.length));
    for (const c of run.acceptance) {
      p.line(`  ${p.c.dim(c.id.padEnd(idW))}  ${wrap(c.text, p.width - 1, idW + 4)}`);
      if (c.reference) p.line(`  ${' '.repeat(idW)}  ${p.c.dim(wrap(`Reference today: ${c.reference}`, p.width - 1, idW + 4))}`);
    }
  }
}

export function printBoard(ctx: Ctx, runId: string) {
  const p = ctx.ui.out;
  const store = ctx.engine.store;
  const agents = store.getAgents(runId, { includeRemoved: true });
  const nm = (id: string | null) => (id ? (agents.find((a) => a.id === id)?.name ?? id) : 'nobody');
  const tasks = store.getTasks(runId);
  p.line(p.c.bold('Tasks'));
  if (!tasks.length) return p.line(p.c.dim('  No tasks yet.'));
  const rows = tasks.map((t) => {
    const m = TASK_MARK[t.status];
    const who = `${nm(t.assignee)}${t.reviewer ? ` ${p.sym.arrow} ${nm(t.reviewer)}` : ''}${t.dependsOn.length ? `, after ${t.dependsOn.join(', ')}` : ''}`;
    // The text carries two spaces where the mark and its gap go, so the widths come out right.
    const cells: Cell[] = [
      { text: `  ${m.word}`, style: () => `${m.mark(p)} ${m.word}` },
      { text: t.id, style: (s: string) => p.c.dim(s) },
      t.title,
      { text: who, style: (s: string) => p.c.dim(s) },
    ];
    return cells;
  });
  table(p, null, rows, { flex: 2, indent: 2, aligned: true });
  const run = store.getRun(runId);
  if (run?.status === 'draft') {
    // Before Start: what the plan is likely to cost in turns, next to the budget.
    const e = estimateTurns(tasks);
    p.line(p.c.dim(`  Needs about ${e.likely} turns (at least ${e.min}); the budget is ${run.settings.maxTurns}.`));
  }
  for (const t of tasks) {
    if (t.note && (t.status === 'blocked' || t.status === 'changes')) {
      p.line(p.c.dim(`  ${t.id}: ${wrap(t.note.slice(0, 300), p.width - 1, t.id.length + 4)}`));
    }
  }
}

// ---------------------------------------------------------------------------
// Live view

const ENDED = new Set(['done', 'stopped', 'failed']);

/** Every cost the providers reported for the run, planning included. */
function costOf(ctx: Ctx, runId: string) {
  return runUsage(ctx.engine.store, runId);
}

function statusText(ctx: Ctx, runId: string, startedAt: number) {
  const store = ctx.engine.store;
  const run = store.getRun(runId);
  if (!run) return '';
  const tasks = store.getTasks(runId);
  const done = tasks.filter((t) => t.status === 'done').length;
  const working = store
    .getAgents(runId)
    .filter((a) => a.status === 'working')
    .map((a) => `${a.name} on ${a.currentTaskId}`);
  const state = run.status === 'running' ? 'Running' : run.status === 'paused' ? 'Pausing' : run.status[0].toUpperCase() + run.status.slice(1);
  const secs = Math.floor((Date.now() - startedAt) / 1000);
  const elapsed = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`;
  const bits = [state, `turn ${run.turnsUsed}/${run.settings.maxTurns}`, `${done} of ${tasks.length} tasks done`, elapsed];
  if (working.length) bits.push(working.join(', '));
  return bits.join(' · ');
}

/** Follow a run's events and print them until `until` resolves. Returns the status line so callers can print around it. */
function follow(ctx: Ctx, runId: string, opts: { verbose: boolean; quiet: boolean; startedAt: number; json?: boolean }) {
  const { out } = ctx.ui;
  const store = ctx.engine.store;
  const status = new StatusLine(ctx.ui.err, () => statusText(ctx, runId, opts.startedAt));
  let agents = store.getAgents(runId, { includeRemoved: true });
  let style = agentStyler(out, agents);
  let w = nameWidthFor(agents);
  const print = (e: RunEvent) => {
    if (e.type.startsWith('agent.')) {
      agents = store.getAgents(runId, { includeRemoved: true });
      style = agentStyler(out, agents);
      w = nameWidthFor(agents);
    }
    if (opts.json) return status.around(() => out.line(JSON.stringify(eventJson(e, agents))));
    if (opts.quiet) return;
    const d = describeEvent(e, agents);
    if (!d || (d.minor && !opts.verbose)) return;
    status.around(() => out.line(feedLine(out, d, style, w)));
  };
  return { status, print };
}

export function eventJson(e: RunEvent, agents: Agent[]) {
  const d = describeEvent(e, agents);
  return {
    seq: e.seq,
    at: new Date(e.createdAt).toISOString(),
    type: e.type,
    agent: e.agentId,
    task: e.taskId,
    text: d?.text ?? null,
    tone: d?.tone ?? null,
    minor: d?.minor ?? true,
    data: e.data,
  };
}

/**
 * Run the loop in this process and print activity until it pauses, stops or finishes.
 * Returns the exit code: 0 when every task is done, 130 after Ctrl-C, 1 otherwise.
 */
export async function runHere(ctx: Ctx, runId: string, opts: { verbose: boolean; quiet: boolean; addTurns?: number }): Promise<number> {
  const { ui, engine } = ctx;
  const startedAt = Date.now();
  const { status, print } = follow(ctx, runId, { ...opts, startedAt });
  const off = engine.store.subscribe((e) => {
    if (e.runId === runId) print(e);
  });
  let interrupts = 0;
  const onSigint = () => {
    interrupts++;
    if (interrupts === 1) {
      status.around(() => warn(ui, 'Pausing after the current step. Press Ctrl-C again to stop now.'));
      engine.pause(runId);
    } else {
      status.around(() => warn(ui, 'Stopping now.'));
      engine.stop(runId);
    }
  };
  // Closing the terminal or killing this process: stop the agents' processes with it. The run
  // stays "running", so the next Orchez process to look at it picks it up.
  const onTerm = () => {
    status.stop();
    warn(ui, 'Shutting down; the run continues the next time Orchez starts.');
    void engine.shutdown().then(() => process.exit(1));
  };
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onTerm);
  process.on('SIGHUP', onTerm);
  status.start();
  try {
    await engine.start(runId, { addTurns: opts.addTurns });
  } finally {
    status.stop();
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onTerm);
    process.off('SIGHUP', onTerm);
    off();
  }
  const run = engine.store.getRun(runId)!;
  printSummary(ctx, run, { elapsedMs: Date.now() - startedAt, verbose: opts.verbose });
  if (interrupts) return 130;
  return run.status === 'done' ? 0 : 1;
}

/** `orchez log --follow`: print new events as another process (the web app, another terminal) drives the run. */
export async function followLog(ctx: Ctx, runId: string, opts: { verbose: boolean; json: boolean; follow: boolean }): Promise<number> {
  const store = ctx.engine.store;
  const startedAt = Date.now();
  const { status, print } = follow(ctx, runId, { verbose: opts.verbose, quiet: false, startedAt, json: opts.json });
  let after = 0;
  const drain = () => {
    for (;;) {
      const batch = store.eventsAfter(runId, after, 500);
      for (const e of batch) {
        print(e);
        after = e.seq;
      }
      if (batch.length < 500) break;
    }
  };
  drain();
  const run0 = store.getRun(runId)!;
  if (!opts.follow || ENDED.has(run0.status)) {
    // `log --verbose` of a finished run ends with its summary, info notes included: the summary
    // folds them away and points here.
    if (opts.verbose && !opts.json && run0.status === 'done') printSummary(ctx, run0, { elapsedMs: null, verbose: true });
    return 0;
  }
  if (!opts.json) status.start();
  const code = await new Promise<number>((resolve) => {
    const tick = setInterval(() => {
      drain();
      const run = store.getRun(runId);
      if (!run || ENDED.has(run.status)) {
        clearInterval(tick);
        process.off('SIGINT', onSigint);
        resolve(0);
      }
    }, 500);
    const onSigint = () => {
      clearInterval(tick);
      resolve(130);
    };
    process.once('SIGINT', onSigint);
  });
  status.stop();
  const run = store.getRun(runId);
  if (code === 0 && run && !opts.json) printSummary(ctx, run, { elapsedMs: null, verbose: opts.verbose });
  return code;
}

// ---------------------------------------------------------------------------
// Summary

const HEAD: Record<Run['status'], { word: string; mark: (p: Printer) => string }> = {
  done: { word: 'Done', mark: (p) => p.c.green(p.sym.ok) },
  paused: { word: 'Paused', mark: (p) => p.c.yellow(p.sym.warn) },
  stopped: { word: 'Stopped', mark: (p) => p.c.yellow(p.sym.warn) },
  failed: { word: 'Failed', mark: (p) => p.c.red(p.sym.fail) },
  running: { word: 'Running', mark: (p) => p.c.cyan(p.sym.active) },
  draft: { word: 'Draft', mark: (p) => p.c.dim(p.sym.idle) },
  planning: { word: 'Planning', mark: (p) => p.c.cyan(p.sym.active) },
};

/**
 * ```
 * ✓ Done · Every task on the board is done.
 *
 *    Tasks  3 of 3 done
 *    Turns  9 of 24
 *     Time  1m 12s
 *     Cost  $0.12 (API-equivalent)
 *   Result  ~/.orchez/runs/r09a0735eb4/main
 * ```
 */
export function printSummary(ctx: Ctx, run: Run, opts: { elapsedMs: number | null; verbose?: boolean }) {
  const { ui, engine } = ctx;
  const p = ui.out;
  const report = run.status === 'done' ? runReport(engine.store, run.id) : null;
  // A finished run where nothing was run or opened is not a green "Done". The stored flag
  // decides, as in the app: runs finished before 0.2 have none, and aren't called untested.
  const h =
    run.status === 'done' && run.tested === false
      ? { word: 'Done, not tested', mark: (q: Printer) => q.c.yellow(q.sym.warn) }
      : run.status === 'done' && (run.notes ?? 0) > 0
        ? { word: 'Done, with notes', mark: (q: Printer) => q.c.yellow(q.sym.warn) }
        : HEAD[run.status];
  const note = run.statusNote;
  const tasks = engine.store.getTasks(run.id);
  const done = tasks.filter((t) => t.status === 'done').length;
  const blocked = tasks.filter((t) => t.status === 'blocked').length;
  const billing = engine.providers.has(run.providerId) ? engine.providers.get(run.providerId).billing : 'none';
  p.line();
  p.line(`${h.mark(p)} ${p.c.bold(h.word)}${note ? ` ${p.c.dim(p.sym.dot)} ${note}` : ''}`);
  // A demo run must never pass for real work.
  if (billing === 'none') p.line(`${p.c.yellow(p.sym.warn)} ${p.c.bold('Demo run:')} no AI was used, and the files are stand-ins.`);
  p.line();
  const rows: [string, string][] = [];
  rows.push(['Tasks', `${done} of ${tasks.length} done${blocked ? `, ${blocked} blocked` : ''}`]);
  rows.push(['Turns', `${run.turnsUsed} of ${run.settings.maxTurns}`]);
  if (opts.elapsedMs !== null) rows.push(['Time', formatDuration(opts.elapsedMs)]);
  const usage = costOf(ctx, run.id);
  if (usage.costUsd !== null && billing !== 'none') {
    const notes = [
      ...(billing === 'subscription-cli' ? ['API-equivalent; your plan covers it'] : []),
      ...(usage.planning.costUsd !== null ? [`planning $${usage.planning.costUsd.toFixed(2)}`] : []),
    ];
    rows.push(['Cost', `$${usage.costUsd.toFixed(2)}${notes.length ? ` (${notes.join('; ')})` : ''}`]);
  }
  const hb = run.project?.handback;
  if (run.project) rows.push(['Project', tildify(run.project.root)]);
  const suite = report?.suite;
  if (suite) rows.push(['Tests', suiteRow(suite)]);
  if (report?.toolchain) rows.push(['Tools', toolchainSummary(report.toolchain)]);
  if (hb) rows.push(['Branch', `${hb.branch} (${hb.files} changed file${hb.files === 1 ? '' : 's'}; your checked-out branch wasn't touched)`]);
  rows.push(['Result', tildify(join(run.workspace, 'main'))]);
  for (const [k, v] of rows) {
    p.line(`  ${p.c.dim(k.padStart(6))}  ${p.tty ? wrap(v, p.width - 1, 10) : v}`);
    // What Orchez couldn't prepare is about this computer, not the work: dim, not a note.
    if (k === 'Tools') for (const n of report?.toolchain?.notes ?? []) p.line(`          ${p.c.dim(p.tty ? wrap(n, p.width - 1, 10) : n)}`);
  }
  // Before 0.2 nobody recorded how a check was done, so only the requests are worth listing.
  const known = report && run.tested !== null ? report : null;
  printChecks(ctx, run, known ?? { tested: false, verified: [], notVerified: [], requests: requestsOf(ctx, run), notes: [], suite: null, acceptance: [], toolchain: null, tries: [], remarks: [] }, !!opts.verbose);
  if (hb && run.project) {
    p.line();
    p.line(p.c.bold('Review it and merge it yourself'));
    for (const step of handBackSteps(run.project)) p.line(`  ${p.cmd('`' + step + '`')}`);
  }
  const next = nextStep(ctx, run, blocked > 0);
  if (next) {
    p.line();
    p.line(`${p.c.dim(p.sym.hint)} ${p.cmd(next)}`);
  }
}

/** The project's tests in one line: the final code, and what already failed before the run. */
function suiteRow(suite: NonNullable<ReturnType<typeof runReport>['suite']>): string {
  const parts: string[] = [];
  if (suite.final) parts.push(`final code ${countsText(suite.final.record.counts)}`);
  const b = suite.baseline;
  if (!b) parts.push('still running on the starting commit');
  else if (b.outcome === 'error') parts.push(`couldn't run on the starting commit (${b.why ?? 'unknown'}), so old failures aren't known`);
  else {
    const n = Math.max(suite.alreadyFailing.length, (b.counts?.failed ?? 0) + (b.counts?.errors ?? 0));
    const names = suite.alreadyFailing.slice(0, 3).join(', ') + (suite.alreadyFailing.length > 3 ? `, and ${suite.alreadyFailing.length - 3} more` : '');
    parts.push(`already failing before this run: ${n}${n && names ? ` (${names})` : ''}`);
  }
  return `\`${suite.command}\`: ${parts.join('; ')}`;
}

const METHOD: Record<string, string> = { executed: 'ran it', interacted: 'tried the page', rendered: 'looked at the page', read: 'read only', none: 'nobody checked it' };

function requestsOf(ctx: Ctx, run: Run) {
  return openQuestions(ctx.engine.store.getTasks(run.id));
}

/** What was checked and how, what wasn't, and what the team asks of the person. */
function printChecks(ctx: Ctx, run: Run, report: ReturnType<typeof runReport>, verbose = false) {
  const p = ctx.ui.out;
  const agents = ctx.engine.store.getAgents(run.id, { includeRemoved: true });
  const style = agentStyler(p, agents);
  const nm = (id: string | null) => (id ? (agents.find((a) => a.id === id)?.name ?? id) : '');
  const flat = (text: string) => text.replace(/\s*\n\s*/g, ' ');
  const idW = Math.max(2, ...[...report.verified, ...report.notVerified].map((t) => t.taskId.length));
  const line = (mark: string, t: { taskId: string; title: string; method: string; how: string; by: string | null; downgraded: string | null; reused?: { by: string; command: string; commit: string }; coveredBy?: string; inFinalCheck?: string | null }) => {
    const detail = t.coveredBy ? `skipped, covered by ${t.coveredBy}` : [METHOD[t.method] ?? t.method, t.by ? `by ${nm(t.by)}` : '', t.inFinalCheck ? `in the final check (${t.inFinalCheck})` : ''].filter(Boolean).join(', ');
    const reused = t.reused ? `; used ${nm(t.reused.by)}'s run of ${t.reused.command} on ${t.reused.commit.slice(0, 7)}, the same code` : '';
    const how = t.downgraded ? ` (${t.downgraded})` : t.how ? `: ${flat(t.how)}${reused}` : reused;
    const text = `${t.title} ${p.c.dim(`${p.sym.dot} ${detail}${how}`)}`;
    p.line(`  ${mark} ${p.c.dim(t.taskId.padEnd(idW))}  ${p.tty ? wrap(text, p.width - 1, idW + 6) : text}`);
  };
  if (report.verified.length) {
    p.line();
    p.line(p.c.bold('Checked'));
    for (const t of report.verified) line(p.c.green(p.sym.ok), t);
  }
  if (report.notVerified.length) {
    p.line();
    p.line(p.c.bold('Not run or opened'));
    for (const t of report.notVerified) line(p.c.dim(p.sym.idle), t);
  }
  if (report.acceptance.length) {
    p.line();
    p.line(p.c.bold('Done when'));
    const aw = Math.max(idW, ...report.acceptance.map((a) => a.id.length));
    for (const a of report.acceptance) {
      const mark = a.state === 'met' ? p.c.green(p.sym.ok) : a.state === 'not-met' ? p.c.yellow(p.sym.warn) : p.c.dim(p.sym.idle);
      const detail = a.state === 'open' ? 'no check confirmed it' : `${a.state === 'met' ? 'met' : 'not met'}${a.by ? `, ${nm(a.by)}` : ''}${a.evidence ? `: ${flat(a.evidence)}` : ''}`;
      const text = `${a.text} ${p.c.dim(`${p.sym.dot} ${detail}`)}`;
      p.line(`  ${mark} ${p.c.dim(a.id.padEnd(aw))}  ${p.tty ? wrap(text, p.width - 1, aw + 6) : text}`);
    }
  }
  // Unmet criteria are already in the list above. Info notes are folded into one line, unless asked for.
  const notes = amberNotes(report.notes).filter((n) => !(n.kind === 'acceptance' && report.acceptance.length));
  const info = report.notes.filter((n) => n.level === 'info');
  const noteLine = (n: RunNote, mark: string) => {
    const who = noteSource(n, nm);
    const text = `${n.level === 'blocking' ? `${p.c.bold('Blocking:')} ` : ''}${flat(n.text)} ${p.c.dim(`${p.sym.dot} ${who}`)}`;
    p.line(`  ${mark} ${p.c.dim((n.taskId ?? '').padEnd(idW))}  ${p.tty ? wrap(text, p.width - 1, idW + 6) : text}`);
  };
  if (notes.length) {
    p.line();
    p.line(p.c.bold('Notes'));
    for (const n of notes) noteLine(n, p.c.yellow(p.sym.warn));
  }
  if (info.length) {
    p.line();
    if (verbose) {
      p.line(p.c.bold('For information'));
      for (const n of info) noteLine(n, p.c.dim(p.sym.idle));
    } else {
      p.line(p.c.dim(`${p.sym.idle} ${info.length} note${info.length === 1 ? '' : 's'} for information, folded away: \`${ctx.ui.bin} log ${run.id} --verbose\` shows them`));
    }
  }
  if (report.remarks.length) {
    // What reviewers and checkers wrote beside an approval: for the person, never sent back.
    p.line();
    p.line(p.c.bold('Remarks'));
    for (const r of report.remarks) {
      const who = nm(r.by) || 'team';
      // An agent's own words: no colours or control characters of its own reach the terminal.
      const said = stripAnsi(r.text).replace(/[\x00-\x09\x0b-\x1f\x7f]/g, '');
      const text = `${style(who)(who)} on ${r.taskId}: ${flat(said)}`;
      p.line(`  ${p.c.dim(p.sym.dot)} ${p.tty ? wrap(text, p.width - 1, 4) : text}`);
    }
  }
  if (report.requests.length) {
    p.line();
    p.line(p.c.bold('The team asks you'));
    for (const r of report.requests) {
      const text = `${style(nm(r.from))(nm(r.from))}: ${flat(r.body)}`;
      p.line(`  ${p.c.yellow(p.sym.warn)} ${p.tty ? wrap(text, p.width - 1, 4) : text}`);
    }
  }
}

/** Who a note comes from, in a few words. */
export function noteSource(n: RunNote, name: (id: string | null) => string): string {
  switch (n.kind) {
    case 'concern':
      return `${n.by ? name(n.by) : 'the check'}, while approving`;
    case 'acceptance':
      return n.by ? `${name(n.by)}'s check` : 'no check confirmed it';
    case 'hygiene':
      return 'Orchez, from the diff';
    case 'proof':
      return 'Orchez, from the new tests on the starting code';
    default:
      return 'Orchez, from the test runs';
  }
}

function nextStep(ctx: Ctx, run: Run, blocked: boolean): string | null {
  const bin = ctx.ui.bin;
  if (run.project && run.status === 'done') return run.project.handback ? null : `Make the branch again: \`${bin} handback ${run.id}\``;
  if (run.project && run.status !== 'running') {
    const more = nextStep(ctx, { ...run, project: null }, blocked);
    return `${more ? `${more}. ` : ''}Or take what is merged so far as a branch: \`${bin} handback ${run.id}\``;
  }
  if (run.status === 'done') {
    const ws = new Workspace(run.workspace);
    const page = existsSync(ws.repo) ? findEntryPage(ws.repo, ws.listResult().map((f) => f.path)) : null;
    return page ? `Open the page: \`${bin} open ${run.id}\`` : `Open the result folder: \`${OPENER} ${tildify(ws.repo)}\``;
  }
  if (run.status === 'failed') return `See what happened: \`${bin} log ${run.id}\``;
  if (blocked) return `See why tasks are blocked: \`${bin} status ${run.id}\`, then continue: \`${bin} start ${run.id}\``;
  if (run.status === 'running') return null;
  if (run.turnsUsed >= run.settings.maxTurns) {
    const n = moreTurns(ctx.engine.store.getTasks(run.id));
    return `Continue with ${n} more turns: \`${bin} start ${run.id}\` (or \`--more-turns <n>\`)`;
  }
  return `Continue: \`${bin} start ${run.id}\``;
}
