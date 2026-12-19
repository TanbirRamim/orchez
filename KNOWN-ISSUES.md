# Known issues

These are known problems that are not fixed yet. Everything here has been looked at, and none of it loses work or breaks safety. If one of them affects you, please open an issue.

## App

- **No layout for phones or narrow windows.** The app is built for a laptop or desktop window. Below about 900 px the sidebar stays open, the board scrolls sideways and the New job page gets cramped.
- **The agent drawer has no focus trap.** Focus moves into the drawer when it opens and Escape closes it, but Tab can still move to the page behind it.
- **Usage and cost are not shown.** Each turn records its token usage and the cost the CLI reports, but the app doesn't add them up or show them yet. With Claude Code on a subscription the cost figure is the API-equivalent price, not what you pay.

## Team and job cards

- **Renames don't update other cards.** If you rename an agent, its own card and its teammates' cards still use the old name in their text until you edit them. Editing an agent's "In one sentence" summary doesn't change the `description` in `.team/<agent>.md`.

## Providers

- **Codex's shell switch is not confirmed yet.** With shell access off, Orchez passes `-c features.shell_tool=false` to Codex (experimental). Until a real run shows Codex honours it, assume Codex may still run commands. They would run inside Codex's `workspace-write` sandbox, which keeps writes in the agent's folder and has no network.
- **No dollar cap for API keys.** The API-key providers (experimental) report token counts, but a run can't be capped in money yet. The turn budget (24 by default) is the only limit on what a run spends.
- **Planner calls are not tracked as processes.** Agent turns record their process so that a restarted daemon can stop any that are still running. The single planning call doesn't do this yet. If the daemon is killed while planning with Claude Code, Codex or Antigravity, that one CLI process finishes on its own and its answer is discarded. The run says planning was interrupted and can be planned again.

## The result folder

- **Changes you make in `main/` pause the run.** `main/` is where the team merges its work. If you edit a file the team has merged there, or add a file the team is about to write, the run pauses and asks you to commit or undo the change. Your files are never overwritten. A separate integration checkout, so that `main/` is only ever a copy for you, is planned.
