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
  dbPath,
  defaultRegistry,
  describeEvent,
  orchezHome,
  SHELL_WARNING,
  sweepTempDirs,
  toJobCard,
  type Agent,
  type RunEvent,
  type RunSettings,
  type Tone,
} from '@orchez/core';

// ---------------------------------------------------------------------------
// Terminal output. Plain text, a little colour, respects NO_COLOR.

const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const ansi = (code: string) => (s: string) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : s);
const c = { dim: ansi('2'), bold: ansi('1'), green: ansi('32'), yellow: ansi('33'), red: ansi('31'), cyan: ansi('36'), blue: ansi('34') };
const toneColor: Record<Tone, (s: string) => string> = {
  neutral: (s) => s,
  progress: c.cyan,
  success: c.green,
  warning: c.yellow,
  danger: c.red,
  user: c.blue,
};
const out = (s = '') => process.stdout.write(s + '\n');

const HELP = `orchez: organised, visible AI teamwork

Usage
  orchez run "<job>"            plan a team, show it, then run it here
  orchez plan "<job>"           plan a team only (start it later)
  orchez start <run>            start or continue a run in this terminal
                                (plans it again if its planning failed)
  orchez runs                   list runs
  orchez status <run>           team and task board
  orchez log <run> [--follow]   activity feed
  orchez card <run> <agent>     show a job card (--full for the whole prompt)
  orchez edit <run> <agent>     edit a job card in $EDITOR
  orchez say <run> "<text>"     message the team (--to <agent> for one agent)
  orchez add-agent <run> "<name>" --role "<one sentence>"
  orchez remove-agent <run> <agent>
  orchez pause <run> | stop <run>
  orchez delete <run>           delete a run and its folder (asks first; -y to skip)
  orchez providers [--test]     which AI you can use on this machine
                                (--test checks API keys with a free request)

Options for run / plan
  --provider <id>    claude-cli, codex-cli, agy-cli, anthropic, openai, google,
                     openrouter, nebius, openai-compatible, ollama, mock
                     (default: mock; \`orchez providers\` shows which are ready)
  --model <name>     model for that provider
  --agents <n>       rough team size
  --max-turns <n>    turn budget for the whole run (default 24)
  --parallel <n>     agents working at once (default 2)
  --steps <n>        tool steps per agent turn, CLI providers only (default 12)
  --allow-shell      let CLI agents run shell commands. They can run any command
                     on your computer, with your permissions; Orchez asks first
  -y, --yes          start without asking

State lives in ${orchezHome()} (set ORCHEZ_HOME to move it).`;

function fail(msg: string): never {
  process.stderr.write(c.red(msg) + '\n');
  process.exit(1);
}

async function ask(q: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const a = (await rl.question(q)).trim().toLowerCase();
  rl.close();
  return a;
}

async function confirm(q: string): Promise<boolean> {
  if (!process.stdin.isTTY) return true;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const a = (await rl.question(q)).trim().toLowerCase();
  rl.close();
  return a === '' || a === 'y' || a === 'yes';
}

function printTeam(engine: Engine, runId: string) {
  const run = engine.store.getRun(runId)!;
  const agents = engine.store.getAgents(runId);
  out(`${c.bold(run.title)}  ${c.dim(`${run.id} · ${run.status}${run.statusNote ? ` · ${run.statusNote}` : ''}`)}`);
  out();
  for (const a of agents) {
    const card = toJobCard(a.prompt);
    const state = a.status === 'working' ? c.cyan(` working on ${a.currentTaskId}`) : '';
    out(`  ${c.bold(a.name)} ${c.dim(`(${a.id}, rev ${a.rev})`)}${state}`);
    out(`    ${card.summary || a.role}`);
    if (card.why) out(c.dim(`    Why: ${card.why}`));
  }
  out();
  printBoard(engine, runId);
}

function printBoard(engine: Engine, runId: string) {
  const agents = engine.store.getAgents(runId, { includeRemoved: true });
  const nm = (id: string | null) => (id ? (agents.find((a) => a.id === id)?.name ?? id) : 'nobody');
  const mark: Record<string, string> = {
    todo: c.dim('todo   '),
    doing: c.cyan('doing  '),
    review: c.blue('review '),
    changes: c.yellow('changes'),
    done: c.green('done   '),
    blocked: c.red('blocked'),
  };
  for (const t of engine.store.getTasks(runId)) {
    const deps = t.dependsOn.length ? c.dim(` after ${t.dependsOn.join(',')}`) : '';
    const rev = t.reviewer ? c.dim(` → ${nm(t.reviewer)}`) : '';
    out(`  ${mark[t.status]} ${t.id.padEnd(3)} ${t.title} ${c.dim('·')} ${nm(t.assignee)}${rev}${deps}`);
    if (t.note && (t.status === 'blocked' || t.status === 'changes')) out(c.dim(`              ${t.note.slice(0, 160)}`));
  }
}

