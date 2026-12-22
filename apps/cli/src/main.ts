import { parseArgs } from 'node:util';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import {
  Engine,
  Store,
  canReplan,
  bulletsToList,
  handBackSteps,
  dbPath,
  defaultRegistry,
  orchezHome,
  preferredProvider,
  SHELL_WARNING,
  sweepTempDirs,
  toJobCard,
  type Agent,
  type Run,
  type RunSettings,
} from '@orchez/core';
import { COMMANDS, FLAGS, findCommand, parseOptions, renderCommandHelp, renderHelp, type CommandSpec } from './commands.ts';
import { completionScript, SHELLS } from './completion.ts';
import { followLog, printTeam, runHere, type Ctx } from './live.ts';
import { shellCommand } from '@orchez/core';
import { CliError, UsageError, closest, createUi, formatDuration, printError, relativeTime, StatusLine, table, tildify, warn, type Cell, type Ui } from './ui.ts';

const VERSION = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;

// ---------------------------------------------------------------------------
// Arguments

const STRING_FLAGS = new Set(Object.values(FLAGS).filter((f) => f.value).map((f) => `--${f.name}`));

/** The command is the first word that isn't a flag or a flag's value. */
function commandOf(argv: string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') return argv[i + 1];
    if (a.startsWith('-')) {
      if (STRING_FLAGS.has(a)) i++;
      continue;
    }
    return a;
  }
  return undefined;
}

function parse(ui: Ui, argv: string[], cmd: CommandSpec | undefined) {
  try {
    return parseArgs({ args: argv, options: parseOptions(cmd), allowPositionals: true, strict: true });
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    const where = cmd ? `${ui.bin} ${cmd.name}` : ui.bin;
    if (e.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION') {
      const flag = /'([^']+)'/.exec(e.message)?.[1] ?? '';
      const own = [...(cmd?.flags ?? []), 'help', 'no-color'].map((n) => `--${FLAGS[n].name}`);
      const guess = closest(flag, own);
      const elsewhere = guess ? [] : COMMANDS.filter((c) => c.flags.some((n) => `--${FLAGS[n].name}` === flag)).map((c) => c.name);
      const hints = guess ? [`Did you mean \`${guess}\`?`] : elsewhere.length ? [`${flag} works with: ${elsewhere.join(', ')}`] : [];
      hints.push(`See the flags: \`${where} --help\``);
      throw new UsageError(`Unknown flag ${flag}${cmd ? ` for ${cmd.name}` : ''}`, hints);
    }
    if (e.code === 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE') {
      const flag = /'(--?[\w-]+)/.exec(e.message)?.[1] ?? 'This flag';
      throw new UsageError(`${flag} needs a value`, [`See the flags: \`${where} --help\``]);
    }
    if (e.code === 'ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL') throw new UsageError(e.message);
    throw err;
  }
}

type Values = ReturnType<typeof parse>['values'];

function intFlag(values: Values, name: string, min: number, max = 10_000): number | undefined {
  const v = values[name];
  if (v === undefined) return undefined;
  const n = Number(v);
  if (typeof v !== 'string' || v.trim() === '' || !Number.isInteger(n) || n < min || n > max) {
    throw new UsageError(`--${name} must be a whole number from ${min} to ${max}, not "${String(v)}"`);
  }
  return n;
}

function noExtraArgs(ui: Ui, cmd: CommandSpec, rest: string[], allowed: number) {
  if (rest.length > allowed) {
    throw new UsageError(`Too many arguments for ${cmd.name}: ${rest.slice(allowed).map((r) => `"${r}"`).join(' ')}`, [
      `Usage: \`${ui.bin} ${cmd.name}${cmd.args ? ` ${cmd.args}` : ''}\``,
      ...(cmd.args.includes('"') ? ['Put text with spaces in quotes'] : []),
    ]);
  }
}

// ---------------------------------------------------------------------------
// Lookups

