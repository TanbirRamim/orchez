# How Orchez fits together

A short map of the code for people who want to change it. CONTRIBUTING.md covers setup, tests and the PR flow; this page is about where things live and how a run moves through them.

## The packages

| Package | What it owns |
| --- | --- |
| `packages/core` | Everything that matters: the `Engine`, the SQLite `Store`, the planner, the scheduler, one agent turn, git worktrees, checks and all providers. No HTTP, no UI. |
| `apps/daemon` | A small Hono server (`createApp`, `startDaemon` in `src/server.ts`). It turns HTTP calls into `Engine` calls, streams run events over SSE and serves the built web app. Default port 4317. |
| `apps/cli` | The `orchez` command. `src/main.ts` runs commands with its own in-process `Engine`; `orchez serve` (`src/serve.ts`) starts the daemon in the same process instead, and in a clone it rebuilds the web app first when it's out of date. |
| `apps/web` | The React UI (Vite). It talks to the daemon only through `src/api.ts`; `src/hooks.ts` keeps a run snapshot fresh from the event stream. It also imports a few pure helpers from core (`@orchez/core/types`, `prompt`, `describe`, `estimate`, `choose`), never the engine. |
| `packages/orchez` | The npm package. `build.mjs` bundles the CLI, daemon and core into `dist/orchez.js` with esbuild and copies the built web app into `web/`; `bin/orchez.js` checks the Node version and loads the bundle. |

The daemon and the CLI both build the same thing: `new Store(dbPath(home))` plus `new Engine({ store, providers: defaultRegistry(), home })`. So anything you add to the engine shows up in both.

## Where state lives

- `~/.orchez/state.db` (or `$ORCHEZ_HOME/state.db`): one SQLite file with the tables `runs`, `agents`, `tasks`, `messages`, `events` and `processes`. See `SCHEMA` and the migrations in `packages/core/src/store.ts`.
- `~/.orchez/runs/<run id>/main/`: a git repo per run. This is the result the user gets.
- `~/.orchez/runs/<run id>/worktrees/<agent id>/`: one git worktree per agent, on branch `agents/<agent id>`. Agents never write to `main/` directly.
- `.team/` inside the run's repo mirrors every job card, so edits to a card are a git diff (`Engine.syncTeamFolder`).

Every change to a run is also an event row. The UI and the CLI never compute state on their own: they read a snapshot and follow events.

## A run, start to finish

```mermaid
flowchart LR
  A[createRun] --> B[plan: Workspace.init + planTeam]
  B --> C[draft: user reviews the team]
  C --> D[start: Engine loop]
  D --> E[pickWork]
  E --> F[runTurn]
  F --> G[commitAll + integrate into main]
  G --> H[applyOutcome moves the task]
  H --> E
  H --> I[done when every task is done]
```

1. **Create.** `Engine.createRun` (`packages/core/src/engine.ts`) checks the input, stores a run with status `planning` and starts planning. The daemon passes `wait: false` and returns at once; the CLI waits.
2. **Plan.** `Engine.plan` calls `Workspace.init` (a fresh repo with `GOAL.md`), or for a project run `Workspace.initFrom` with `cloneProject` (see "Existing projects" below), then `planTeam` in `planner.ts` asks the provider for a team. The planner prompt sizes the team and the tasks to the job and to the turn budget, and asks for a final task marked `"check": true` for someone who didn't build the work. `normalizePlan` cleans up whatever came back (it also marks a last task that looks like a check as one when the model forgets), and such a task is stored with `kind: 'check'`. After two unusable replies `fallbackPlan` gives a simple two-person team. The planner's token usage and cost, summed over both tries, go on the `run.planned` event (or on the `failed` status event when planning fails after the planner answered). Agents and tasks go into the store, the cards go into `.team/`, and the run becomes `draft`, with a note from `budgetNote` (`estimate.ts`) if the plan looks too big for the budget. If the provider fails, the run is `failed` and `Engine.replan` can try again with the same job.
3. **Review the team.** In `draft` the user edits cards, agents and tasks (daemon routes under `/api/runs/:id/agents` and `/tasks`). A job card is one Markdown document; `prompt.ts` parses and writes its sections, so the plain and advanced editors can't drift apart. Renaming an agent also updates its teammates' cards (`renameSelfInPrompt`, `updateTeammateInPrompt`).
4. **Loop.** `Engine.start` sets `running` and starts the loop. Each round, `pickWork` in `scheduler.ts` gives every idle agent one thing, in this order: a review waiting for it, its own work that came back with changes, then its next `todo` task whose dependencies are done. The settings `parallel` and `maxTurns` cap how many turns run at once and in total. The loop pauses instead of running a turn if `main/` has the user's unsaved edits, and when nothing can move it explains why with `stallReason`.
5. **One turn.** `runTurn` in `turn.ts`:
   - syncs the agent's worktree with `main` (`Workspace.syncFromMain`);
   - on a review or check turn, opens the result's web page in headless Chrome when there is one (see "Checks" below);
   - builds the briefing (`buildBriefing` in `protocol.ts`) and calls `provider.run`;
   - reads the agent's report with `parseReport`; for chat providers it also writes the `<file>` blocks from the reply with `Workspace.writeFiles`;
   - under the run's git lock, commits in the worktree (`commitAll`) and merges into `main` (`integrate`);
   - moves the task with `applyOutcome`.

   If anything throws, the task goes back to where it was and the run pauses with a readable note. Nothing is half-applied on the board.