function printEvent(e: RunEvent, agents: Agent[], verbose: boolean) {
  const d = describeEvent(e, agents);
  if (!d || (d.minor && !verbose)) return;
  const time = new Date(d.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const who = d.who ? c.bold(d.who.padEnd(10)) + ' ' : ''.padEnd(11);
  out(`${c.dim(time)}  ${who}${toneColor[d.tone](d.text)}`);
}

/** Run the loop in this process and print activity until it pauses, stops or finishes. */
async function runHere(engine: Engine, runId: string, verbose: boolean) {
  const agents = () => engine.store.getAgents(runId, { includeRemoved: true });
  let cache = agents();
  const off = engine.store.subscribe((e) => {
    if (e.runId !== runId) return;
    if (e.type.startsWith('agent.')) cache = agents();
    printEvent(e, cache, verbose);
  });
  let interrupts = 0;
  const onSigint = () => {
    interrupts++;
    if (interrupts === 1) {
      out(c.yellow('\nPausing after the current step. Press Ctrl-C again to stop right away.'));
      engine.pause(runId);
    } else {
      engine.stop(runId);
    }
  };
  // Closing the terminal or killing this process: stop the agents' processes with it. The run
  // stays "running", so the next Orchez process to look at it picks it up.
  const onTerm = () => {
    out(c.yellow('\nShutting down; the run continues next time Orchez starts.'));
    void engine.shutdown().then(() => process.exit(1));
  };
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onTerm);
  process.on('SIGHUP', onTerm);
  try {
    await engine.start(runId);
  } finally {
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onTerm);
    process.off('SIGHUP', onTerm);
    off();
  }
  const run = engine.store.getRun(runId)!;
  out();
  printBoard(engine, runId);
  out();
  out(`${c.bold('Result')}  ${run.workspace}/main`);
  out(`${c.bold('Status')}  ${run.status}${run.statusNote ? ` · ${run.statusNote}` : ''} ${c.dim(`(${run.turnsUsed} turns)`)}`);
  if (run.status !== 'done') out(c.dim(`Continue with: pnpm orchez start ${run.id}`));
}

function settingsFrom(v: Record<string, unknown>): Partial<RunSettings> {
  const n = (k: string) => (v[k] === undefined ? undefined : Number(v[k]));
  const s: Partial<RunSettings> = {};
  if (n('max-turns')) s.maxTurns = n('max-turns');
  if (n('parallel')) s.parallel = n('parallel');
  if (n('steps')) s.agentMaxSteps = n('steps');
  if (v['allow-shell']) s.allowShell = true;
  return s;
}

function findAgent(engine: Engine, runId: string, ref: string): Agent {
  const a = engine.store.getAgents(runId).find((x) => x.id === ref || x.name.toLowerCase() === ref.toLowerCase());
  if (!a) fail(`No agent "${ref}" in ${runId}. Agents: ${engine.store.getAgents(runId).map((x) => x.id).join(', ')}`);
  return a;
}

