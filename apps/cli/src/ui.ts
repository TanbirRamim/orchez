// Every byte the CLI prints goes through here: colour, symbols, tables, the spinner line and
// error formatting. The rules are in docs/CLI-STYLE.md; change that first.

import pc from 'picocolors';
import { homedir } from 'node:os';
import { ProjectError, ProviderError, SettingsError } from '@orchez/core';

export type Colors = ReturnType<typeof pc.createColors>;

export interface OutStream {
  isTTY?: boolean;
  columns?: number;
  write(s: string): unknown;
}

type Env = Record<string, string | undefined>;

/**
 * Colour is on only for a terminal, and never with NO_COLOR, TERM=dumb or --no-color.
 * FORCE_COLOR turns it on even in a pipe (FORCE_COLOR=0 turns it off), like Node and chalk.
 */
export function colorEnabled(stream: Pick<OutStream, 'isTTY'>, env: Env, noColorFlag = false): boolean {
  if (noColorFlag) return false;
  const force = env.FORCE_COLOR;
  if (force !== undefined && force !== '') return force !== '0' && force !== 'false';
  if (env.NO_COLOR) return false;
  if (env.TERM === 'dumb') return false;
  return !!stream.isTTY;
}

/** Same test as sindresorhus/is-unicode-supported: the Linux console and old Windows consoles can't draw these. */
export function unicodeSupported(env: Env, platform: string = process.platform): boolean {
  if (platform !== 'win32') return env.TERM !== 'linux';
  return !!(
    env.WT_SESSION ||
    env.TERMINUS_SUBLIME ||
    env.ConEmuTask === '{cmd::Cmder}' ||
    env.TERM_PROGRAM === 'vscode' ||
    env.TERM === 'xterm-256color' ||
    env.TERM === 'alacritty' ||
    env.TERMINAL_EMULATOR === 'JetBrains-JediTerm'
  );
}

export interface Symbols {
  ok: string;
  fail: string;
  active: string;
  idle: string;
  warn: string;
  hint: string;
  dot: string;
  arrow: string;
  ellipsis: string;
  spinner: string[];
}

const UNICODE: Symbols = {
  ok: '✓',
  fail: '✗',
  active: '●',
  idle: '○',
  warn: '!',
  hint: '›',
  dot: '·',
  arrow: '→',
  ellipsis: '…',
  spinner: ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'],
};
const ASCII: Symbols = {
  ok: 'v',
  fail: 'x',
  active: '*',
  idle: 'o',
  warn: '!',
  hint: '>',
  dot: '-',
  arrow: '->',
  ellipsis: '...',
  spinner: ['-', '\\', '|', '/'],
};

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
export const stripAnsi = (s: string) => s.replace(ANSI, '');
/** Display width: code points, ignoring escape codes. Good enough for the text Orchez prints. */
export const visibleWidth = (s: string) => [...stripAnsi(s)].length;

