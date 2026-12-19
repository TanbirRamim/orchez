# Known issues

These are known problems that are not fixed yet. Everything here has been looked at, and none of it loses work or breaks safety. If one of them affects you, please open an issue.

## App

- **No layout for phones or narrow windows.** The app is built for a laptop or desktop window. Below about 900 px the sidebar stays open, the board scrolls sideways and the New job page gets cramped. At about 640 px (a 13" laptop at 125 % zoom) the composer's selects are cut off.
- **The Team header names the run's provider, not each agent's.** If you switch every agent to another provider, the header still says "Working with" the one the run started with, and the agent cards don't show their own provider yet. Each agent does use the provider you picked for it.
- **A run whose planning failed has an empty Team tab.** The run header shows the reason and a Plan again button, but the Team tab itself has no sentence, and the turn counter still shows "0/24 turns".
- **The agent drawer has no focus trap.** Focus moves into the drawer when it opens and Escape closes it, but Tab can still move to the page behind it.
- **Usage and cost are not shown.** Each turn records its token usage and the cost the CLI reports, but the app doesn't add them up or show them yet. With Claude Code on a subscription the cost figure is the API-equivalent price, not what you pay.

## Team and job cards

- **Renames don't update other cards.** If you rename an agent, its own card and its teammates' cards still use the old name in their text until you edit them. Editing an agent's "In one sentence" summary doesn't change the `description` in `.team/<agent>.md`.

## Providers

- **Codex sees at most about 100,000 characters of files with shell access off.** Codex (experimental) can only open files through its shell, so with shell access off Orchez puts the files' text in its briefing. In a project bigger than that, or with a file over 40 KB, the rest is listed by name only and the agent can't read it. Use `--allow-shell` for big projects, or split the work. In real runs the shell switch held: no commands ran with it off.
- **No dollar cap for API keys.** The API-key providers (experimental) report token counts, but a run can't be capped in money yet. The turn budget (24 by default) is the only limit on what a run spends.
- **Planner calls are not tracked as processes.** Agent turns record their process so that a restarted daemon can stop any that are still running. The single planning call doesn't do this yet. If the daemon is killed while planning with Claude Code, Codex or Antigravity, that one CLI process finishes on its own and its answer is discarded. The run says planning was interrupted and can be planned again.

## The result folder

- **The preview's path check and the read are not one step for parent folders.** The preview refuses links and paths outside the result, and it opens the file itself without following a link. A folder above it that is swapped for a link at that exact moment could still redirect the read. Only something already able to write into `main/` could do that.

- **Changes you make in `main/` pause the run.** `main/` is where the team merges its work. If you edit a file the team has merged there, or add a file the team is about to write, the run pauses and asks you to commit or undo the change. Your files are never overwritten. A separate integration checkout, so that `main/` is only ever a copy for you, is planned.
