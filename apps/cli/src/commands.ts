// The command table: one place that drives argument parsing, help pages, "did you mean"
// and shell completions, so they can't drift apart.

import { wrap, type Printer } from './ui.ts';

export interface FlagSpec {
  name: string;
  short?: string;
  /** Placeholder for a value; flags without one are switches. */
  value?: string;
  desc: string;
}

export type Group = 'Run a team' | 'Watch' | 'Steer' | 'Set up';
export const GROUPS: Group[] = ['Run a team', 'Watch', 'Steer', 'Set up'];

export interface CommandSpec {
  name: string;
  group: Group;
  /** One line for the command list: capital first letter, no full stop. */
  summary: string;
  /** Arguments after the command name, gh syntax: <value>, [optional], {a|b}. */
  args: string;
  /** A few sentences for the command's own help page. */
  about?: string;
  flags: string[];
  examples: string[];
  aliases?: string[];
}

export const PROVIDER_IDS = [
  'claude-cli',
  'codex-cli',
  'agy-cli',
  'anthropic',
  'openai',
  'google',
  'openrouter',
  'nebius',
  'openai-compatible',
  'ollama',
  'mock',
];

export const FLAGS: Record<string, FlagSpec> = {
  provider: { name: 'provider', value: 'id', desc: `Which AI runs the team: ${PROVIDER_IDS.join(', ')} (default: the first tested one that is set up; experimental ones only by name; "mock" is a demo that uses no AI)` },
  model: { name: 'model', value: 'name', desc: "Model for that provider (default: the provider's own)" },
  agents: { name: 'agents', value: 'n', desc: 'Rough team size, 1 to 8' },
  'max-turns': { name: 'max-turns', value: 'n', desc: 'Turn budget for the whole run (default: 24)' },
  'more-turns': {
    name: 'more-turns',
    value: 'n',
    desc: 'Turns to add to the budget before it continues, 1 to 1000 (default, when the budget is used up: what the open tasks likely need, at least 4)',
  },
  parallel: { name: 'parallel', value: 'n', desc: 'Agents working at the same time (default: 2)' },
  steps: { name: 'steps', value: 'n', desc: 'Tool steps per agent turn, CLI providers only (default: 12)' },
  'no-verify': {
    name: 'no-verify',
    desc: "Don't let agents run code in a sandbox or checks open web pages; everyone works by reading the files",
  },
  'allow-shell': {
    name: 'allow-shell',
    desc: 'Let CLI agents run shell commands. They can run any command on your computer, with your permissions; Orchez asks first',
  },
  project: {
    name: 'project',
    value: 'folder',
    desc: 'Work in this git repository instead of an empty folder. The team starts from its last commit, and the result comes back as a new branch there (orchez/<job>); your checked-out branch and files are never touched',
  },
  yes: { name: 'yes', short: 'y', desc: 'Answer yes to the question this command asks' },
  quiet: { name: 'quiet', short: 'q', desc: 'Print only the final summary' },
  verbose: { name: 'verbose', short: 'v', desc: 'Also show minor steps: tool calls, merges, retries' },
  json: { name: 'json', desc: 'Print JSON instead of text' },
  follow: { name: 'follow', short: 'f', desc: 'Keep printing new activity until the run ends' },
  full: { name: 'full', desc: 'Print the whole job card, exactly as the agent reads it' },
  to: { name: 'to', value: 'agent', desc: 'Send to one agent instead of the whole team' },
  role: { name: 'role', value: 'text', desc: 'One sentence about what the new agent does' },
  test: { name: 'test', desc: 'Check API keys with a free request that generates no tokens' },
  port: { name: 'port', value: 'n', desc: 'Port to listen on (default: $ORCHEZ_PORT or 4317)' },
  'no-build': { name: 'no-build', desc: "In a clone of the repo, don't rebuild the web app first" },
  help: { name: 'help', short: 'h', desc: 'Show help for a command' },
  version: { name: 'version', short: 'V', desc: 'Show the version' },
  'no-color': { name: 'no-color', desc: 'Turn off colour (NO_COLOR=1 works too)' },
};

const PLAN_FLAGS = ['project', 'provider', 'model', 'agents', 'max-turns', 'parallel', 'steps', 'no-verify', 'allow-shell', 'yes'];

