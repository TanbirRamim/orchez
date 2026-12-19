# Decisions

Short notes on why Orchez is built the way it is. Newest thinking wins; when something changes, edit the entry and say why.

## Name

Orchez, from orchestration. The tagline is "Orchestration made easy." Packages are `@orchez/core`, `@orchez/daemon`, `@orchez/web` and `@orchez/cli`, and the command is `orchez`.

## Positioning: visible work, no promises

Tools in this space (Paperclip and others) sell outcomes. Orchez sells the process: you see the team, every job card, every hand-off and review, and you can step in at any point. The UI and docs never claim the result will be right. Agents are told to say what they did not check.

## TypeScript monorepo, no build step

pnpm workspaces with `packages/core` and the `apps/*` packages. The core is plain TypeScript run through `tsx` with `allowImportingTsExtensions`, so there's no compile step between editing and running. Only the web app is built, with Vite. If we publish to npm, the core will need a real build; that can wait.

## Node 22 and `node:sqlite`

`node:sqlite` is built in from Node 22.13, so there's no native module to compile. `better-sqlite3` needs a working C toolchain at install time, and a native dependency is the most common reason a Node tool fails to install. The module prints an ExperimentalWarning; we load it through `createRequire` and hide that one warning. The full suite runs on Node 22 and 23; Node 24 hasn't been tried. pnpm is pinned to 10 (`packageManager`): the Corepack bundled with Node 22 can't start pnpm 12, and `corepack enable` is how the Quick start tells people to get pnpm.

## The database is the control plane

All state lives in one SQLite file (`~/.orchez/state.db`, WAL mode, busy timeout): runs, agents, tasks, messages and an append-only events table. The CLI, the daemon and the web UI all read and write that same file. That gives us three things cheaply:

- Pause and stop work from any process. The loop rereads the run's status between turns.
- The live feed is just "events after sequence N", which makes the SSE stream resumable with Last-Event-ID.
- Crash recovery is reading the database again.

## Run leases

Only one process may drive a run. It holds a lease, `host:pid:nonce`, and sends a heartbeat every 3 seconds. Another process may take the run over when the heartbeat is more than 15 seconds old, or right away if the owner is on this machine and its pid is gone (`process.kill(pid, 0)` throws ESRCH). The second rule came from the kill -9 test: without it, a daemon restarted within 15 seconds of a crash refused to resume its own runs. The daemon also checks for orphaned runs every 10 seconds.

A stale heartbeat doesn't always mean a dead owner. A laptop that slept, or a process that was stopped, comes back still believing it drives the run. So the lease is checked, not assumed:

- A heartbeat that finds another owner stops the loop at once and aborts its turns.
- The loop checks ownership on every pass.
- A turn checks it before writing files, before committing and merging (inside the git lock), and before touching the board.
- A process that lost the run changes nothing. The new owner has already reset the board.

Planning holds the lease too, from the moment the run row is written, and sends heartbeats while the planner works. The sweep only fails a planning run whose lease is stale or whose owner is dead.

**Agent processes.** CLI agents are started as process-group leaders (`detached`). Stop, timeouts and shutdown kill the whole group, so helpers an agent started go too, and a Ctrl-C meant for Orchez doesn't hit the agent directly. When a CLI exits on its own, anything it left running in its group (a dev server started with shell access, a hung test) is stopped as well. One function does this for every CLI provider (`runProcess` in `providers/util.ts`, signalling through `signalGroup` in `lease.ts`); the Codex and Antigravity adapters had their own opt-in copy before they were merged. Each agent's pid, host and start time are written to the database. When a process takes over a run, it first kills any recorded agent process that is still running. It checks the start time from `ps` (or `/proc` on a Linux system without `ps`) so a reused pid is never killed; a process whose start time can't be read is never treated as ours. Job-card and planner folders that a killed process left in the temp folder are swept when the daemon (or `orchez run`/`start`) starts, if they are over an hour old. Only then does it reset the board. A turn also refuses to start while a recorded process for that agent is still alive. So there is never a second agent in a worktree, even with `kill -9` and a quick restart. The CLI kills its agents on SIGTERM and SIGHUP.

When a run is recovered, agents marked as working are reset. A task that was cut off during its first attempt goes back to the board; one cut off while being fixed goes back to "changes" with the reviewer's notes kept. The half-finished turn is lost. The worktree keeps whatever files were written, and the next turn commits them.