6. **Review.** When a worker reports `done` and the task has a reviewer, the task goes to `review` instead of `done`. The reviewer's turn ends in `approve` (task `done`), changes requested (task `changes`, back to the worker or to someone it names), or `blocked` once the task has used up the run's fix rounds (`maxFixCycles`). A review with no readable verdict never counts as approval: the reviewer is asked once more, and a second miss blocks the task.
7. **Questions.** An agent can ask the person something: the report's `question` field, a message to the user that asks something (`asksSomething`), or a `blocked` report. The question is stored on the task, and while it is open the task can't be `done` or approved; it waits as `blocked`. `Engine.answerTask` (`POST /api/runs/:id/tasks/:taskId/answer`) records the answer in the task's `answers`, sends it to the owner and puts a blocked task back in its owner's queue. Every later briefing lists the answers. `openQuestions` in `report.ts` is what the app and the CLI show as still waiting.
8. **Finish.** When every task is `done` the run is `done`; a project run is then handed back as a branch (`handBackAtEnd`). `runReport` in `report.ts` decides whether it was really tested (some check ran the work or opened the page) and the run's note says so. Running out of turns stops it (`stopped`); the user can continue it, and with no number given `moreTurns` in `estimate.ts` picks how many to add.

Run statuses are `planning`, `draft`, `running`, `paused`, `done`, `stopped` and `failed`. Task statuses are `todo`, `doing`, `review`, `changes`, `done` and `blocked`, and a task's kind is `work` or `check`. All are in `packages/core/src/types.ts`.

## Existing projects

`packages/core/src/project.ts` holds everything about a run that starts from the user's repository instead of an empty folder. The run stores a `ProjectRef` in `runs.project` (`types.ts`).