function mustRun(ctx: Ctx, ref: string | undefined): Run {
  const { ui, engine } = ctx;
  const runs = engine.store.listRuns();
  if (!ref) throw new UsageError('Which run? Give a run id, the start of one, or "last"', [`List runs: \`${ui.bin} runs\``]);
  if (ref === 'last') {
    if (!runs[0]) throw new CliError('There are no runs yet', { hints: [`Start one: \`${ui.bin} run "make a tic-tac-toe game"\``] });
    return runs[0];
  }
  const exact = runs.find((r) => r.id === ref);
  if (exact) return exact;
  const prefixed = runs.filter((r) => r.id.startsWith(ref));
  if (prefixed.length === 1) return prefixed[0];
  if (prefixed.length > 1) throw new CliError(`"${ref}" matches ${prefixed.length} runs`, { hints: [`Type more of the id: ${prefixed.slice(0, 5).map((r) => r.id).join(', ')}`] });
  const guess = closest(ref, runs.map((r) => r.id));
  throw new CliError(`No run "${ref}"`, { hints: [...(guess ? [`Did you mean ${guess}?`] : []), `List runs: \`${ui.bin} runs\``] });
}

function findAgent(ctx: Ctx, run: Run, ref: string | undefined): Agent {
  const agents = ctx.engine.store.getAgents(run.id);
  const list = agents.map((a) => a.id).join(', ');
  if (!ref) throw new UsageError('Which agent? Give an agent id or name', [`Agents in ${run.id}: ${list}`]);
  const a = agents.find((x) => x.id === ref || x.name.toLowerCase() === ref.toLowerCase());
  if (a) return a;
  const guess = closest(ref, agents.map((x) => x.id));
  throw new CliError(`No agent "${ref}" in ${run.id}`, { hints: [...(guess ? [`Did you mean ${guess}?`] : []), `Agents: ${list}`] });
}

/**
 * The AI a job uses when --provider isn't given: the same one the web app would pick, but in
 * the terminal only one that isn't experimental. An experimental one (some bill per token) is
 * used only when named. Never the demo.
 */
async function defaultProvider(ui: Ui, engine: Engine): Promise<string> {
  const all = await engine.providers.describe();
  const chosen = preferredProvider(all);
  if (chosen && !chosen.experimental) return chosen.id;
  const experimental = all.filter((p) => p.availability.ok && p.billing !== 'none' && p.experimental).map((p) => p.id);
  throw new CliError(experimental.length ? 'No AI that Orchez has tested is set up on this computer' : 'No AI is set up on this computer', {
    hints: [
      ...(experimental.length ? [`Set up but still experimental: ${experimental.join(', ')}. To use one, name it: \`--provider ${experimental[0]}\``] : []),
      `See how to set one up: \`${ui.bin} providers\``,
      `Or watch a demo that uses no AI: \`${ui.bin} run "<job>" --provider mock\``,
    ],
  });
}

function checkProvider(ui: Ui, engine: Engine, id: string) {
  if (engine.providers.has(id)) return;
  const ids = engine.providers.list().map((p) => p.id);
  const guess = closest(id, ids);
  throw new UsageError(`Unknown provider "${id}"`, [...(guess ? [`Did you mean ${guess}?`] : []), `See what's set up here: \`${ui.bin} providers\``]);
}

// ---------------------------------------------------------------------------
// Prompts: on stderr, so stdout stays clean for pipes; only ever on a terminal.

async function ask(q: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return (await rl.question(q)).trim().toLowerCase();
  } finally {
    rl.close();
  }
}

function settingsFrom(values: Values): Partial<RunSettings> {
  const s: Partial<RunSettings> = {};
  const maxTurns = intFlag(values, 'max-turns', 1, 1000);
  const parallel = intFlag(values, 'parallel', 1, 8);
  const steps = intFlag(values, 'steps', 1, 200);
  if (maxTurns) s.maxTurns = maxTurns;
  if (parallel) s.parallel = parallel;
  if (steps) s.agentMaxSteps = steps;
  if (values['no-verify']) s.verify = false;
  if (values['allow-shell']) s.allowShell = true;
  return s;
}

const ok = (ui: Ui, text: string) => ui.out.line(`${ui.out.c.green(ui.sym.ok)} ${ui.out.cmd(text)}`);
const hint = (ui: Ui, text: string) => ui.out.line(`${ui.out.c.dim(ui.sym.hint)} ${ui.out.cmd(text)}`);

// ---------------------------------------------------------------------------
// JSON shapes. Add fields freely; never rename or remove one (scripts depend on them).