**Changes during a turn.** The board can change while an agent works: the user moves a task, or someone removes the agent from another terminal. A turn records the task's status and owner when it starts. At the end it moves the task only if both are unchanged. Otherwise it leaves the board alone and says so in the feed. Removing an agent marks it removed in the database. The process driving the run sees that, stops the agent's turn, and deletes the worktree only after the turn has ended.

## Git worktrees per agent

Each run is a git repo. `main/` holds the integrated result and each agent has a worktree on `agents/<agent>`. Before a turn the agent's branch merges `main`. If that conflicts, the conflict markers are committed and the agent is told to resolve them. After a turn the agent's work is committed and merged into `main` with `--no-ff`. A conflicting merge is aborted and the task goes back to the agent.

`main` never contains markers, and that doesn't depend on the agent cooperating:

- Before every turn Orchez reads the files the agent changed and lists every one that still has a conflict hunk (`<<<<<<<`, then `=======`, then `>>>>>>>`). It doesn't rely on this merge's result, so a turn that was interrupted before resolving them can't hide them from the next one.
- Before every merge into `main` the same check runs on the branch. A branch with markers isn't merged. The task goes back as "changes", and each refusal counts as a round, so an agent that keeps ignoring them ends up under "Needs you" after `maxFixCycles`.
- A file that really needs such lines (a tutorial about git conflicts, say) will be caught too. That's the price of the guarantee.

`main/` is also the folder the user opens, so the user may edit it. Their unsaved edits are not a conflict an agent could fix. Before each round of turns, Orchez checks `main/` for changes to tracked files. Before each merge, it also checks for untracked files at paths the merge brings in. If it finds any, it pauses with the file names and spends no turn. Work that couldn't be merged stays on the agent's branch, and its task goes back so it is merged on the next turn. `.DS_Store` and similar desktop files are excluded in `.git/info/exclude`. A merge that fails with no conflicts and a clean `main/` is an error, never a "conflict".

Git runs with signing and hooks turned off so a user's global config can't break or slow down a run. All git calls for a run go through one lock, shared by every process on the machine: an in-process mutex plus a lock folder next to `main/`. A lock left by a dead process is taken over.

## Job cards as the single source of truth

An agent's whole system prompt is one markdown document with fixed sections: In one sentence, Why this agent, Responsibilities, Rules, Hand-offs, Done when. The UI's Plain view edits those sections and the Full prompt view edits the raw text; both change the same string. Each card is mirrored to `.team/agents/<id>.md` with Claude Code's agent frontmatter (name, description, model) plus our own fields (title, runtime, rev), so the files are useful outside Orchez. Every edit bumps `rev` and takes effect on the agent's next turn. A turn already running keeps the old prompt, and the event says so.

## The turn protocol

Agents end every turn with a `<report>{...}</report>` JSON block: summary, status, messages, new tasks (at most 3) and, when reviewing, a verdict with notes. Chat providers, which can't touch files, return files as `<file path="...">` blocks, and the engine writes them. Every path from a model is treated as hostile:

- `.git` in any spelling is refused: any case (macOS and Windows are case-insensitive), trailing dots and spaces, `GIT~1`, and characters HFS+ ignores.
- Absolute paths, `..`, colons and control characters are refused.
- No component may be a symbolic link, the canonical result must stay inside the worktree, and the final open uses `O_NOFOLLOW`. An existing file is replaced, not written through, so a hard link can't carry a write outside.
- One bad path means nothing in the batch is written.