- **Inspect.** `inspectProject` runs before a run exists (`Engine.createRun`, `POST /api/projects/inspect` for the app's picker) and throws a `ProjectError` with what to do for anything it can't use: outside the allowed roots (home and `ORCHEZ_PROJECT_ROOTS`, never the root itself or Orchez's home), a project that holds Orchez's home, not a repository, bare, no commits, a merge, rebase, cherry-pick, revert or bisect in progress, more than `MAX_PROJECT_FILES` (counted before `git status`, which runs with a time limit), uncommitted changes, or Git LFS (`filter=lfs` in a `.gitattributes`). It records the commit and branch, finds ignored environments (`findEnvs`: `node_modules`, a venv with `pyvenv.cfg`; one whose link leads to the home folder or above it, around the project, or into Orchez's data is left out with a warning) and a test command (`detectTestCommand`), and warns about untracked files, submodules and size.
- **Copy.** `cloneProject` clones the repository's checked-out branch (`--single-branch --no-tags`) into the run's `main/` without a remote (a git `gc --auto` that packs the project while it's copied can make the hard-linked copy fail; `cloneRaced` spots that and it is tried again, at most twice, with `--no-local`), fetches the recorded commit if the person switched branch since, and checks it out as `main`. It's a clone, not a worktree, so the team never writes into the user's `.git`. `envExcludes` adds the linked environments and test caches to the clone's `info/exclude`.
- **Plan and work.** `projectOverview` (tree, README, build files) goes into the planner prompt inside `<project>`, and `projectRules` into every turn's system prompt. `runTurn` calls `linkEnvs` after each sync when the turn is sandboxed (and `unlinkEnvs` when it isn't, so an unconfined install can't follow the link), and the environments' folders go into the sandbox's `allowRead` and `denyWrite`.
- **Hand back.** `handBackProject` builds one commit on top of the start commit from `main`'s tree minus `.team/` (in a temporary index, by the user's git identity), stores it under a fresh `refs/orchez/handback-<random>` in the run's repo, fetches the objects into the user's repository (with `fetch.fsckObjects`, no ref written), and then sets `refs/heads/orchez/<name>` with one `update-ref` that fails if the branch was made or moved meanwhile. Those are the only writes into their repository: no checkout, no index, no hooks. Before writing, it checks that `git rev-parse --show-toplevel` is still the project's own folder (not a repository around it) and that the folder is still in an allowed place, and it refuses a hand-back with a symbolic link that is absolute or leads out of the project. A branch still at the last hand-back gets a new commit on top of it (a fast-forward, never forced); a deleted one is made again if the name is still free; otherwise the name gets `-2`, `-3`. The fetch runs without auto-maintenance or submodule fetches. `Engine.handBack` (`POST /api/runs/:id/handback`, `orchez handback`) runs it under the git lock and emits `run.handback`. `projectChanges` and `projectFileDiff` give the app the changed files and diffs against the start commit (`GET /api/runs/:id/changes`, `/diff`).

## Usage and cost

`runUsage` in `usage.ts` adds up a run's cost and tokens from the `run.planned` event and every `turn.end`, per agent too. The CLI summary and the app's Result tab (`GET /api/runs/:id/usage`) both use it, so they show the same number.

## Checks

Reviews and check tasks verify the work, unless the run's `verify` setting is off. Makers get the same sandbox, so they run their own code before they hand it over:

- **The page.** If Chrome is installed, `findEntryPage` (`site.ts`) finds the result's web page and `checkPage` in `render.ts` opens it in headless Chrome (`chrome.ts`). The page can only reach its own files. Console errors, blocked requests, text, controls and layout go into the briefing (`formatPageCheck`), and agents that can open files also get screenshots in a `.orchez/` folder that is removed after the turn.
- **Running code.** Chat providers never run code. With `allowShell` off, a check on a provider with a sandbox (only Claude Code for now) may run code inside it: confined to its own worktree, no network, no secrets (`sandboxPolicy` in `turn.ts`, `claudeSandboxSettings` in `sandbox.ts`). With `allowShell` on, every agentic provider, Claude Code included, runs commands unconfined, as the user; without it, Codex and Antigravity can't run code at all (`codeAccessOf` in `providers/types.ts`).
- **Honest claims.** The report says how it checked (`executed`, `rendered` or `read`). `checkClaim` in `turn.ts` holds the claim to what happened: `executed` becomes `read` when the turn couldn't run code or ran no command, and `rendered` becomes `read` when Orchez opened no page. A provider that doesn't count its commands isn't held to the command count.

- **Test evidence.** In a project with a test command, `suite.ts` reads what test runners print (`parseTestOutput`), runs the suite on the starting commit in Orchez's own Seatbelt sandbox (`defaultSuiteRunner`, started from `Engine.startBaseline` while the planner works; event `suite.baseline`), and recognises a turn's last change-free run of exactly that command in the provider's `steps` (`finalSuiteStep`), recorded against the tree of the turn's commit (event `suite.run`), unless the agent's folder holds files git ignores that Orchez doesn't know as caches or links (`Workspace.ignoredExtras`): the run saw those too. When the maker handed over code with no such run and the starting commit's run was quick, `runTurn` runs the suite itself in a fresh detached checkout of the maker's commit (`orchezSuiteRun`, recorded `by: 'orchez'`), like the baseline. `reusableEvidence` gives a review or check a run of exactly the code it starts from, never across a change and never when two runs of it disagree (`flakyTests`); `checkClaim` then accepts `executed` without a command, if the turn left the tree unchanged, and records whose run it was. `Engine.coverFinalCheck` marks a one-task job's planned final check done when the approving review's tree is the tree the run ends with and a `suite.run` by Orchez or by that reviewer on it passed with at least as many tests as the starting commit's complete run. Each record keeps the `runner` whose summary it showed; only `READ_IN_FULL` runners (pytest, jest, vitest: full ids and pass, fail and skip counts) are ever judged "only old failures" by `judgeSuite` or skip the final check (`provesWholeSuite`), and every other runner's output (go, cargo, node's TAP, mixed) is parsed for display only. A record whose commit changed the test command's settings files since the starting commit (`testSettingsFiles`, kept as `settingsChanged`) is never reused. The sandbox opens the network only to this computer, by the remote address, and closes the daemon's port (`ORCHEZ_PORT` or 4317, plus what each daemon on the same home announced in `ports/<pid>.json`) and its page servers' ports, for connecting and for binding; Orchez's Chrome is driven over `--remote-debugging-pipe` outside Windows, so it has no DevTools port.
- **Acceptance criteria.** The planner writes 3 to 8 checkable criteria for the finished job (`TeamPlan.acceptance`, normalised by `normalizePlan`), stored as `runs.acceptance` with ids `A1`, `A2`…. Every briefing lists them (`acceptanceBriefing` in `protocol.ts`): makers add a test for each one their change makes true, reviews approve only when the ones their task covers are met, and the final check tries every one. Verifying turns report `acceptance` ticks (`parseAcceptance`: a tick counts as met only with evidence), recorded on `turn.end`. `acceptanceOf` in `report.ts` takes the latest tick per criterion; one that is not met, or that no check confirmed, is a note. `coverFinalCheck` skips a final check only when the approving review ticked every criterion met.
- **A second look.** Before a review or check of code in a project, `diffHygiene` (`hygiene.ts`) compares the change with the starting commit: imports it left unused or split (Python's `ast`, with `python3 -I -S`; no project code runs) and files that still have an import line it removed elsewhere, in the same language. Only what the change brought in counts. `secondLookBriefing` puts the findings in the briefing, with what only reading finds: doc sentences the change makes false, other places still on the old pattern, duplicated code. When the run ends, what the final code still has is recorded (`hygiene.checked`) and is a note.
- **Proven tests.** In a pytest project, after a maker's turn is merged, `proveTests` (`proof.ts`) runs the test files the change added or changed on the starting commit in a throwaway worktree, in Orchez's suite sandbox (event `tests.proof`), with `--continue-on-collection-errors`; when they pass there with the project's own Python, it tries them again with the oldest Python Orchez prepared, since a change for old versions only shows there. Collection errors alone prove nothing. Its review is told which fail there (they catch what the change fixes) and when all pass there too (they can't tell the change from no change, which is a note if the task ends that way).
- **Notes.** A check's `concerns`, new failures on the final code, a suite nobody ran on the final code, flaky tests, unmet or unconfirmed criteria, the second look's findings and unproven tests are the report's `notes` (`report.ts`); a done run stores how many (`notes`), and more than 0 is "Done, with notes".
- **Toolchains.** Sandboxed agents never get the network. For a Python project whose turns run code in Claude Code's sandbox (checks on, shell access off, a provider with `takesPath`), `Engine.startToolchain` reads `pyproject.toml` (`toolchainSpec`: versions from `requires-python` and classifiers, runtime and test dependencies, the checkers its config names) while the planner works, and `provisionToolchain` (`toolchains.ts`) builds them with uv, outside the sandbox, before any turn that runs code (`toolchainPending` makes such a turn wait, at most `TOOLCHAIN_WAIT_MS`). That is the only download, and it is limited to CPython (`uv python install`) and wheels (`--only-binary :all:`, so no package's build code runs). Everything lives in a shared cache (`toolchainCacheDir`, locked per environment by `lockDir` with the holder's pid, reused across runs); pytest and the checkers are capped at the versions in the person's own venv, the project's or the one on PATH (`installedVersions`, `pathVenv`), and each turn gets it in `allowRead` and `denyWrite`, launchers `python3.X` and the checkers first on `PATH`, and `toolchainRules` in its system prompt. The checkers are installed for the oldest version. Event `toolchain.ready`; what couldn't be prepared is in its `notes`, shown on the Result screen but not an amber note. Unconfined turns (`allowShell`) get none of it, since they could change a cache other runs trust. `ORCHEZ_TOOLCHAINS=off` turns it off; it is off on Windows.

`abilities.ts` tells the planner and each turn what the team can and can't do, so nobody plans a check that can't happen. The "Open the page" button uses `startSiteServer` in `site.ts` (`POST /api/runs/:id/site`).

## Git and safety

`Workspace` in `packages/core/src/git.ts` does all git work. `integrate` merges an agent branch with `--no-ff`. On a conflict it aborts the merge and leaves `main` untouched; `applyOutcome` sends the task back as `changes`, and on the next turn `syncFromMain` merges `main` into the agent's worktree, conflict markers and all, for the agent to resolve. A branch whose files still contain conflict markers is not merged at all, and each refusal counts as a fix round, so after `maxFixCycles` the task is `blocked`. `integrate` also refuses to merge while `main/` has the user's unsaved edits: the work waits on the agent's branch, the task goes back to `todo` (or `changes`) and the run pauses. When git itself can't run (no Command Line Tools, Xcode licence not accepted), `explainGitFailure` turns the error into what to do, and `checkGit` lets `orchez serve` warn at startup.

Paths that come from a model are treated as hostile. `safe-path.ts` refuses `.git` in any spelling, absolute paths, `..` and symlinks, and one bad path means nothing in the batch is written.

Several processes can share `state.db` (a daemon and a CLI run, for example). A run is driven by whoever holds its lease: the run's owner and heartbeat in the store, with the staleness rules in `lease.ts`. Git work goes through a `FileLock` (also in `lease.ts`) on the run's folder. When the daemon starts, and every 10 seconds after that, `Engine.recover` picks up running runs whose owner went away.

## Providers

A provider gets a system prompt and a user prompt and returns the reply text (`providers/types.ts`). There are two kinds:

- `agentic`: an installed coding CLI that edits files in the worktree with its own tools: `claude-cli.ts`, `codex-cli.ts`, `agy-cli.ts`. The engine only reads their final report. Claude Code stays alive while commands it started in the background still run, even after it has answered; once it has given a result with a report, `ClaudeCliProvider` waits `lingerMs` (5 s) for another turn and then ends it, stopping its whole process group and the processes that left it (`runProcess`'s `end` signal). A turn that runs out of time after an answer keeps the answer.
- `chat`: text in, text out: the API-key providers in `providers/api/` (Anthropic, OpenAI, Gemini, OpenRouter, Nebius and any OpenAI-compatible server), Ollama in `http.ts`, and the offline `mock.ts`. The engine writes the files they return.

`defaultRegistry` in `providers/index.ts` is the list the app offers. Shared plumbing for the API-key providers, including retries and key redaction, is in `providers/api/common.ts`. `preferredProvider` in `choose.ts` picks the first-run default in the app and the CLI: a ready, real provider, never the demo.

## Live updates

`Store.addEvent` writes an event and tells in-process subscribers. The daemon's `GET /api/runs/:id/events` streams them as SSE, reading with `eventsAfter`, so events written by another process still arrive. The web app follows that stream with `followEvents` in `apps/web/src/api.ts`. `describeEvent` in `packages/core/src/describe.ts` turns events into the one-line sentences you see both in the web activity feed (`ActivityFeed.tsx`) and in the terminal (`apps/cli/src/live.ts`).

## Where to start

- **A new provider:** copy the closest file in `packages/core/src/providers/`, add it to `defaultRegistry` (or to `apiKeyProviders` in `providers/api/index.ts`), and add tests next to `packages/core/test/providers.test.ts`, `api-providers.test.ts` or `cli-adapters.test.ts`. Recorded replies go in `packages/core/test/fixtures/`.
- **Existing projects and hand-back:** `project.ts`; tests in `project.test.ts` (refusals, clones, branch names, environments) and `existing-project.test.ts` (a whole run with a fake agentic provider).
- **Scheduling or board rules:** `scheduler.ts` and `applyOutcome` in `turn.ts`; tests in `failures.test.ts`, `engine.test.ts`, `review-rules.test.ts` and `questions.test.ts`.
- **Team size and turn budgets:** `planner.ts` and `estimate.ts`; tests in `planner.test.ts` and `sizing.test.ts`.
- **Checks:** `render.ts`, `site.ts`, `sandbox.ts` and `checkClaim`; tests in `render.test.ts` and `verify.test.ts`. `sandbox-real.test.ts` uses a real Claude Code sandbox and only runs with `ORCHEZ_REAL_CLAUDE=1`.
- **What agents are told:** `protocol.ts` (briefing and report format) and `prompt.ts` (job cards); tests in `protocol.test.ts` and `prompt.test.ts`.
- **Git behaviour and model paths:** `git.ts` and `safe-path.ts`, with `git.test.ts`, `conflicts.test.ts`, `git-setup.test.ts` and `paths.test.ts`.
- **Leases, crashes and recovery:** `lease.ts` and `Engine.recover` in `engine.ts`; tests in `packages/core/test/lease.test.ts` and `apps/daemon/test/crash.test.ts`.
- **An API route:** `apps/daemon/src/server.ts`, tests in `apps/daemon/test/api.test.ts`.
- **A CLI command:** add it to `COMMANDS` in `apps/cli/src/commands.ts` and handle it in `dispatch` in `apps/cli/src/main.ts`. Output style is in `docs/CLI-STYLE.md`.
- **A screen in the web app:** `apps/web/src/`, starting from `App.tsx`. Shared pieces (icons, menus, modals) are in `ui.tsx`, keyboard commands and the ⌘K palette in `commands.tsx` and `CommandPalette.tsx`, colours and type in `styles/tokens.css`. UI tests are in `apps/web/test/ui.test.ts`.
- **The npm package:** `packages/orchez/build.mjs`; `smoke.mjs` there starts the built bundle and finishes a demo run. CI runs both.
