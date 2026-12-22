#!/usr/bin/env node
// Stands in for the real `claude` binary in tests. Records how it was called and
// prints a stream-json transcript like Claude Code does.
import { spawn } from 'node:child_process';
import { appendFileSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const log = process.env.FAKE_CLAUDE_LOG;
if (args[0] === 'auth') {
  // Like the real CLI: a key in the environment wins over the subscription login.
  const viaKey = !!process.env.ANTHROPIC_API_KEY;
  process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: viaKey ? 'api_key' : 'claude.ai', subscriptionType: viaKey ? undefined : 'max', email: 'secret@example.com' }));
  process.exit(0);
}
const stdin = readFileSync(0, 'utf8');
const sysFile = args.includes('--append-system-prompt-file') ? args[args.indexOf('--append-system-prompt-file') + 1] : null;
const system = sysFile ? readFileSync(sysFile, 'utf8') : null;
const systemMode = sysFile ? statSync(sysFile).mode & 0o777 : null;
// Which earlier fake processes are still alive at the moment this one starts: lets a test
// check that an orphan was gone before its replacement was started, not just afterwards.
const earlierAlive = () => {
  let lines = [];
  try {
    lines = readFileSync(log, 'utf8').trim().split('\n').filter(Boolean);
  } catch {
    return [];
  }
  return lines
    .map((l) => JSON.parse(l).pid)
    .filter((pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    });
};
const call = JSON.stringify({ pid: process.pid, args, cwd: process.cwd(), stdin, system, systemMode, apiKey: process.env.ANTHROPIC_API_KEY ?? null, baseUrl: process.env.ANTHROPIC_BASE_URL ?? null, earlierAlive: earlierAlive() }) + '\n';
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
// Write the init line before recording the call: a test may kill -9 the daemon as soon as it
// sees the record, and a write to the dead daemon's pipe fails with EPIPE, which ends this process.
out({ type: 'system', subtype: 'init', model: 'fake-model', apiKeySource: 'none' });
if (log) appendFileSync(log, call);
if (process.env.FAKE_CLAUDE_MODE === 'hang') {
  setInterval(() => {}, 1000);
  await new Promise(() => {});
}
if (process.env.FAKE_CLAUDE_MODE === 'crash') {
  process.stderr.write('segfault-ish crash\n');
  process.exit(3);
}
if (process.env.FAKE_CLAUDE_MODE === 'error') {
  out({ type: 'result', subtype: 'success', is_error: true, result: 'Usage limit reached' });
  process.exit(1);
}
if (process.env.FAKE_CLAUDE_MODE === 'narrate') {
  // A planner that reads code: it narrates (with braces and a code fence) before its final JSON.
  out({ type: 'assistant', message: { content: [{ type: 'text', text: 'Looking at `Option.get_help_record` {see below}:\n```python\nif self.deprecated: {}\n```' }] } });
  out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'r1', name: 'Read', input: { file_path: join(process.cwd(), 'core.py') } }] } });
  out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'r1', content: 'def f(): ...' }] } });
  out({ type: 'assistant', message: { content: [{ type: 'text', text: '{"title": "Final plan"}' }] } });
  out({ type: 'result', subtype: 'success', is_error: false, result: '{"title": "Final plan"}', usage: { input_tokens: 1, output_tokens: 1 }, num_turns: 3 });
  process.exit(0);
}
if (process.env.FAKE_CLAUDE_MODE === 'suite') {
  // A turn that edits, runs the tests (one failing run, then a passing one), then only looks.
  out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'e1', name: 'Edit', input: { file_path: join(process.cwd(), 'a.py') } }] } });
  out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'e1', content: 'ok' }] } });
  out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'b1', name: 'Bash', input: { command: 'python -m pytest' } }] } });
  out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'b1', is_error: true, content: 'Error: Exit code 1\n1 failed in 0.1s' }] }, tool_use_result: 'Error: Exit code 1\n1 failed in 0.1s' });
  out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'b2', name: 'Bash', input: { command: 'python -m pytest' } }] } });
  out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'b2', is_error: false, content: '3 passed in 0.1s' }] }, tool_use_result: { stdout: '...\n3 passed in 0.1s', stderr: '', interrupted: false } });
  out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'b4', name: 'Bash', input: { command: 'python -m pytest', run_in_background: true } }] } });
  out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'b4', is_error: false, content: 'Command running in background with ID: x1' }] }, tool_use_result: { stdout: '', stderr: '', interrupted: false } });
  out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'b3', name: 'Bash', input: { command: 'git diff' } }] } });
  out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'b3', content: 'diff' }] } });
}
if (process.env.FAKE_CLAUDE_MODE === 'batched') {
  // Two commands run in parallel: their results come back in one event, whose tool_use_result is only one of them.
  out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'p1', name: 'Bash', input: { command: 'python -m pytest' } }, { type: 'tool_use', id: 'p2', name: 'Bash', input: { command: 'git status' } }] } });
  out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'p1', is_error: false, content: '5 passed in 0.1s' }, { type: 'tool_result', tool_use_id: 'p2', is_error: false, content: 'nothing to commit' }] }, tool_use_result: { stdout: 'nothing to commit', stderr: '', interrupted: false } });
}
writeFileSync(join(process.cwd(), 'hello.txt'), 'hi\n');
out({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Write', input: { file_path: join(process.cwd(), 'hello.txt') } }] } });
out({ type: 'user', message: { content: [{ type: 'tool_result', content: 'ok' }] } });
if (process.env.FAKE_CLAUDE_MODE === 'unfinished') {
  // An answer without a report, then waiting on a background command forever.
  out({ type: 'result', subtype: 'success', is_error: false, result: 'Waiting for the tests to finish.', total_cost_usd: 0.01, num_turns: 2, usage: { input_tokens: 10, output_tokens: 5 } });
  setInterval(() => {}, 1000);
  await new Promise(() => {});
}
const report = '<report>{"status":"done","summary":"Wrote hello.txt"}</report>';
out({ type: 'assistant', message: { content: [{ type: 'text', text: `All set.\n${report}` }] } });
out({ type: 'result', subtype: 'success', is_error: false, result: `All set.\n${report}`, total_cost_usd: 0.01, num_turns: 2, usage: { input_tokens: 10, output_tokens: 5 } });
if (process.env.FAKE_CLAUDE_MODE === 'linger') {
  // Like Claude Code with a hung background command: the answer is out, but the CLI stays alive
  // for it. One command stays in the CLI's process group, one moved to a group of its own.
  // Node, not `sleep`: Windows has no sleep unless Git's usr/bin is on PATH.
  const hang = ['-e', 'setInterval(() => {}, 1e9)'];
  const same = spawn(process.execPath, hang, { stdio: 'ignore', windowsHide: true });
  const own = spawn(process.execPath, hang, { stdio: 'ignore', detached: true, windowsHide: true });
  if (process.env.FAKE_CLAUDE_PIDS) writeFileSync(process.env.FAKE_CLAUDE_PIDS, JSON.stringify([same.pid, own.pid]));
  setInterval(() => {}, 1000);
  await new Promise(() => {});
}