Git runs in a worktree with an explicit `--git-dir` (taken from main's own `.git/worktrees/` registry) and `--work-tree`, and with every `GIT_*` environment variable removed. A `.git` file rewritten by an agent therefore can't send a commit to another repository; Orchez puts the link back and says so in the feed. Briefings list files with `lstat` and skip links, so a link can't pull a file from elsewhere into a prompt.

The parser is forgiving on purpose, because real models make small mistakes. It strips code fences, drops trailing commas, and if JSON parsing still fails, it pulls the fields out with patterns. The first real run broke on an unescaped quote inside a summary; the test suite includes that exact reply. A review with no readable verdict is never treated as approval: not a report that only says "done", not an empty verdict, not a salvaged report. The reviewer gets the task once more, and the briefing says the last review didn't count. If the second review has no verdict either, the task goes to "Needs you". Removing an agent never approves anything. Reviews it owed go to the teammate with the fewest reviews who didn't do the work. If there is nobody, the task goes to "Needs you".

## Scheduler

Reviews first, then fixes, then new work whose dependencies are done, with up to `parallel` agents working at once and one task per agent. A run has a turn budget (24 by default). When it runs out the run pauses and you can continue it. After `maxFixCycles` rounds of "changes requested", a task is marked blocked and shown under "Needs you" instead of looping forever. When nothing can move, the run pauses with a reason rather than spinning.

## Failure handling

A provider error, crash or timeout puts the task back and pauses the run with a readable note. Stop aborts in-flight turns (SIGTERM, then SIGKILL; for API calls, the HTTP request is cancelled) and doesn't count them as errors.

There is one kind of retry, and only for the API-key providers: a 429, a 5xx or a connection failure is retried up to 3 times with exponential backoff (1 s, 2 s, 4 s with jitter, honouring Retry-After up to 30 s). A rejected request like that isn't billed, and every retry shows up in the activity feed ("OpenAI API is rate limiting this key. Retrying in 2s (attempt 2 of 4)"), so it isn't silent. Nothing is retried once any part of the reply has arrived, after a timeout, or for any other error, because those can cost money. The timeout is for silence: an attempt is cancelled when nothing arrives for 10 minutes (`ORCHEZ_API_TIMEOUT_MS`), or after 60 minutes in all (`ORCHEZ_API_TOTAL_TIMEOUT_MS`). A total limit alone would cut off a long, healthy reply that is billed anyway. Error text is redacted before it is shortened, and every note that reaches the database is scrubbed of the keys set in the environment, whichever provider it came from. The SDKs' own retry loops are switched off so this is the only one.

A provider error while planning is different, because nothing has been built yet: there is no task to put back and nothing to resume. The run is marked failed with the reason ("Planning failed: No API key. Set ANTHROPIC_API_KEY..."), and the lease is released. Such a run can be planned again (`Engine.replan`, "Plan again" in the app, `orchez start <run>` in the CLI): the job, provider, settings and team size are kept, and replanning takes the lease first, exactly like a new run, so the recovery sweep never mistakes it for abandoned. Only a run with no team can be replanned. Start on it is refused with a sentence saying why, instead of starting an empty run that would finish at once. We chose this over pausing because a paused run promises a board that Resume continues, and a run without a plan has no board.

## Providers

Two kinds. Chat providers (mock, Ollama, the API-key providers) get text in and text out. Agentic providers (Claude Code, Codex, Antigravity) edit files in the worktree with their own tools.

- **Subscriptions only through official CLIs.** We run `claude -p`, `codex exec` and `agy` as the user's own signed-in tool. We never read credential files or reuse tokens. This is the line between "your tool on your machine" and reselling someone's subscription.
- **Claude Code flags.** `-p --output-format stream-json --verbose --safe-mode --strict-mcp-config --no-session-persistence --permission-prompts none --append-system-prompt-file <card>`. The job card goes in a 0600 file in a private temp folder, removed after the turn, not in argv, where any user on the machine can read it with `ps`. Agent turns add `--restricted`, file tools only and `--permission-mode acceptEdits`. Bash is added only with `allowShell`. `--restricted` confines Claude Code's file tools to the worktree, but not Bash: with shell access an agent can run any command as the user. So shell access is never a default and never comes from a request alone. The CLI asks for a typed yes. The daemon accepts it over the API only if it was started with `--allow-shell`, and settings from the API are validated: whole numbers in range, a real boolean, no unknown keys. Planner calls get `--tools ""`. Never `--bare`, because it skips the subscription login. API key variables are removed from the child's environment so nothing is billed to an API account by accident (Codex gets the same for `OPENAI_API_KEY`), and we warn if Claude reports any key source other than none.
- **Codex** runs `codex exec --json --ephemeral --skip-git-repo-check --ignore-user-config --sandbox workspace-write -c approval_policy="never" -C <worktree> -`, with the job card and briefing on stdin, so neither shows up in `ps` (the same reason Claude Code gets its job card from a private file). Planner calls get `--sandbox read-only`. Shell is off (`-c features.shell_tool=false`, plus `features.unified_exec=false` because that is a second shell tool) unless `allowShell`. Codex has no file-reading tool besides its shell, so with shell off it can't open files at all; a real run showed a reviewer approving work it couldn't see and a follow-up task blocking. Providers therefore say whether they can read files themselves (`readsFiles`). When they can't, the briefing carries the files' text, as for the chat providers, up to 100,000 characters for a CLI agent. We chose that over leaving Codex's shell on inside its `workspace-write` sandbox: shell access stays one rule for every provider (off unless the person turns it on), and the cost is tokens, not reach. Antigravity gets the same until a real run shows which file tools it has in `accept-edits` mode. Approval is "never" because exec mode rejects every approval request anyway; saying so up front lets the model work around a blocked action instead of failing mid-turn. `--ignore-user-config` is our counterpart of Claude's `--safe-mode`: the person's MCP servers and model provider stay out of agent turns, and the docs say sign-in still comes from `CODEX_HOME`. The reply comes from the JSONL stream (the last `agent_message`), not from `-o`, so there is no temp file. An `error` event alone is not a failure, because Codex also sends them for reconnects it recovers from; `turn.failed` or a non-zero exit is. `CODEX_API_KEY`, `OPENAI_API_KEY` and `OPENAI_BASE_URL` are removed from its environment, because `codex exec` prefers `CODEX_API_KEY` over the saved ChatGPT login. Sign-in status is the exit code of `codex login status`; we never show its output, because the API-key line contains a masked key.
- **Antigravity** replaced the Gemini CLI as Google's subscription path, and its terms allow headless use from another harness. We run `agy --output-format stream-json --mode accept-edits --disable-slash-commands --input-format stream-json` and write the job card and briefing to stdin as one `{"event":"user"}` line, then close stdin, which ends the session. The first version of the adapter passed the prompt as `-p <prompt>`; it moved to stdin when the branch was merged with the job-card fix, because an argument is readable by every user of the machine with `ps`, and Linux refuses a single argument over 128 KiB. The headless docs say stream-json input needs stream-json output and reads prompts only from stdin. Closing stdin also avoids the hang older versions had. With `allowShell` the mode is `auto` plus `--sandbox`. The research note suggested a pseudo-terminal (`node-pty`) for the "silent when stdout isn't a TTY" bug (issue #76); that bug was fixed in 1.1.1, and a native module would break `pnpm install` on machines without a compiler, so there is no PTY. Because versions before 1.1.1 exited 0 with no output when a request failed, a silent clean exit is treated as an error, never as an empty answer. `GEMINI_API_KEY` is removed from its environment; if the person set `modelProvider: "gemini"`, the CLI refuses to start and the run pauses with that explanation. Sign-in status is the exit code of `agy login --status`.
- **Both subscription CLIs** go through the same process code as Claude Code (`runProcess`, see "Agent processes" above): their own process group, the whole group signalled on stop or timeout (SIGTERM, then SIGKILL), anything left in the group swept when the CLI exits, and the pid recorded so a process that takes the run over can kill an orphan, checked against its start time. So a test runner or dev server the agent started can't keep the turn alive or outlive the daemon. Before the merge the branch had its own opt-in copy of the group logic; there is now one. Planner calls run in an empty temporary folder that is deleted afterwards, because an agentic CLI always has a working directory and it must not be the daemon's. Errors are turned into one sentence that says what to do (sign in, wait for the limit to reset, change the model, allow shell), and limits are never retried automatically. Both are marked experimental until a real run passes: they are tested only against fake CLIs on the PATH that replay transcripts from the docs.
- **API-key providers** use each vendor's official SDK, never hand-rolled HTTP: `@anthropic-ai/sdk` for Anthropic, `openai` for OpenAI, OpenRouter, Nebius Token Factory and any other OpenAI-compatible server, and `@google/genai` for Gemini. They are chat providers. Every request is streamed, so the feed shows "Writing index.html" as soon as the model starts a file block. They share one base class (`providers/api/common.ts`) that owns keys, retries, timeouts, cancellation and error wording, so all six behave the same way.
  - **Anthropic** calls the Messages API with `claude-sonnet-5-5` by default, `max_tokens` 64000 and server-side refusal fallback (`fallbacks: "default"`). With that fallback, a policy decline may be finished by Anthropic's designated fallback model, billed at that model's rate; `ORCHEZ_ANTHROPIC_FALLBACKS=off` turns it off. The 1.x SDK sends the key as a bearer token.
  - **OpenAI, OpenRouter, Nebius, OpenAI-compatible** use Chat Completions rather than the Responses API, because Chat Completions is the one every compatible server implements. Presets differ only in base URL, key variable and default model. Nebius uses `https://api.tokenfactory.nebius.com/v1/`, from its quickstart. The generic one needs `ORCHEZ_OPENAI_COMPAT_BASE_URL`, and the key is optional for local servers. Non-OpenAI presets never forward `OPENAI_ORG_ID`/`OPENAI_PROJECT_ID` headers.
  - **Gemini** uses `generateContentStream`. Vertex AI is switched off explicitly, so a stray `GOOGLE_GENAI_USE_VERTEXAI` can't send requests, and bills, somewhere else.
  - Replies that are cut off at the output limit, refused by a safety filter, empty, or end without a finish reason are errors that pause the run. They are not passed to the protocol parser as if they were complete.
  - **Test connection** makes one free request (list models; for OpenRouter `GET /key`, because its model list is public) and never generates tokens.
  - All six are marked experimental. They are tested against a local fake server with doc-sourced fixtures, and their auth and URL paths were checked against the live endpoints with deliberately fake keys (a free 401). None has completed a real generation, because we hold no paid keys.
- **Ollama** talks to `/api/chat`. It's tested with injected fetch replies only; it hasn't been run against a real Ollama yet.
- **Mock** is deterministic: a fixed team, a reviewer that asks for one round of changes, and options to be slow, fail on given calls or be strict. Every automated test uses it or a fake CLI script, so `pnpm test` costs nothing.

## API keys: where they live and the risks

Keys come only from environment variables of the process that runs Orchez (the daemon or the CLI): `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY` (or `GOOGLE_API_KEY`), `OPENROUTER_API_KEY`, `NEBIUS_API_KEY`, and `ORCHEZ_OPENAI_COMPAT_API_KEY` with `ORCHEZ_OPENAI_COMPAT_BASE_URL`. Model overrides are `ORCHEZ_<PROVIDER>_MODEL`; a model typed in the UI or passed with `--model` wins. Orchez itself never writes a key anywhere: not to SQLite, not to `~/.orchez`, not to the run folder, and not to logs. There is no key field in the UI on purpose. Storing secrets properly means the OS keychain, and that comes with the Tauri app.

What we do about leaks:

- The SDKs' loggers are turned off (`logLevel: 'off'`), so `ANTHROPIC_LOG=debug` and similar can't print request headers.
- Every error message goes through `redact()` before it can reach an event, a status note or the UI. It removes the exact key, anything shaped like a known key (`sk-ant-`, `sk-`, `sk-or-`, `AIza`), bearer tokens, `api_key=` pairs and `?key=` query parameters. A test checks that a 401 run leaves no trace of the key in the database.
- The Claude Code provider removes `ANTHROPIC_API_KEY` from its child's environment, including for `claude auth status`. Setting the key for the Anthropic API provider can therefore never switch Claude Code from your subscription to metered billing, or change how its status is reported.

Risks that remain, which the person should know about:

- Environment variables are readable by other processes running as the same user, and they end up in shell history or dotfiles if that is how they are set. Anyone who can run code as you can read the key.
- Anything that can reach the daemon can spend the key, because a run costs money. The daemon only answers on 127.0.0.1 with the Host, Origin and `x-orchez` checks above, but any local program could still start a run.
- The prompts, job cards and the files in the run folder are sent to the provider you pick. Don't point an API provider at files you can't share with that vendor.
- Server-side fallback (Anthropic) and `openrouter/auto` may route the request to a different model than the one you named, at that model's price.
- Retries are bounded, but a run with many turns still spends money on every turn. The turn budget (24 by default) is the cap. There is no dollar cap yet.

## Daemon and web UI

The daemon is Hono on `@hono/node-server`, bound to 127.0.0.1:4317. Because it can drive tools on your machine, it guards against other websites:

- The Host header must be localhost, which blocks DNS rebinding.
- Every change needs an `x-orchez: 1` header. A foreign page can't send that header without a CORS preflight, and we never approve one.
- An Origin header, when present, must be local.

It serves the built web app with an SPA fallback. The UI is React and Vite with hand-written CSS: one accent colour, neutral surfaces, light and dark. There are no gradients on text, no glow effects and no marketing hero; it should feel like Linear or Raycast. Destructive actions confirm inline instead of with `window.confirm`.

## Later

- Tauri desktop shell and onboarding without a terminal.
- A real paid run on each API-key provider, then drop the experimental flag.
- A dollar budget per run, using the token counts the providers already report.
- A real run on Antigravity, and Codex runs with `--allow-shell` and on a bigger project, then drop their experimental flags.
- A sandboxed way for agents to run and test code.
