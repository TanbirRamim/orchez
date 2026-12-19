// Stands in for the real `codex` and `agy` binaries in tests. Both are put on PATH by the
// tests (see ../cli-bin), so Orchez finds them exactly as it would find the real ones.
// It records how it was called and replays a transcript from codex.json / agy.json.
//
// Environment:
//   FAKE_CODEX_SCENARIO / FAKE_AGY_SCENARIO   which transcript to replay (default "success")
//   FAKE_CODEX_LOGIN / FAKE_AGY_LOGIN         which `login status` answer to give ("hang" hangs)
//   FAKE_CLI_LOG                              append one JSON line per call here
//   FAKE_CLI_PIDFILE                          write the grandchild's pid here (spawnChild)
import { spawn } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const REPORT = '<report>{"status":"done","summary":"Wrote hello.txt"}</report>';

function load(name) {
  return JSON.parse(readFileSync(new URL(`./${name}.json`, import.meta.url), 'utf8'));
}

function readStdin() {
  try {
    return readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function valueAfter(args, flag) {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

function hangForever() {
  setInterval(() => {}, 1000);
}

function finish(entry, cwd) {
  if (!entry) {
    process.stderr.write('fake-cli: unknown scenario\n');
    process.exit(64);
  }
  // In a JSON line the placeholders must be escaped like any other string content.
  const fill = (line) => {
    const json = line.startsWith('{');
    const esc = (s) => (json ? JSON.stringify(s).slice(1, -1) : s);
    return line.replaceAll('{{CWD}}', esc(cwd)).replaceAll('{{REPORT}}', esc(REPORT));
  };
  for (const [file, body] of Object.entries(entry.writes ?? {})) writeFileSync(join(cwd, file), body);
  if (entry.ignoreSigterm) process.on('SIGTERM', () => {});
  if (entry.spawnChild) {
    // Like a shell command the agent started: it shares our stdout, so it holds the pipe open.
    // With ignoreSigterm it ignores SIGTERM too, like a stubborn test runner.
    const code = `${entry.ignoreSigterm ? "process.on('SIGTERM', () => {});" : ''} setInterval(() => {}, 1000)`;
    const child = spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'inherit', 'inherit'] });
    if (process.env.FAKE_CLI_PIDFILE) writeFileSync(process.env.FAKE_CLI_PIDFILE, String(child.pid));
  }
  if (process.env.FAKE_CLI_LEAVE_CHILD) {
    // A helper the agent started and forgot (a dev server): it doesn't hold our output open,
    // so the CLI exits normally and leaves it running in its process group.
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    child.unref();
    if (process.env.FAKE_CLI_PIDFILE) writeFileSync(process.env.FAKE_CLI_PIDFILE, String(child.pid));
  }
  for (const line of entry.stdout ?? []) process.stdout.write(fill(line) + '\n');
  if (entry.stderr) process.stderr.write(entry.stderr);
  if (entry.hang) return hangForever();
  process.exitCode = entry.exit ?? 0;
}

function log(cli, record) {
  if (!process.env.FAKE_CLI_LOG) return;
  const env = {};
  for (const k of ['CODEX_API_KEY', 'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'GEMINI_API_KEY', 'GOOGLE_API_KEY']) env[k] = process.env[k] ?? null;
  appendFileSync(process.env.FAKE_CLI_LOG, JSON.stringify({ cli, cwd: process.cwd(), env, ...record }) + '\n');
}

export function main(cli) {
  const args = process.argv.slice(2);
  const fx = load(cli);
  if (cli === 'codex') {
    if (args[0] === 'login' && args[1] === 'status') {
      log(cli, { args });
      const which = process.env.FAKE_CODEX_LOGIN || 'chatgpt';
      if (which === 'hang') return hangForever();
      return finish(fx.login[which], process.cwd());
    }
    if (args[0] !== 'exec') {
      process.stderr.write(`fake codex: unsupported command ${args[0]}\n`);
      process.exit(2);
    }
    const stdin = args.at(-1) === '-' ? readStdin() : '';
    const cwd = valueAfter(args, '-C') ?? process.cwd();
    log(cli, { args, stdin, workdir: cwd });
    return finish(fx.scenarios[process.env.FAKE_CODEX_SCENARIO || 'success'], cwd);
  }
  // agy
  if (args[0] === 'login' && args[1] === '--status') {
    log(cli, { args });
    const which = process.env.FAKE_AGY_LOGIN || 'signed-in';
    if (which === 'hang') return hangForever();
    return finish(fx.login[which], process.cwd());
  }
  let prompt = valueAfter(args, '-p') ?? null;
  let stdin = '';
  if (valueAfter(args, '--input-format') === 'stream-json') {
    // Documented: one {"event":"user"} object per line; the session ends when stdin closes.
    stdin = readStdin();
    const first = stdin.split('\n').find(Boolean);
    prompt = first ? JSON.parse(first).message.content : null;
  }
  log(cli, { args: args.map((a) => (a === prompt ? '<prompt>' : a)), prompt, stdinBytes: stdin.length, workdir: process.cwd() });
  return finish(fx.scenarios[process.env.FAKE_AGY_SCENARIO || 'success'], process.cwd());
}