export function runJson(r: Run) {
  return {
    id: r.id,
    title: r.title,
    task: r.task,
    status: r.status,
    statusNote: r.statusNote,
    provider: r.providerId,
    model: r.model,
    turnsUsed: r.turnsUsed,
    maxTurns: r.settings.maxTurns,
    settings: r.settings,
    createdAt: new Date(r.createdAt).toISOString(),
    updatedAt: new Date(r.updatedAt).toISOString(),
    folder: r.workspace,
    result: join(r.workspace, 'main'),
    project: r.project
      ? { root: r.project.root, base: r.project.base, branch: r.project.branch, testCommand: r.project.testCommand, handback: r.project.handback }
      : null,
  };
}

/** Planning with a spinner (on a terminal) and Ctrl-C that cleans up the planner's processes. */
async function withPlanning<T>(ctx: Ctx, label: string, fn: () => Promise<T>): Promise<T> {
  const { ui, engine } = ctx;
  const spinner = new StatusLine(ui.err);
  const started = Date.now();
  spinner.start(`Planning a team with ${label}…`);
  if (!spinner.enabled) ui.err.line(`Planning a team with ${label}…`);
  const onSigint = () => {
    spinner.stop();
    warn(ui, 'Stopped planning.');
    void engine.shutdown().then(() => process.exit(130));
  };
  process.once('SIGINT', onSigint);
  const tick = setInterval(() => spinner.set(`Planning a team with ${label}… ${Math.round((Date.now() - started) / 1000)}s`), 1000);
  try {
    const result = await fn();
    spinner.stop();
    ui.err.line(`${ui.err.c.dim(`Planned with ${label} in ${formatDuration(Date.now() - started)}`)}`);
    return result;
  } finally {
    clearInterval(tick);
    process.off('SIGINT', onSigint);
    spinner.stop();
  }
}

function afterPlanning(ctx: Ctx, run: Run, quiet: boolean) {
  const { ui, engine } = ctx;
  for (const e of engine.store.eventsAfter(run.id)) if (e.type === 'run.warning') warn(ui, String(e.data.message));
  if (run.status === 'failed') {
    throw new CliError(`Planning failed: ${run.statusNote ?? 'no reason was recorded'}`, {
      hints: [`Fix the cause, then plan the same job again: \`${ui.bin} start ${run.id}\``],
    });
  }
  if (!quiet) {
    ui.out.line();
    printTeam(ctx, run.id);
    ui.out.line();
  }
}

// ---------------------------------------------------------------------------

// `orchez runs | head -1`: the reader went away, which is fine. Stop quietly.
for (const s of [process.stdout, process.stderr]) {
  s.on('error', (e: NodeJS.ErrnoException) => {
    if (e.code === 'EPIPE') process.exit(0);
    throw e;
  });
}

async function main(argv: string[]): Promise<number> {
  const ui = createUi({ noColor: argv.includes('--no-color') });
  try {
    return await dispatch(ui, argv);
  } catch (err) {
    return printError(ui, err);
  }
}