export const COMMANDS: CommandSpec[] = [
  {
    name: 'run',
    group: 'Run a team',
    summary: 'Plan a team for a job, then run it here',
    args: '"<job>"',
    about:
      'Plans a team, shows it, and asks before it starts (-y skips the question). The activity feed prints here while the team works. Press Ctrl-C once to pause after the current step, twice to stop.',
    flags: [...PLAN_FLAGS, 'quiet', 'verbose'],
    examples: [
      'orchez run "Make a tic-tac-toe game in one HTML file"',
      'orchez run "Write a one-page git cheat sheet" --provider claude-cli --model sonnet --max-turns 8 -y',
      'orchez run "Show me how a run works" --provider mock -y',
      'orchez run "Fix issue #12: dates are off by one day" --project ~/code/myapp',
    ],
  },
  {
    name: 'plan',
    group: 'Run a team',
    summary: 'Plan a team without starting it',
    args: '"<job>"',
    about: 'Plans a team and saves it as a draft, so you can read and edit the job cards before anything runs.',
    flags: PLAN_FLAGS,
    examples: ['orchez plan "Port the API docs to Markdown" --provider claude-cli', 'orchez edit last builder', 'orchez start last'],
  },
  {
    name: 'start',
    group: 'Run a team',
    summary: 'Start or continue a run in this terminal',
    args: '<run>',
    about:
      'Starts a draft, or continues a paused or stopped run. A run that used up its turn budget gets more turns, and the summary says how many. If its planning failed, it plans the same job again and stops at the draft.',
    flags: ['more-turns', 'quiet', 'verbose'],
    examples: ['orchez start last', 'orchez start last --more-turns 10'],
    aliases: ['resume'],
  },
  {
    name: 'runs',
    group: 'Watch',
    summary: 'List runs, newest first',
    args: '',
    flags: ['json'],
    examples: ['orchez runs', 'orchez runs --json | jq -r ".[0].id"'],
  },
  {
    name: 'status',
    group: 'Watch',
    summary: "Show a run's team and task board",
    args: '<run>',
    flags: ['json'],
    examples: ['orchez status last', 'orchez status last --json | jq ".tasks[].status"'],
  },
  {
    name: 'log',
    group: 'Watch',
    summary: "Show a run's activity feed",
    args: '<run>',
    about: 'With --json, prints one JSON object per line (NDJSON), which works with --follow too.',
    flags: ['follow', 'json', 'verbose'],
    examples: ['orchez log last', 'orchez log last --follow'],
  },
  {
    name: 'open',
    group: 'Watch',
    summary: "Open a run's web page in your browser",
    args: '<run>',
    about:
      "Serves the run's result folder on 127.0.0.1, read-only, and opens its index.html in your browser. Press Ctrl-C to stop serving it.",
    flags: [],
    examples: ['orchez open last'],
  },
  {
    name: 'card',
    group: 'Watch',
    summary: "Show an agent's job card",
    args: '<run> <agent>',
    flags: ['full'],
    examples: ['orchez card last builder', 'orchez card last builder --full'],
  },
  {
    name: 'say',
    group: 'Steer',
    summary: 'Send the team a message',
    args: '<run> "<text>"',
    about: 'Agents read it at the start of their next turn.',
    flags: ['to'],
    examples: ['orchez say last "Use plain CSS, no frameworks"', 'orchez say last "Add tests for the parser" --to tester'],
  },
  {
    name: 'edit',
    group: 'Steer',
    summary: "Edit an agent's job card in $EDITOR",
    args: '<run> <agent>',
    about: 'Opens the full card in $VISUAL or $EDITOR. The change applies from the agent\'s next turn.',
    flags: [],
    examples: ['orchez edit last builder', 'EDITOR="code --wait" orchez edit last tester'],
  },
  {
    name: 'add-agent',
    group: 'Steer',
    summary: 'Add an agent to a run',
    args: '<run> "<name>"',
    flags: ['role'],
    examples: ['orchez add-agent last "Docs writer" --role "Keeps the README in step with the code"'],
  },
  {
    name: 'remove-agent',
    group: 'Steer',
    summary: 'Remove an agent; their open tasks go to teammates',
    args: '<run> <agent>',
    flags: [],
    examples: ['orchez remove-agent last tester'],
  },
  {
    name: 'pause',
    group: 'Steer',
    summary: 'Pause a run after the current step',
    args: '<run>',
    flags: [],
    examples: ['orchez pause last'],
  },
  {
    name: 'handback',
    group: 'Steer',
    summary: "Hand a project run's work back as a branch now",
    args: '<run>',
    about:
      'For a run started with --project. A finished run does this by itself; this makes or updates the branch for a run that is stopped, paused or still running, with what the team merged so far. Only that branch is written in your repository.',
    flags: [],
    examples: ['orchez handback last'],
  },
  {
    name: 'stop',
    group: 'Steer',
    summary: 'Stop a run now',
    args: '<run>',
    about: 'Interrupts running turns. Their partial work stays in the agents\' folders, and `orchez start` continues the run.',
    flags: [],
    examples: ['orchez stop last'],
  },
  {
    name: 'delete',
    group: 'Steer',
    summary: 'Delete a run and its folder',
    args: '<run>',
    about: 'Asks first; -y skips the question. Stop a running run before deleting it.',
    flags: ['yes'],
    examples: ['orchez delete r09a0735eb4', 'orchez delete last -y'],
  },
  {
    name: 'providers',
    group: 'Set up',
    summary: 'Show which AI providers are ready on this machine',
    args: '',
    about: 'Subscription CLIs that are not ready list the steps to set them up.',
    flags: ['test', 'json'],
    examples: ['orchez providers', 'orchez providers --test', 'orchez providers --json | jq -r ".[] | select(.ready) | .id"'],
  },
  {
    name: 'serve',
    group: 'Set up',
    summary: 'Start the web app on localhost',
    args: '',
    about: 'Serves the web app on localhost. Press Ctrl-C to stop; running teams resume next time. In a clone of the repo, it first rebuilds the web app if its files changed.',
    flags: ['port', 'allow-shell', 'no-build'],
    examples: ['orchez serve', 'orchez serve --port 4318'],
  },
  {
    name: 'completion',
    group: 'Set up',
    summary: 'Print a shell completion script',
    args: '{bash|zsh|fish}',
    about: 'Completes commands, flags and provider ids. Add the line for your shell to its startup file:',
    flags: [],
    examples: [
      'echo \'source <(orchez completion bash)\' >> ~/.bashrc',
      'echo \'source <(orchez completion zsh)\' >> ~/.zshrc',
      'orchez completion fish > ~/.config/fish/completions/orchez.fish',
    ],
  },
];

