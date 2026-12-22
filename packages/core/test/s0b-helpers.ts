import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { PLANNER_MARKER, git, type CodeAccess, type Provider, type ProviderRequest } from '../src/index.ts';

// Shared by the S0 follow-up tests (criteria.test.ts, approach.test.ts, notes.test.ts).

/** A real issue from the quality benchmark (benchmark/quality/prompts). */
export const issue = (name: string) => readFileSync(fileURLToPath(new URL(`./fixtures/issues/${name}.md`, import.meta.url)), 'utf8');
export const Q1 = issue('click-2983-argument-help');
export const Q2 = issue('click-2819-param-named-help');
export const Q4 = issue('rich-3762-typing-extensions');

/** A planner that answers from a script, and records what it was asked. */
export class PlannerScript implements Provider {
  id = 'script';
  label = 'Script';
  kind: 'agentic' | 'chat' = 'agentic';
  billing = 'subscription-cli' as const;
  defaultModel = null;
  readsForPlanning = true;
  readonly requests: ProviderRequest[] = [];
  constructor(private answers: unknown[]) {}
  async available() {
    return { ok: true, detail: '' };
  }
  async run(req: ProviderRequest) {
    this.requests.push(req);
    const a = this.answers[Math.min(this.requests.length - 1, this.answers.length - 1)];
    return { text: typeof a === 'string' ? a : JSON.stringify(a), usage: { costUsd: 0.01 } };
  }
}

export const planWith = (acceptance: unknown[]) => ({
  title: 'Help for arguments',
  agents: [
    { id: 'maker', name: 'Maker', role: 'Builds it.' },
    { id: 'checker', name: 'Checker', role: 'Checks it.' },
  ],
  tasks: [
    { title: 'Add help to arguments', assignee: 'maker', reviewer: 'checker' },
    { title: 'Final check', assignee: 'checker', check: true, dependsOn: [1] },
  ],
  acceptance,
});
export const S0_CRITERIA = ['Arguments show their help text', 'A deprecated argument with help text is still clearly marked as deprecated.'];
export const GOOD_CRITERIA = [
  { text: 'Arguments show their help text beside their name', check: 'run the issue example with --help and look for "NAME, then The name to print"' },
  {
    text: 'A deprecated argument shows (DEPRECATED) in its help row, with or without help text, as an option does',
    reference: 'Option.get_help_extra (src/click/core.py) adds the deprecated label even when help is None',
    check: 'declare a deprecated option and argument, each with and without help, and compare the rows side by side',
  },
];

/** A maker, a reviewer and a final check in a project; the maker records an approach. */
export class Team implements Provider {
  id = 'team';
  label = 'Team';
  kind = 'agentic' as const;
  billing = 'subscription-cli' as const;
  defaultModel = null;
  readsForPlanning = true;
  readonly requests: ProviderRequest[] = [];
  constructor(private review: Record<string, unknown> = {}) {}
  async available() {
    return { ok: true, detail: '' };
  }
  codeAccess({ allowShell, sandbox }: { allowShell: boolean; sandbox: boolean }): CodeAccess {
    return allowShell ? 'unconfined' : sandbox ? 'sandbox' : 'none';
  }
  async run(req: ProviderRequest) {
    this.requests.push(req);
    if (req.system.includes(PLANNER_MARKER)) {
      assert.ok(req.cwd && existsSync(join(req.cwd, 'src', 'app.py')), 'the planner reads a copy of the project');
      return { text: JSON.stringify(planWith([{ text: 'The app prints hello', check: 'run python3 src/app.py and see "hello"' }])) };
    }
    if (/## Your turn: REVIEW/.test(req.prompt)) {
      return {
        text: `<report>${JSON.stringify({ status: 'done', summary: 'Ran it.', review: { verdict: 'approve', notes: '' }, verified: { method: 'executed', how: 'python3 src/app.py printed hello' }, acceptance: [{ id: 'A1', met: true, evidence: 'printed hello' }], ...this.review })}</report>`,
        commandsRun: 1,
      };
    }
    if (/## Your turn: T2/.test(req.prompt)) {
      return { text: `<report>${JSON.stringify({ status: 'done', summary: 'Checked.', review: { verdict: 'approve' }, verified: { method: 'executed', how: 'ran it' }, acceptance: [{ id: 'A1', met: true, evidence: 'printed hello' }] })}</report>`, commandsRun: 1 };
    }
    writeFileSync(join(req.cwd!, 'src', 'app.py'), 'print("hello")\n');
    return { text: `<report>${JSON.stringify({ status: 'done', summary: 'Done.', approach: { picked: 'a print call', alternatives: ['logging'], probe: 'ran it, saw hello', why: 'simplest, no side effect' } })}</report>`, commandsRun: 1 };
  }
}

export async function project() {
  const dir = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'oz-s0b-')));
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'src', 'app.py'), 'print("hi")\n');
  await git(dir, ['init', '-q', '-b', 'main']);
  await git(dir, ['config', 'user.name', 'Pat Person']);
  await git(dir, ['config', 'user.email', 'pat@example.com']);
  await git(dir, ['add', '-A']);
  await git(dir, ['commit', '-q', '-m', 'first']);
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