async function dispatch(ui: Ui, argv: string[]): Promise<number> {
  const name = commandOf(argv);
  const cmd = name ? findCommand(name) : undefined;
  if (name && !cmd && name !== 'help' && name !== 'version') {
    const guess = closest(name, COMMANDS.flatMap((c) => [c.name, ...(c.aliases ?? [])]));
    throw new UsageError(`Unknown command "${name}"`, [...(guess ? [`Did you mean \`${ui.bin} ${guess}\`?`] : []), `See every command: \`${ui.bin} --help\``]);
  }
  const { values, positionals } = parse(ui, argv, cmd);
  const [, ...rest] = positionals;
  const home = orchezHome();

  if (values.version || name === 'version') {
    ui.out.line(`orchez ${VERSION}`);
    return 0;
  }
  if (!name || (!cmd && values.help)) {
    ui.out.line(renderHelp(ui.out, ui.bin, tildify(home), VERSION));
    return 0;
  }
  if (name === 'help') {
    if (!rest[0]) {
      ui.out.line(renderHelp(ui.out, ui.bin, tildify(home), VERSION));
      return 0;
    }
    const target = findCommand(rest[0]);
    if (!target) {
      const guess = closest(rest[0], COMMANDS.map((c) => c.name));
      throw new UsageError(`Unknown command "${rest[0]}"`, [...(guess ? [`Did you mean \`${ui.bin} help ${guess}\`?`] : []), `See every command: \`${ui.bin} --help\``]);
    }
    ui.out.line(renderCommandHelp(ui.out, ui.bin, target));
    return 0;
  }
  if (!cmd) return 2; // unreachable: unknown names were handled above
  if (values.help) {
    ui.out.line(renderCommandHelp(ui.out, ui.bin, cmd));
    return 0;
  }

  // Commands that don't touch the database.
  switch (cmd.name) {
    case 'completion': {
      noExtraArgs(ui, cmd, rest, 1);
      const script = rest[0] ? completionScript(rest[0]) : null;
      if (!script) {
        throw new UsageError(rest[0] ? `No completion for "${rest[0]}"` : 'Which shell?', [`Pick one: ${SHELLS.map((s) => `\`${ui.bin} completion ${s}\``).join(', ')}`]);
      }
      ui.out.write(script);
      return 0;
    }
    case 'providers':
      noExtraArgs(ui, cmd, rest, 0);
      return providers(ui, !!values.test, !!values.json);
    case 'serve': {
      noExtraArgs(ui, cmd, rest, 0);
      const { serve } = await import('./serve.ts');
      return serve(ui, { port: intFlag(values, 'port', 0, 65535), allowShell: !!values['allow-shell'], build: !values['no-build'], version: VERSION });
    }
  }

  const store = new Store(dbPath(home));
  const engine = new Engine({ store, providers: defaultRegistry(), home });
  const ctx: Ctx = { ui, engine };
  const quiet = !!values.quiet;
  const verbose = !!values.verbose;

  switch (cmd.name) {
    case 'plan':
    case 'run': {
      const task = rest.join(' ').trim();
      if (!task) throw new UsageError('Describe the job', [`For example: \`${ui.bin} ${cmd.name} "make a tic-tac-toe game in one HTML file"\``]);
      // Flags are checked before anything slow happens (finding which AI is set up).
      const teamSize = intFlag(values, 'agents', 1, 8);
      const settings = settingsFrom(values);
      if (values.provider) checkProvider(ui, engine, values.provider as string);
      if (values['allow-shell'] && !values.yes && !process.stdin.isTTY) {
        throw new UsageError(`--allow-shell: ${SHELL_WARNING}`, ['Add -y to confirm when you are not at a terminal']);
      }
      const providerId = (values.provider as string | undefined) ?? (await defaultProvider(ui, engine));
      if (values['allow-shell']) {
        // Shell access is never a default and never implied: the person says yes to it here.
        if (!values.yes) {
          warn(ui, `--allow-shell: ${SHELL_WARNING}`);
          if ((await ask('Type "yes" to allow it: ')) !== 'yes') throw new CliError('Shell access was not allowed, so nothing was started');
        }
        warn(ui, `Shell access is ON for this run. ${SHELL_WARNING}`);
      }
      sweepTempDirs();
      const label = engine.providers.get(providerId).label;
      const projectPath = (values.project as string | undefined)?.trim() || null;
      if (projectPath) {
        // Say where the team starts from, and what it won't have, before anything is spent.
        const info = await engine.inspectProject(projectPath, { cwd: process.cwd() });
        ui.err.line(
          ui.err.c.dim(`Working in ${tildify(info.root)} from ${info.head.slice(0, 7)}${info.branch ? ` (${info.branch})` : ''}, ${info.files} files${info.testCommand ? `; tests: ${info.testCommand}` : ''}`),
        );
        for (const w of info.warnings) warn(ui, w);
      }
      const run = await withPlanning(ctx, label, () =>
        engine.createRun({ task, providerId, model: (values.model as string | undefined) ?? null, teamSize, settings, project: projectPath, cwd: process.cwd() }),
      );
      afterPlanning(ctx, run, quiet && cmd.name === 'run');
      if (cmd.name === 'plan') {
        hint(ui, `Edit a job card: \`${ui.bin} edit ${run.id} <agent>\`   Start: \`${ui.bin} start ${run.id}\``);
        return 0;
      }
      if (!values.yes && process.stdin.isTTY) {
        const a = await ask('Start this team? [Y/n] ');
        if (a !== '' && a !== 'y' && a !== 'yes') {
          hint(ui, `Saved as a draft. Start it later: \`${ui.bin} start ${run.id}\``);
          return 0;
        }
      }
      return runHere(ctx, run.id, { verbose, quiet });
    }
    case 'start': {
      noExtraArgs(ui, cmd, rest, 1);
      const addTurns = intFlag(values, 'more-turns', 1, 1000);
      const run = mustRun(ctx, rest[0]);
      const replan = canReplan(run, store.getAgents(run.id, { includeRemoved: true }).length);
      if (replan && addTurns !== undefined) {
        throw new UsageError('--more-turns needs a team, and this run has none yet', [`Plan it again first: \`${ui.bin} start ${run.id}\``]);
      }
      sweepTempDirs();
      if (replan) {
        // Planning failed (a bad key, a used-up limit): plan the same job again, then stop at the draft.
        warn(ui, `Planning failed last time (${run.statusNote ?? 'no reason recorded'}). Planning again.`);
        const label = engine.providers.has(run.providerId) ? engine.providers.get(run.providerId).label : run.providerId;
        const again = await withPlanning(ctx, label, () => engine.replan(run.id));
        afterPlanning(ctx, again, false);
        hint(ui, `Edit a job card: \`${ui.bin} edit ${run.id} <agent>\`   Start: \`${ui.bin} start ${run.id}\``);
        return 0;
      }
      return runHere(ctx, run.id, { verbose, quiet, addTurns });
    }
    case 'runs': {
      noExtraArgs(ui, cmd, rest, 0);
      const runs = store.listRuns();
      if (values.json) {
        ui.out.line(JSON.stringify(runs.map(runJson), null, 2));
        return 0;
      }
      if (!runs.length) {
        ui.err.line(ui.err.cmd(`No runs yet. Start one: \`${ui.bin} run "make a tic-tac-toe game"\``));
        return 0;
      }
      const p = ui.out;
      const mark = (r: Run) =>
        r.status === 'done'
          ? p.c.green(p.sym.ok)
          : r.status === 'failed'
            ? p.c.red(p.sym.fail)
            : r.status === 'running' || r.status === 'planning'
              ? p.c.cyan(p.sym.active)
              : r.status === 'draft'
                ? p.c.dim(p.sym.idle)
                : p.c.yellow(p.sym.warn);
      const rows: Cell[][] = runs.map((r) => [
        { text: r.id, style: (s) => p.c.dim(s) },
        { text: `  ${r.status}`, style: () => `${mark(r)} ${r.status}` },
        `${r.turnsUsed}/${r.settings.maxTurns}`,
        r.providerId,
        { text: relativeTime(r.createdAt), style: (s) => p.c.dim(s) },
        r.title,
      ]);
      const plain = runs.map((r) => [r.id, r.status, String(r.turnsUsed), r.providerId, new Date(r.createdAt).toISOString(), r.title]);
      table(p, ['id', 'status', 'turns', 'provider', 'created', 'title'], rows, { plain });
      return 0;
    }
    case 'status': {
      noExtraArgs(ui, cmd, rest, 1);
      const run = mustRun(ctx, rest[0]);
      if (values.json) {
        const agents = store.getAgents(run.id);
        const tasks = store.getTasks(run.id);
        const out = {
          run: runJson(run),
          agents: agents.map((a) => ({ id: a.id, name: a.name, role: a.role, status: a.status, rev: a.rev, turns: a.turns, currentTask: a.currentTaskId, provider: a.providerId, model: a.model })),
          tasks: tasks.map((t) => ({ id: t.id, title: t.title, status: t.status, assignee: t.assignee, reviewer: t.reviewer, dependsOn: t.dependsOn, attempts: t.attempts, note: t.note })),
        };
        ui.out.line(JSON.stringify(out, null, 2));
        return 0;
      }
      printTeam(ctx, run.id);
      return 0;
    }
    case 'log': {
      noExtraArgs(ui, cmd, rest, 1);
      const run = mustRun(ctx, rest[0]);
      return followLog(ctx, run.id, { verbose, json: !!values.json, follow: !!values.follow });
    }
    case 'open': {
      noExtraArgs(ui, cmd, rest, 1);
      const run = mustRun(ctx, rest[0]);
      const { openPage } = await import('./open.ts');
      return openPage(ctx, run);
    }
    case 'card': {
      noExtraArgs(ui, cmd, rest, 2);
      const run = mustRun(ctx, rest[0]);
      const a = findAgent(ctx, run, rest[1]);
      if (values.full) {
        ui.out.line(a.prompt);
        return 0;
      }
      const p = ui.out;
      const card = toJobCard(a.prompt);
      p.line(`${p.c.bold(a.name)} ${p.c.dim(`${a.id} ${p.sym.dot} rev ${a.rev}`)}`);
      p.line(card.summary);
      if (card.why) p.line(p.c.dim(`Why: ${card.why}`));
      const section = (title: string, body: string) => {
        const items = bulletsToList(body);
        if (!items.length) return;
        p.line();
        p.line(p.c.bold(title));
        for (const i of items) p.line(`  ${p.c.dim('-')} ${i}`);
      };
      section('Does', card.responsibilities);
      section('Rules', card.rules);
      section('Hands off', card.handoffs);
      section('Done when', card.doneWhen);
      return 0;
    }
    case 'edit': {
      noExtraArgs(ui, cmd, rest, 2);
      const run = mustRun(ctx, rest[0]);
      const a = findAgent(ctx, run, rest[1]);
      const dir = mkdtempSync(join(tmpdir(), 'pg-edit-'));
      const file = join(dir, `${a.id}.md`);
      writeFileSync(file, a.prompt);
      const editor = process.env.VISUAL || process.env.EDITOR || (process.platform === 'win32' ? 'notepad' : 'vi');
      // Through the shell (cmd.exe on Windows), so settings like EDITOR="code --wait" work; the file stays one argument.
      const sh = shellCommand(editor, [file]);
      // windowsHide stays off: the editor's own window (notepad, VS Code) must show.
      const r = spawnSync(sh.command, sh.args, { stdio: 'inherit', windowsHide: false, windowsVerbatimArguments: sh.windowsVerbatimArguments });
      const next = readFileSync(file, 'utf8');
      rmSync(dir, { recursive: true, force: true });
      if (r.status !== 0) throw new CliError(`The editor (${editor}) exited with an error, so nothing was saved`);
      if (next === a.prompt) {
        ui.err.line('No changes.');
        return 0;
      }
      const updated = await engine.updateAgent(run.id, a.id, { prompt: next }, { expectRev: a.rev });
      ok(ui, `Saved ${updated.name}'s job card as rev ${updated.rev}. It applies from their next turn.`);
      return 0;
    }
    case 'say': {
      const run = mustRun(ctx, rest[0]);
      const body = rest.slice(1).join(' ').trim();
      if (!body) throw new UsageError('What should the team hear?', [`For example: \`${ui.bin} say ${run.id} "Use plain CSS, no frameworks"\``]);
      const to = values.to ? findAgent(ctx, run, values.to as string).id : 'all';
      engine.postMessage(run.id, { to, body });
      ok(ui, `Sent to ${to === 'all' ? 'everyone' : to}. Agents read it at the start of their next turn.`);
      return 0;
    }
    case 'add-agent': {
      const run = mustRun(ctx, rest[0]);
      const agentName = rest.slice(1).join(' ').trim();
      if (!agentName) throw new UsageError('Give the new agent a name', [`For example: \`${ui.bin} add-agent ${run.id} "Docs writer" --role "Keeps the README up to date"\``]);
      const a = await engine.addAgent(run.id, { name: agentName, role: values.role as string | undefined });
      ok(ui, `Added ${a.name} (${a.id}).`);
      hint(ui, `Edit their job card: \`${ui.bin} edit ${run.id} ${a.id}\``);
      return 0;
    }
    case 'remove-agent': {
      noExtraArgs(ui, cmd, rest, 2);
      const run = mustRun(ctx, rest[0]);
      const a = findAgent(ctx, run, rest[1]);
      await engine.removeAgent(run.id, a.id);
      ok(ui, `Removed ${a.name}. Their open tasks went to teammates.`);
      return 0;
    }
    case 'pause': {
      noExtraArgs(ui, cmd, rest, 1);
      const run = mustRun(ctx, rest[0]);
      if (run.status !== 'running') throw new CliError(`${run.id} isn't running (it is ${run.status})`);
      engine.pause(run.id);
      ok(ui, `Pausing ${run.id}. Agents finish their current step first.`);
      return 0;
    }
    case 'handback': {
      noExtraArgs(ui, cmd, rest, 1);
      const run = mustRun(ctx, rest[0]);
      const { handback } = await engine.handBack(run.id);
      if (!handback) {
        ok(ui, 'The team has changed nothing in your project yet, so there is no branch.');
        return 0;
      }
      const now = engine.store.getRun(run.id)!;
      ok(ui, `Branch ${handback.branch} in ${tildify(now.project!.root)}: ${handback.files} changed file${handback.files === 1 ? '' : 's'}. Your checked-out branch wasn't touched.`);
      for (const step of handBackSteps(now.project!)) ui.out.line(`  ${ui.out.cmd(`\`${step}\``)}`);
      return 0;
    }
    case 'stop': {
      noExtraArgs(ui, cmd, rest, 1);
      const run = mustRun(ctx, rest[0]);
      if (!['running', 'paused'].includes(run.status)) throw new CliError(`${run.id} isn't running (it is ${run.status})`);
      engine.stop(run.id);
      ok(ui, `Stopped ${run.id}.`);
      hint(ui, `Continue later: \`${ui.bin} start ${run.id}\``);
      return 0;
    }
    case 'delete': {
      noExtraArgs(ui, cmd, rest, 1);
      const run = mustRun(ctx, rest[0]);
      const what = `${run.id} ("${run.title}") and its folder ${tildify(run.workspace)}`;
      if (!values.yes) {
        if (!process.stdin.isTTY) throw new UsageError(`This deletes ${what}`, ['Add -y to confirm']);
        const a = await ask(`Delete ${what}? [y/N] `);
        if (a !== 'y' && a !== 'yes') {
          ui.err.line('Nothing was deleted.');
          return 0;
        }
      }
      const r = engine.deleteRun(run.id);
      ok(ui, `Deleted ${run.id}${r.folderRemoved ? ' and its folder' : ''}.`);
      return 0;
    }
  }
  return 0;
}

