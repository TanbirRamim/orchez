# Known issues

These are known problems that are not fixed yet. Everything here has been looked at, and none of it loses work or breaks safety. If one of them affects you, please open an issue.

## App

- **Phones are cramped.** On narrow windows the sidebar folds into a menu, but at phone width (about 390 px) the board and the activity feed are still hard to use. Use a laptop or desktop window for now.
- **The Team header names the run's provider, not each agent's.** If you switch every agent to another provider, the header still says "Working with" the one the run started with, and the agent cards don't show their own provider yet. Each agent does use the provider you picked for it.
- **A run whose planning failed has an empty Team tab.** The run header shows the reason and a Plan again button, but the Team tab itself has no sentence. Plan again can't switch to another AI.
- **The agent drawer has no focus trap.** Focus moves into the drawer when it opens and Escape closes it, but Tab can still move to the page behind it.

## Checks and plans

- **Checks try a page with a small set of steps only.** A review or check can click, type, press keys, wait for something, expect text or a state, and open another page of the result. There is no dragging, hovering or file upload, and the steps never run script in the page. A check can still run the page's logic with Node in its sandbox.
- **Agents can't use the internet.** Research and travel jobs rely on what the model already knows. Planners and agents are told so, and plans ask them to say when a fact or price may be out of date.
- **On Linux, checks need `bubblewrap` and `socat`** for Claude Code's sandbox. Without them, checks can't run code; they still get Orchez's look at a web page, and the finish says what was only read.

## Existing projects

