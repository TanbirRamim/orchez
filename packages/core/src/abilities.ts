import type { CodeAccess } from './sandbox.ts';

/**
 * What agents can really do in a run, in words. The planner gets it so it stops writing
 * duties nobody can carry out ("try it in a browser", "look up today's prices"), and each
 * agent gets the version for its own turn. Browser-safe: no Node imports.
 */
export interface TeamAbilities {
  /** Reviews and check tasks: how they can run code. */
  checksRunCode: CodeAccess;
  /** Work turns (building, writing): how they can run code. */
  workRunsCode: CodeAccess;
  /** Orchez opens web pages for reviews and check tasks (headless Chrome found, verify on). */
  pageCheck: boolean;
}

const CODE: Record<CodeAccess, string> = {
  none: 'cannot run anything',
  sandbox: 'can run code (scripts, tests, a quick `node app.js` or `python3 main.py`) in a sandbox: only its own folder is writable, there is no network, and nothing outside the project can be read',
  unconfined: 'can run shell commands with the shell access the person turned on',
};

export function plannerAbilities(a: TeamAbilities, opts: { project?: boolean } = {}): string {
  const lines = [
    'What the agents can and cannot do in this run:',
    opts.project
      ? '- Every agent can read and write files in its own copy of the person\'s project. They read the existing code themselves before changing it.'
      : '- Every agent can read and write files in the project folder. The folder starts empty except for GOAL.md, so there is no existing code or document to study.',
  ];
  if (a.checksRunCode === a.workRunsCode) {
    lines.push(`- Every agent ${CODE[a.workRunsCode]}.`);
  } else {
    lines.push(`- Reviews and check tasks ${CODE[a.checksRunCode]}. Building and writing turns ${CODE[a.workRunsCode]}.`);
  }
  lines.push(
    a.pageCheck
      ? '- Nobody can use a browser or click through a page. For reviews and check tasks, Orchez itself opens a web page (index.html) in a headless browser and hands the agent the page text, its controls, any console errors and, for agents that can open files, screenshots.'
      : '- Nobody can open a browser or see a web page; pages can only be checked by reading their code.',
    '- Nobody can use the internet: no web search, no downloads, no installing packages. Facts come from the model’s own knowledge and must be presented as such.',
    'Only give agents duties they can carry out with these abilities. Never ask anyone to "try it in a browser", "click through", "check on a phone", "look up current prices" or "install" something.',
  );
  if (a.workRunsCode !== 'none') {
    lines.push('Mark a task as a check ("check": true) when it tests or checks work instead of producing it. Makers run their own code and tests before they hand work over; reviews and check tasks run them again.');
  } else if (a.checksRunCode !== 'none') {
    lines.push('Mark a task as a check ("check": true) when it tests or checks work instead of producing it. Check tasks and reviews are where code gets run.');
  } else {
    lines.push('Mark a task as a check ("check": true) when it checks work instead of producing it. Checks can only read the work, so ask for checks that reading can settle.');
  }
  return lines.join('\n');
}

/** The "what you can do" section of one agent's turn. */
export function turnAbilities(input: { code: CodeAccess; pageCheck: 'given' | 'none' | 'failed'; verifying: boolean }): string {
  const lines = ['## What you can do on this turn', '- Read and write files in your folder: yes.'];
  lines.push(
    input.code === 'sandbox'
      ? '- Run code: yes, with your Bash tool, inside a sandbox. Only your folder is writable, there is no network, and files outside the project can’t be read. Run the code and its tests rather than only reading them. Don’t start servers that keep running.'
      : input.code === 'unconfined'
        ? '- Run code: yes, with shell access the person turned on. Commands run on their computer with their permissions, so run only what the task needs.'
        : '- Run code: no. You cannot run anything, so judge by reading.',
  );
  lines.push(
    input.pageCheck === 'given'
      ? '- Browser: no, but Orchez opened the web page for you. Its report is in your briefing.'
      : input.pageCheck === 'failed'
        ? '- Browser: no. Orchez tried to open the web page for you and could not (see your briefing).'
        : '- Browser: no.',
    '- Internet: no. You can’t look anything up. When a fact comes from your own knowledge and could be out of date, say so.',
  );
  if (input.verifying) {
    lines.push('Never claim you ran or saw something you didn’t. Say exactly how you checked (see "verified" in the report).');
  }
  return lines.join('\n');
}