async function providers(ui: Ui, test: boolean, json: boolean): Promise<number> {
  const registry = defaultRegistry();
  const spinner = new StatusLine(ui.err).start(test ? 'Checking connections…' : 'Checking providers…');
  const list = await registry.describe();
  const rows = await Promise.all(list.map(async (p) => ({ ...p, availability: test && p.testable ? await registry.test(p.id) : p.availability })));
  spinner.stop();
  if (json) {
    const out = rows.map((p) => ({
      id: p.id,
      label: p.label,
      kind: p.kind,
      billing: p.billing,
      experimental: p.experimental,
      ready: p.availability.ok,
      state: p.availability.state ?? (p.availability.ok ? 'ready' : 'not-ready'),
      detail: p.availability.detail,
      defaultModel: p.defaultModel,
      setup: p.availability.setup ?? null,
    }));
    ui.out.line(JSON.stringify(out, null, 2));
    return 0;
  }
  const p = ui.out;
  const kind = (r: (typeof rows)[number]) => ({ 'subscription-cli': 'your plan', 'api-key': 'API key', local: 'local', none: 'demo' })[r.billing];
  const cells: Cell[][] = rows.map((r) => {
    const ready = r.availability.ok;
    const k = kind(r);
    return [
      { text: `  ${ready ? 'ready' : 'not set up'}`, style: () => (ready ? `${p.c.green(p.sym.ok)} ready` : `${p.c.dim(p.sym.idle)} ${p.c.dim('not set up')}`) },
      { text: r.id, style: (s) => (ready ? p.c.bold(s) : s) },
      { text: r.experimental ? `${k}, experimental` : k, style: (s) => s.replace(', experimental', p.c.dim(', experimental')) },
      { text: r.availability.detail, style: (s) => p.c.dim(s) },
    ];
  });
  const plain = rows.map((r) => [r.availability.ok ? 'ready' : 'not-ready', r.id, r.billing, r.availability.detail, r.experimental ? 'experimental' : '']);
  table(p, ['status', 'provider', 'type', 'detail'], cells, { plain, flex: 3, wrapLast: true });
  if (!p.tty) return 0;
  // Subscription CLIs that aren't ready say what to do next.
  for (const r of rows) {
    const setup = r.availability.setup;
    if (r.availability.ok || !setup) continue;
    p.line();
    p.line(p.c.bold(`Set up ${r.id}`));
    setup.steps.forEach((s, i) => p.line(`  ${i + 1}. ${p.cmd(s)}`));
    if (setup.docsUrl) p.line(`  ${p.c.dim(`Guide: ${setup.docsUrl}`)}`);
  }
  p.line();
  hint(ui, `Use one: \`${ui.bin} run "<job>" --provider <provider>\``);
  return 0;
}

const flush = (s: NodeJS.WriteStream) => new Promise<void>((res) => s.write('', () => res()));

main(process.argv.slice(2)).then(
  async (code) => {
    await Promise.all([flush(process.stdout), flush(process.stderr)]);
    process.exit(code);
  },
  (err: unknown) => {
    process.stderr.write(`error: ${String(err)}\n`);
    process.exit(1);
  },
);