function mustRun(engine: Engine, ref: string | undefined) {
  if (!ref) fail('Which run? See `orchez runs`.');
  const runs = engine.store.listRuns();
  const r = ref === 'last' ? runs[0] : runs.find((x) => x.id === ref || x.id.startsWith(ref));
  if (!r) fail(`No run "${ref}". See \`orchez runs\`.`);
  return r;
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      provider: { type: 'string' },
      model: { type: 'string' },
      agents: { type: 'string' },
      'max-turns': { type: 'string' },
      parallel: { type: 'string' },
      steps: { type: 'string' },
      'allow-shell': { type: 'boolean' },
      yes: { type: 'boolean', short: 'y' },
      to: { type: 'string' },
      role: { type: 'string' },
      full: { type: 'boolean' },
      follow: { type: 'boolean', short: 'f' },
      verbose: { type: 'boolean', short: 'v' },
      help: { type: 'boolean', short: 'h' },
      test: { type: 'boolean' },
    },
  });
  const [cmd, ...rest] = positionals;
  if (!cmd || values.help || cmd === 'help') return out(HELP);

  const home = orchezHome();
  const store = new Store(dbPath(home));
  const engine = new Engine({ store, providers: defaultRegistry(), home });
  if (cmd === 'run' || cmd === 'start') sweepTempDirs();
  const verbose = !!values.verbose;

  switch (cmd) {
    case 'providers': {
      for (const p of await engine.providers.describe()) {
        const av = values.test && p.testable ? await engine.providers.test(p.id) : p.availability;
        const mark = av.ok ? c.green('ready  ') : c.dim('not yet');
        const flag = p.experimental ? c.yellow(' [experimental]') : '';
        out(`  ${mark} ${p.id.padEnd(17)} ${p.label.padEnd(33)} ${c.dim(av.detail)}${flag}`);
        // Subscription CLIs that aren't ready say what to do next.
        if (!av.ok && av.setup) {
          av.setup.steps.forEach((s, i) => out(c.dim(`            ${i + 1}. ${s}`)));
          if (av.setup.docsUrl) out(c.dim(`            Guide: ${av.setup.docsUrl}`));
        }
      }
      return;
    }
    case 'plan':
    case 'run': {
      const task = rest.join(' ').trim();
      if (!task) fail(`Describe the job: orchez ${cmd} "make a tic-tac-toe game in one HTML file"`);
      const providerId = values.provider ?? 'mock';
      if (values['allow-shell']) {
        // Shell access is never a default and never implied: the user says yes to it here.
        if (!values.yes) {
          if (!process.stdin.isTTY) fail(`--allow-shell: ${SHELL_WARNING} Add -y to confirm when you are not at a terminal.`);
          out(c.yellow(`--allow-shell: ${SHELL_WARNING}`));
          if ((await ask('Type "yes" to allow it: ')) !== 'yes') fail('Shell access was not allowed. Nothing was started.');
        }
        out(c.yellow(`Shell access is ON for this run. ${SHELL_WARNING}`));
      }
      out(c.dim(`Planning a team with ${engine.providers.get(providerId).label}...`));
      const run = await engine.createRun({
        task,
        providerId,
        model: values.model ?? null,
        teamSize: values.agents ? Number(values.agents) : undefined,
        settings: settingsFrom(values),
      });
      for (const e of store.eventsAfter(run.id)) if (e.type === 'run.warning') out(c.yellow(`Note: ${String(e.data.message)}`));
      out();
      printTeam(engine, run.id);
      out();
      if (cmd === 'plan') {
        out(c.dim(`Edit a card: pnpm orchez edit ${run.id} <agent>    Start: pnpm orchez start ${run.id}`));
        return;
      }
      if (!values.yes && !(await confirm('Start this team? [Y/n] '))) {
        out(c.dim(`Saved as a draft. Start later with: pnpm orchez start ${run.id}`));
        return;
      }
      return runHere(engine, run.id, verbose);
    }
    case 'start':
    case 'resume': {
      const run = mustRun(engine, rest[0]);
      if (canReplan(run, store.getAgents(run.id, { includeRemoved: true }).length)) {
        // Planning failed (a bad key, a used-up limit): plan the same job again, then stop at the draft.
        out(c.dim(`Planning failed last time (${run.statusNote ?? 'no reason recorded'}). Planning again...`));
        await engine.replan(run.id);
        out();
        printTeam(engine, run.id);
        out();
        out(c.dim(`Edit a card: pnpm orchez edit ${run.id} <agent>    Start: pnpm orchez start ${run.id}`));
        return;
      }
      return runHere(engine, run.id, verbose);
    }
    case 'runs': {
      const runs = store.listRuns();
      if (!runs.length) return out(c.dim('No runs yet. Try: orchez run "make a tic-tac-toe game"'));
      for (const r of runs) {
        const when = new Date(r.createdAt).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' });
        out(`  ${r.id}  ${r.status.padEnd(8)} ${c.dim(when.padEnd(16))} ${r.title} ${c.dim(`· ${r.providerId}`)}`);
      }
      return;
    }
    case 'status':
      return printTeam(engine, mustRun(engine, rest[0]).id);
    case 'log': {
      const run = mustRun(engine, rest[0]);
      let after = 0;
      const show = () => {
        const agents = store.getAgents(run.id, { includeRemoved: true });
        for (const e of store.eventsAfter(run.id, after, 5000)) {
          printEvent(e, agents, verbose);
          after = e.seq;
        }
      };
      show();
      if (!values.follow) return;
      await new Promise<void>(() => setInterval(show, 500));
      return;
    }
    case 'card': {
      const run = mustRun(engine, rest[0]);
      const a = findAgent(engine, run.id, rest[1] ?? '');
      if (values.full) return out(a.prompt);
      const card = toJobCard(a.prompt);
      out(`${c.bold(a.name)} ${c.dim(`(${a.id}, rev ${a.rev})`)}`);
      out(card.summary);
      if (card.why) out(c.dim(`Why: ${card.why}`));
      const section = (title: string, body: string) => {
        const items = bulletsToList(body);
        if (!items.length) return;
        out();
        out(c.bold(title));
        for (const i of items) out(`  - ${i}`);
      };
      section('Does', card.responsibilities);
      section('Rules', card.rules);
      section('Hands off', card.handoffs);
      section('Done when', card.doneWhen);
      return;
    }
    case 'edit': {
      const run = mustRun(engine, rest[0]);
      const a = findAgent(engine, run.id, rest[1] ?? '');
      const dir = mkdtempSync(join(tmpdir(), 'pg-edit-'));
      const file = join(dir, `${a.id}.md`);
      writeFileSync(file, a.prompt);
      const editor = process.env.VISUAL || process.env.EDITOR || 'vi';
      // Through the shell, so settings like EDITOR="code --wait" work; the file is passed as $1.
      const r = spawnSync('/bin/sh', ['-c', `${editor} "$1"`, 'sh', file], { stdio: 'inherit' });
      const next = readFileSync(file, 'utf8');
      rmSync(dir, { recursive: true, force: true });
      if (r.status !== 0) fail('Editor exited with an error; nothing saved.');
      if (next === a.prompt) return out(c.dim('No changes.'));
      const updated = await engine.updateAgent(run.id, a.id, { prompt: next }, { expectRev: a.rev });
      return out(`Saved ${updated.name}'s job card as rev ${updated.rev}.`);
    }
    case 'say': {
      const run = mustRun(engine, rest[0]);
      const body = rest.slice(1).join(' ').trim();
      if (!body) fail('What should the team hear?');
      const to = values.to ? findAgent(engine, run.id, values.to).id : 'all';
      engine.postMessage(run.id, { to, body });
      return out(`Sent to ${to === 'all' ? 'everyone' : to}. Agents read it at the start of their next turn.`);
    }
    case 'add-agent': {
      const run = mustRun(engine, rest[0]);
      const name = rest.slice(1).join(' ').trim();
      if (!name) fail('Give the new agent a name.');
      const a = await engine.addAgent(run.id, { name, role: values.role });
      return out(`Added ${a.name} (${a.id}). Give it a task or edit its card: pnpm orchez edit ${run.id} ${a.id}`);
    }
    case 'remove-agent': {
      const run = mustRun(engine, rest[0]);
      const a = findAgent(engine, run.id, rest[1] ?? '');
      await engine.removeAgent(run.id, a.id);
      return out(`Removed ${a.name}. Their open tasks were handed to teammates.`);
    }
    case 'pause': {
      const run = mustRun(engine, rest[0]);
      engine.pause(run.id);
      return out('Pausing. Agents finish their current step first.');
    }
    case 'delete': {
      const run = mustRun(engine, rest[0]);
      if (!values.yes) {
        if (!process.stdin.isTTY) fail(`This deletes ${run.id} ("${run.title}") and its folder ${run.workspace}. Add -y to confirm.`);
        const a = await ask(`Delete ${run.id} ("${run.title}") and its folder ${run.workspace}? [y/N] `);
        if (a !== 'y' && a !== 'yes') return out('Nothing deleted.');
      }
      const r = engine.deleteRun(run.id);
      return out(`Deleted ${run.id}${r.folderRemoved ? ' and its folder' : ''}.`);
    }
    case 'stop': {
      const run = mustRun(engine, rest[0]);
      engine.stop(run.id);
      return out('Stopped.');
    }
    default:
      fail(`Unknown command "${cmd}". Run orchez --help.`);
  }
}

main().then(
  () => process.exit(0),
  (err: Error) => fail(err.message),
);