/** One output stream with its own colour decision. */
export class Printer {
  readonly c: Colors;
  constructor(
    readonly stream: OutStream,
    readonly color: boolean,
    readonly sym: Symbols,
    private readonly env: Env,
  ) {
    this.c = pc.createColors(color);
  }
  get tty() {
    return !!this.stream.isTTY;
  }
  /** Terminal width, or $COLUMNS, or 80. */
  get width() {
    return this.stream.columns || Number(this.env.COLUMNS) || 80;
  }
  line(s = '') {
    this.stream.write(s + '\n');
  }
  write(s: string) {
    this.stream.write(s);
  }
  /** Text in `backticks` is a command to type: cyan on a terminal, backticks kept without colour. */
  cmd(s: string) {
    return this.color ? s.replace(/`([^`]+)`/g, (_, x: string) => this.c.cyan(x)) : s;
  }
  /** Cut to `max` display columns with an ellipsis. Never cuts escape codes (call before colouring). */
  truncate(s: string, max: number) {
    const chars = [...s];
    if (chars.length <= max) return s;
    const e = this.sym.ellipsis;
    return chars.slice(0, Math.max(0, max - e.length)).join('') + e;
  }
}

export interface Ui {
  out: Printer;
  err: Printer;
  sym: Symbols;
  env: Env;
  /** What the person typed to start Orchez, for hints they can copy: `pnpm orchez`, `npx orchez` or `orchez`. */
  bin: string;
}

export function createUi(opts: { stdout?: OutStream; stderr?: OutStream; env?: Env; noColor?: boolean; platform?: string } = {}): Ui {
  const env = opts.env ?? process.env;
  const stdout = opts.stdout ?? process.stdout;
  const stderr = opts.stderr ?? process.stderr;
  const sym = unicodeSupported(env, opts.platform) ? UNICODE : ASCII;
  return {
    out: new Printer(stdout, colorEnabled(stdout, env, opts.noColor), sym, env),
    err: new Printer(stderr, colorEnabled(stderr, env, opts.noColor), sym, env),
    sym,
    env,
    bin: binName(env),
  };
}

/** How the person started Orchez, so every hint can be copied as is. */
export function binName(env: Env): string {
  const agent = env.npm_config_user_agent ?? '';
  // In a project (a clone), pnpm sets npm_command; `pnpm dlx orchez`, a one-off download like
  // npx, sets only the user agent, and there `pnpm orchez` would not be found.
  if (/^pnpm\//.test(agent)) return env.npm_command ? 'pnpm orchez' : 'pnpm dlx orchez';
  // npx (and `npm exec`) without a global install: plain `orchez` would not be found.
  if (/^npm\//.test(agent) && env.npm_command === 'exec') return 'npx orchez';
  return 'orchez';
}

/** `~/…` for paths under the home folder: shorter, and doesn't print the user name. */
export function tildify(p: string, home = homedir(), separator = process.platform === 'win32' ? '\\' : '/') {
  return home && (p === home || p.startsWith(home + separator)) ? '~' + p.slice(home.length) : p;
}

// ---------------------------------------------------------------------------
// Errors

/** An error the user can act on. `code` follows the table in docs/CLI-STYLE.md. */
export class CliError extends Error {
  readonly hints: string[];
  readonly code: number;
  constructor(message: string, opts: { hints?: string[]; code?: number } = {}) {
    super(message);
    this.hints = opts.hints ?? [];
    this.code = opts.code ?? 1;
  }
}

/** Wrong command, flag or argument: exit code 2. */
export class UsageError extends CliError {
  constructor(message: string, hints: string[] = []) {
    super(message, { hints, code: 2 });
  }
}

export function printError(ui: Ui, err: unknown) {
  const e = ui.err;
  const label = e.c.bold(e.c.red('error:'));
  if (err instanceof CliError) {
    e.line(`${label} ${e.cmd(err.message)}`);
    for (const h of err.hints) e.line(`${e.c.dim('hint:')} ${e.cmd(h)}`);
    return err.code;
  }
  const er = err instanceof Error ? err : new Error(String(err));
  e.line(`${label} ${e.cmd(er.message)}`);
  // Errors the engine throws on purpose are plain Errors with a sentence for the person, and
  // so are an AI that can't be reached or used (a bad key, no network), a bad setting and a
  // project Orchez can't copy or use. Anything else (TypeError, RangeError...) is a bug in Orchez.
  const bug = er.constructor !== Error && !(er instanceof ProviderError) && !(er instanceof SettingsError) && !(er instanceof ProjectError);
  if (bug) e.line(`${e.c.dim('hint:')} this looks like a bug in Orchez; please report it at https://github.com/TanbirRamim/orchez/issues`);
  if (ui.env.ORCHEZ_DEBUG && er.stack) e.line(e.c.dim(er.stack));
  else if (bug) e.line(`${e.c.dim('hint:')} ${e.cmd('set `ORCHEZ_DEBUG=1` to see the stack trace')}`);
  return 1;
}

export function warn(ui: Ui, message: string) {
  const e = ui.err;
  e.line(`${e.c.yellow(e.c.bold(`${ui.sym.warn}`))} ${e.cmd(message)}`);
}

// ---------------------------------------------------------------------------
// Tables

export type Cell = string | { text: string; style?: (s: string) => string };

const cellText = (c: Cell) => (typeof c === 'string' ? c : c.text);
const cellStyle = (c: Cell) => (typeof c === 'string' ? undefined : c.style);

/**
 * On a terminal: a dim upper-case header, columns aligned and fitted to the width, the
 * `flex` column cut with an ellipsis. In a pipe: tab-separated, no header, nothing cut,
 * no colour (the gh convention, so `cut -f` and `grep` work).
 */
export function table(
  p: Printer,
  header: string[] | null,
  rows: Cell[][],
  opts: { flex?: number; plain?: Cell[][]; indent?: number; aligned?: boolean; wrapLast?: boolean } = {},
) {
  if (!p.tty && !opts.aligned) {
    for (const r of opts.plain ?? rows) p.line(r.map(cellText).join('\t'));
    return;
  }
  const texts = rows.map((r) => r.map(cellText));
  const cols = header?.length ?? Math.max(0, ...texts.map((r) => r.length));
  const widths = Array.from({ length: cols }, (_, i) => Math.max(header?.[i]?.length ?? 0, ...texts.map((r) => visibleWidth(r[i] ?? ''))));
  const gap = 2;
  const indent = ' '.repeat(opts.indent ?? 0);
  const flex = opts.flex ?? cols - 1;
  const total = indent.length + widths.reduce((a, b) => a + b, 0) + gap * (widths.length - 1);
  const over = total - (p.width - 1);
  // Only a terminal has a width to fit; a file or a pipe gets every character.
  if (p.tty && over > 0) widths[flex] = Math.max(8, widths[flex] - over);
  const last = cols - 1;
  const lastStart = indent.length + widths.slice(0, last).reduce((a, b) => a + b + gap, 0);
  const fmt = (cells: string[], styles: ((s: string) => string)[] | null) =>
    indent +
    cells
      .map((t, i) => {
        const st = styles?.[i] ?? ((x: string) => x);
        // The last column can wrap under itself instead of being cut (long details).
        if (i === last && opts.wrapLast && p.tty) {
          return wrap(t, p.width - 1, lastStart)
            .split('\n')
            .map((l, j) => (j ? l.slice(0, lastStart) + st(l.slice(lastStart)) : st(l)))
            .join('\n');
        }
        const cut = p.tty ? p.truncate(t, widths[i]) : t;
        const pad = i === cells.length - 1 ? '' : ' '.repeat(Math.max(0, widths[i] - visibleWidth(cut)) + gap);
        return st(cut) + pad;
      })
      .join('')
      .trimEnd();
  if (header) p.line(p.c.dim(fmt(header.map((h) => h.toUpperCase()), null)));
  rows.forEach((r, i) => p.line(fmt(texts[i], r.map((c) => cellStyle(c) ?? ((s: string) => s)))));
}