- **Untracked files and submodules aren't copied.** The team starts from your last commit. Orchez warns before the run when either applies.
- **Linked dependencies are read-only.** A project's `node_modules` or venv is linked into each agent's folder so tests run, but agents can't write into it. Tools that write caches there, an editable install (`pip install -e`, which points at your checkout, not the team's copy) and workspace links (pnpm, npm or yarn), which lead to your checkout rather than the team's copy, don't work in the sandbox. Without the sandbox (`--no-verify`, `--allow-shell`, providers other than Claude Code) nothing is linked at all. Rust, Go and anything else that fetches packages or needs caches in your home folder won't build there either.
- **Huge repositories are refused.** Over 100,000 files is too many; a big one gets a warning, and the planner sees only the top of its file tree. A repository so big that git's file list passes 32 MB fails with git's own error instead of that message.
- **Git LFS isn't supported.** A project with `filter=lfs` in a `.gitattributes` is refused: the team would only see LFS pointers, and a change to one would go back as a plain file.
- **Links out of the project don't come back.** If the team makes a symbolic link that is absolute or leads outside the project, the hand-back is refused and the work stays in the run's folder.
- **Only inside your home folder by default.** Set `ORCHEZ_PROJECT_ROOTS` to allow other places.
- **Prepared toolchains are Python only.** Orchez prepares Python versions and checkers for a project with a `pyproject.toml` (not `setup.py` or `requirements.txt` alone), when uv is installed. A dependency without a wheel for a version leaves that version with the project's dependencies missing (the Result screen says so). Node versions, Rust and Go toolchains aren't prepared.
- **The second look and the test proof are narrow.** The unused-import check reads Python only; the "still on the old pattern" check looks for import lines the change removed. New tests are tried on the starting code only for pytest. Stale docs are left to the reviewers' reading.
- **The starting commit's tests run only on macOS.** Orchez runs them in a Seatbelt sandbox of its own; on Linux and Windows there is none yet, so the finish says the old failures aren't known. Reviews still reuse a maker's clean run there.
- **A page server opened while a test run is going doesn't get closed to it.** The sandbox's closed ports are fixed when the run starts, so an "open the page" server started later is reachable from that run's tests (read-only, the run's own result files) until it ends. Chrome has no such port: Orchez drives it over a pipe. On Windows, where Orchez has no test sandbox, Chrome still uses a DevTools port.
- **Only pytest, jest and vitest get the full benefit.** go prints no pass count, and node's TAP and cargo name a failing test without its folder or test target, so with those runners a review is told the run passed but never that failures are "only old ones", and the final check always runs.
- **Old failures keep the final check, and a runner that stops at the first failure can hide new ones from a review.** Orchez spots pytest `-x`, jest's and vitest's bail, cargo's and pnpm's stop and a failing make recipe, and then compares nothing test by test; others (`npm test --workspaces`) aren't spotted, so the review is told to run the tests its change touches.
- **The test sandbox closes outgoing connections, not everything on this computer.** Tests can still reach other services listening on this computer (a local proxy, Ollama, Docker's API), and a server a test starts can most likely accept connections from your network while it runs: Seatbelt counts this computer's network address as "localhost" and has no way to name 127.0.0.1 alone. Orchez's own ports are closed both ways.
- **Reusing a test run needs Claude Code.** Only its turns report each command and its output, so only there can a maker's run of the suite be recorded and reused. It also has to be exactly the project's test command: a run of a few tests, or one piped through `tail`, doesn't count.
- **A clone per run.** Each run clones the repository into its own folder. Git shares the objects through hard links where it can, but the checked-out files take their own disk space.

## Team and job cards

- **Renames don't update other cards.** If you rename an agent, its own card and its teammates' cards still use the old name in their text until you edit them. Editing an agent's "In one sentence" summary doesn't change the `description` in `.team/<agent>.md`.

## Providers

- **Codex sees at most about 100,000 characters of files with shell access off.** Codex (experimental) can only open files through its shell, so with shell access off Orchez puts the files' text in its briefing. In a project bigger than that, or with a file over 40 KB, the rest is listed by name only and the agent can't read it. Use `--allow-shell` for big projects, or split the work. In real runs the shell switch held: no commands ran with it off.
- **No dollar cap for API keys.** The API-key providers (experimental) report token counts, and the run's cost is shown, but a run can't be capped in money yet. The turn budget (24 by default) is the only limit on what a run spends.
- **Cost is what the provider reports.** With Claude Code or Codex on a subscription it's the API-equivalent price, not what you pay. Providers that report no cost add nothing, so the total can be low.
- **Planner calls are not tracked as processes.** Agent turns record their process so that a restarted daemon can stop any that are still running. The single planning call doesn't do this yet. If the daemon is killed while planning with Claude Code, Codex or Antigravity, that one CLI process finishes on its own and its answer is discarded. The run says planning was interrupted and can be planned again.

## The result folder

- **The preview's path check and the read are not one step for parent folders.** The preview refuses links and paths outside the result, and it opens the file itself without following a link. A folder above it that is swapped for a link at that exact moment could still redirect the read. Only something already able to write into `main/` could do that.

- **"Open the page" keeps serving until you delete the run or stop Orchez.** Each run you open gets its own small read-only server on 127.0.0.1. They are closed when the run is deleted or the daemon stops, not when you close the tab.

- **Changes you make in `main/` pause the run.** `main/` is where the team merges its work. If you edit a file the team has merged there, or add a file the team is about to write, the run pauses and asks you to commit or undo the change. Your files are never overwritten. A separate integration checkout, so that `main/` is only ever a copy for you, is planned.

## Windows

- **Not tried on a real Windows machine yet.** The core handles Windows (npm `.cmd` shims run as node + script without a shell, `taskkill /T` for process trees, no CRLF conversion in run repositories, device names refused as file names) and the CI runs the tests on Windows, but no one has done a real run there.
- **Runs stay in `%USERPROFILE%\.orchez`**, not `%LOCALAPPDATA%`: it is the shorter path, and agent worktrees under it can get deep. Long paths are turned on for Orchez's own git commands. Set `ORCHEZ_HOME` to move it.
- **The job card file's 0600 mode means nothing on Windows.** Its folder is in your own `%TEMP%`, which other users can't read.
- **Ctrl-Break in a terminal running `orchez run` isn't handled yet**, so Orchez exits without its usual cleanup; use Ctrl-C. `orchez serve` and the daemon handle both.
- **Ctrl-C in a terminal running `orchez run` also reaches the agent CLIs on Windows.** On macOS and Linux each CLI runs in its own process group, so only Orchez sees it; Windows has no such groups. The turn stops either way, and the run resumes the next time it starts.
- **Stopping a run waits on `taskkill` on Windows.** It runs synchronously, so with many agents the app can stall for a moment while a run stops.