export function findCommand(name: string): CommandSpec | undefined {
  return COMMANDS.find((c) => c.name === name || c.aliases?.includes(name));
}

/** parseArgs options for a command: its own flags plus the ones every command takes. */
export function parseOptions(cmd: CommandSpec | undefined) {
  const names = [...(cmd?.flags ?? []), 'help', 'no-color', ...(cmd ? [] : ['version'])];
  const opts: Record<string, { type: 'string' | 'boolean'; short?: string }> = {};
  for (const n of names) {
    const f = FLAGS[n];
    opts[f.name] = { type: f.value ? 'string' : 'boolean', ...(f.short ? { short: f.short } : {}) };
  }
  return opts;
}

// ---------------------------------------------------------------------------
// Help

const heading = (p: Printer, s: string) => p.c.bold(s);
const usageLine = (bin: string, cmd: CommandSpec) => `${bin} ${cmd.name}${cmd.args ? ` ${cmd.args}` : ''}${cmd.flags.length ? ' [flags]' : ''}`;

function flagRows(p: Printer, names: string[]) {
  const left = (f: FlagSpec) => `${f.short ? `-${f.short}, ` : '    '}--${f.name}${f.value ? ` <${f.value}>` : ''}`;
  const specs = names.map((n) => FLAGS[n]);
  const w = Math.max(...specs.map((f) => left(f).length)) + 3;
  return specs.map((f) => `  ${left(f).padEnd(w)}${wrap(f.desc, p.width - 1, w + 2)}`);
}

/** `orchez` in examples becomes whatever the person typed (`pnpm orchez`), so they can copy it. */
const ex = (bin: string, s: string) => s.replace(/(^|\s|\(|')orchez(?= )/g, `$1${bin}`);

export function renderHelp(p: Printer, bin: string, home: string, version: string): string {
  const L: string[] = [];
  L.push(`Orchez ${version}: a small team of AI agents on a shared task board, on your machine.`);
  L.push('');
  L.push(`${heading(p, 'Usage:')} ${bin} <command> [flags]`);
  const w = Math.max(...COMMANDS.map((c) => c.name.length)) + 2;
  for (const g of GROUPS) {
    L.push('');
    L.push(heading(p, `${g}:`));
    for (const c of COMMANDS.filter((x) => x.group === g)) L.push(`  ${p.c.cyan(c.name.padEnd(w))}${c.summary}`);
  }
  L.push('');
  L.push(heading(p, 'Flags:'));
  L.push(...flagRows(p, ['help', 'version', 'no-color']));
  L.push('');
  L.push(heading(p, 'Examples:'));
  for (const e of ['orchez run "Make a tic-tac-toe game in one HTML file" --provider claude-cli', 'orchez status last', 'orchez log last --follow'])
    L.push(`  ${ex(bin, e)}`);
  L.push('');
  L.push('<run> is a run id, the start of one, or "last".');
  L.push(`Runs live in ${home} (set ORCHEZ_HOME to move them).`);
  L.push(`Learn more: ${p.cmd(`\`${bin} <command> --help\``)} ${p.c.dim('·')} https://orchez.tanbirramim.com`);
  return L.join('\n');
}

export function renderCommandHelp(p: Printer, bin: string, cmd: CommandSpec): string {
  const L: string[] = [];
  L.push(`${cmd.summary}.`);
  if (cmd.about) {
    L.push('');
    L.push(wrap(cmd.about, p.width - 1));
  }
  L.push('');
  L.push(`${heading(p, 'Usage:')} ${usageLine(bin, cmd)}`);
  if (cmd.aliases?.length) L.push(`${heading(p, 'Alias:')} ${cmd.aliases.map((a) => `${bin} ${a}`).join(', ')}`);
  L.push('');
  L.push(heading(p, 'Flags:'));
  L.push(...flagRows(p, [...cmd.flags, 'help']));
  if (cmd.examples.length) {
    L.push('');
    L.push(heading(p, 'Examples:'));
    for (const e of cmd.examples) L.push(`  ${ex(bin, e)}`);
  }
  return L.join('\n');
}