/** Word-wrap `text` to `width`, indenting continuation lines by `indent` spaces. */
export function wrap(text: string, width: number, indent = 0): string {
  const max = Math.max(20, width - indent);
  const lines: string[] = [];
  for (const para of text.split('\n')) {
    let cur = '';
    for (const word of para.split(/\s+/).filter(Boolean)) {
      if (cur && visibleWidth(cur) + 1 + visibleWidth(word) > max) {
        lines.push(cur);
        cur = word;
      } else cur = cur ? `${cur} ${word}` : word;
    }
    lines.push(cur);
  }
  return lines.join('\n' + ' '.repeat(indent));
}

// ---------------------------------------------------------------------------
// Spinner / live status line

/**
 * One line at the bottom of the terminal (on stderr), redrawn in place. Does nothing when
 * stderr isn't a terminal: no animation ever ends up in a log file or a CI log.
 */
export class StatusLine {
  private timer: NodeJS.Timeout | null = null;
  private frame = 0;
  private text = '';
  private shown = false;
  readonly enabled: boolean;
  constructor(
    private readonly p: Printer,
    private readonly render?: () => string,
  ) {
    this.enabled = p.tty;
  }
  start(text = '') {
    if (!this.enabled) return this;
    this.text = text;
    this.p.write('\x1b[?25l');
    this.draw();
    this.timer = setInterval(() => this.draw(), 80);
    this.timer.unref();
    return this;
  }
  set(text: string) {
    this.text = text;
    if (this.timer) this.draw();
  }
  private draw() {
    const s = this.p.sym.spinner;
    this.frame = (this.frame + 1) % s.length;
    const body = this.render ? this.render() : this.text;
    const line = this.p.truncate(stripAnsi(body), this.p.width - 3);
    this.p.write(`\r\x1b[2K${this.p.c.cyan(s[this.frame])} ${this.p.c.dim(line)}`);
    this.shown = true;
  }
  /** Erase the line, print through `fn`, then draw it again. */
  around(fn: () => void) {
    this.clear();
    fn();
    if (this.timer) this.draw();
  }
  clear() {
    if (this.enabled && this.shown) {
      this.p.write('\r\x1b[2K');
      this.shown = false;
    }
  }
  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.clear();
    if (this.enabled) this.p.write('\x1b[?25h');
  }
}

export function formatDuration(ms: number) {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 10_000) return `${(Math.floor(ms / 100) / 10).toFixed(1)}s`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}

export function relativeTime(at: number, now = Date.now()) {
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 45) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.round(h / 24);
  if (d < 30) return `${d}d ago`;
  return new Date(at).toISOString().slice(0, 10);
}

/** 24-hour local clock time, the same in every locale. */
export function clock(at: number) {
  const d = new Date(at);
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':');
}

// ---------------------------------------------------------------------------
// Suggestions

/** Edit distance where a swap of two neighbouring letters is one edit. */
export function editDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  let prevprev = prev;
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      // Two swapped letters count as one typo (optimal string alignment).
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) cur[j] = Math.min(cur[j], prevprev[j - 2] + 1);
    }
    prevprev = prev;
    prev = cur;
  }
  return prev[n];
}

/** The closest candidate within an edit distance of 2 (or a unique prefix match), or null. */
export function closest(input: string, candidates: string[]): string | null {
  const x = input.toLowerCase();
  let best: string | null = null;
  let bestD = Infinity;
  for (const c of candidates) {
    const d = editDistance(x, c.toLowerCase());
    if (d < bestD) {
      best = c;
      bestD = d;
    }
  }
  const limit = x.length <= 3 ? 1 : 2;
  if (best && bestD <= limit) return best;
  const prefixed = candidates.filter((c) => c.startsWith(x) && x.length >= 2);
  return prefixed.length === 1 ? prefixed[0] : null;
}
