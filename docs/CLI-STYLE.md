# Orchez CLI style

How `orchez` (and anything `pnpm start` prints) looks and behaves. It follows the conventions of uv, cargo, gh, turbo and Vite, and the guidance in [clig.dev](https://clig.dev), the [GitHub CLI Primer docs](https://github.com/cli/cli/tree/trunk/docs/primer) and the [Heroku CLI style guide](https://devcenter.heroku.com/articles/cli-style-guide). Change this file before you change the CLI's look.

All output helpers live in `apps/cli/src/ui.ts`, and the command table (which drives parsing, help, "did you mean" and completions) lives in `apps/cli/src/commands.ts`. Commands never write escape codes or symbols themselves.

## Commands

- Verbs for actions (`run`, `plan`, `start`, `pause`, `stop`, `delete`, `say`, `edit`) and plural nouns for lists (`runs`, `providers`).
- `<run>` is a run id, any unique prefix of one, or `last`.
- `<agent>` is an agent id or name.
- Every command answers `--help`, and `orchez help <command>` is the same.
- `orchez` with no arguments prints the top-level help, and so does `orchez help`.
- `orchez --version` (or `-V`) prints `orchez <version>` and nothing else.

## Help

```
<one sentence about the tool or command>

Usage: orchez <command> [flags]

<Group heading>:
  <command>   <description: capital first letter, no full stop, ≤ 60 chars>

Flags:
  -x, --long <value>   <description> (default: …)

Examples:
  orchez run "…" --provider claude-cli

Learn more: orchez <command> --help · https://orchez.tanbirramim.com
```

- Commands in help, hints and examples use the name the person typed: `pnpm orchez` in a clone, `npx orchez` under npx, `pnpm dlx orchez` under pnpm dlx, and `orchez` otherwise (a global install), so every line can be copied.

- Commands are grouped by task: **Run a team**, **Watch**, **Steer**, **Set up**.
- Placeholder syntax follows gh: `<value>` must be replaced, `[optional]` may be left out, `{a|b}` is a required choice, and `...` means it can repeat.
- Headings are bold on a terminal. Without colour they are plain text, with no markup.
- Help is wrapped to the terminal width (80 when unknown).

## Colour

Colour adds meaning but never carries it alone: the word ("done", "failed") is always there too.

| Use | Style |
|---|---|
| Error label, failed state | red |
| Warning label, paused/changes state | yellow |
| Success mark, done state | green |
| In-progress state, links, commands to type | cyan |
| Secondary text (ids, times, paths, hints) | dim |
| Headings, names | bold |
| Agent names in the feed | a stable colour per agent from cyan, magenta, blue, green, yellow (turbo-style) |

- Only the 8 basic ANSI colours, no 256-colour or truecolor.
- Red and yellow are only for errors, warnings and states that need you.

Colour is **on** only when the stream it is written to is a TTY. It is **off** when any of these is true:
- `NO_COLOR` is set and not empty;
- `TERM=dumb`;
- `--no-color` is passed.

`FORCE_COLOR=1` (or any non-zero value) turns it on even in a pipe and wins over `NO_COLOR`, as in Node. `FORCE_COLOR=0` turns it off, and `--no-color` beats everything. stdout and stderr are checked separately.

Without colour, commands to type keep their backticks (`` `orchez runs` ``). With colour, the backticks become cyan text.

## Symbols

| Symbol | Meaning | ASCII fallback |
|---|---|---|
| `✓` | done, ready, success | `v` |
| `✗` | failed, missing | `x` |
| `●` | working, active | `*` |
| `○` | not started, not set up | `o` |
| `!` | warning, needs you | `!` |
| `›` | hint, next step | `>` |

- The fallback is used where Unicode is unreliable: Windows consoles outside Windows Terminal or VS Code, and `TERM=linux`.
- No emoji, no ASCII-art banners, no boxes.

## Output streams

- **stdout:** the result of a command, such as tables, JSON, the feed and the final summary.
- **stderr:** errors, warnings, hints, the spinner and the live status line.
- **Piping:** `orchez runs | grep done` and `orchez status last --json | jq` always work.

## TTY vs pipe

| | TTY | Not a TTY (pipe, file, CI) |
|---|---|---|
| Colour | yes (unless disabled) | no (unless FORCE_COLOR) |
| Spinner and status line | yes, on stderr | never |
| List tables (`runs`, `providers`) | dim uppercase header, fitted to the width, relative times | tab-separated, no header, ISO times, never truncated |
| Detail views (`status`, `card`, the feed) | aligned, wrapped to the width | the same text, never wrapped or cut |
| Prompts | allowed | never: commands that would ask fail and name the flag to pass (`-y`) |

## Errors

```
error: No run "r12"
hint: Did you mean r09a0735eb4?
hint: List runs: `orchez runs`
```

- The first line says **what happened**, as a sentence after the `error:` label (no full stop for a single clause; messages from the engine keep theirs).
- Then zero or more `hint:` lines say **how to fix it**, with the exact command to type where there is one.
- Unknown commands, flags, providers, runs and agents get a `Did you mean …?` hint when something is close: an edit distance of 1 for words of up to 3 letters and 2 for longer ones (a swap of two letters counts as one), or a unique prefix. Orchez never runs the guess.
- A flag that belongs to another command says which commands take it.
- Unexpected errors (bugs) print the message plus `hint: this looks like a bug; please report it at https://github.com/TanbirRamim/orchez/issues`. Set `ORCHEZ_DEBUG=1` to see the stack trace.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Success. For `run`/`start`: the run finished with every task done |
| 1 | Failure. The command could not do its job (no such run, nothing to pause), or a run ended failed, stopped or paused by Orchez |
| 2 | Usage error: unknown command or flag, missing or bad argument |
| 130 | Interrupted with Ctrl-C (the run is paused and can be continued) |

## Machine output

- Pipes are covered above: list tables become TSV.

- `--json` on `runs`, `status`, `providers` and `log`. `log --json` writes NDJSON, one event per line, and works with `--follow`.
- JSON is never coloured and goes to stdout. The shape is documented by tests (`apps/cli/test/`): add fields freely, never rename or remove them.

## Quiet and verbose

- `-q, --quiet`: `run` and `start` print only the final summary. Other commands already print only their result.
- `-v, --verbose`: also show minor feed events (tool steps, retries).

## Live view (`run`, `start`, `log --follow`)

```
14:02:07  Builder   ● Working on T1: Build the first version
14:02:31  Builder   ✓ Finished T1
14:02:31  Tester    ● Reviewing T1
⠹ Running · turn 3/24 · 1 of 3 tasks done · 0:42      ← stderr, TTY only, redrawn in place
```

- **Planning:** a spinner while planning (`Planning a team with Claude Code… 12s`). It then leaves one dim line on stderr, `Planned with Claude Code in 14s`, the way uv leaves `Resolved 2 packages in 123ms`.
- **Feed lines** are `HH:MM:SS` (24-hour), then the agent name padded and in the agent's colour, then a symbol for the event's tone (`●` working, `✓` done or approved, `!` changes asked or paused, `✗` problem, `›` your message, `·` other), then the text. Run-level events have an empty name column. On a terminal, long lines wrap under the text column.
- **Status line:** one spinner line, only on a TTY, always the last line, cleared before each feed line and before exit.
- **Final summary block**, labels right-aligned like turbo:

```
✓ Done · Every task on the board is done.

   Tasks  3 of 3 done
   Turns  9 of 24
    Time  1m 12s
    Cost  $0.12 (API-equivalent)          only when the provider reports it
  Result  ~/.orchez/runs/r09a0735eb4/main

› Open the result folder: open ~/.orchez/runs/r09a0735eb4/main
```

  A run that didn't finish shows `! Paused`, `! Stopped` or `✗ Failed` with the reason, then the next step (`› Continue: orchez start <id>`). Cost is shown only when the provider reports it. For subscription CLIs it is labelled as the API-equivalent, because the person's plan covers it.

  A finished run where no check ran the work or opened the page is `! Done, not tested` in yellow, never a green `✓ Done`. The stored `tested` flag decides, as in the app, so a run finished before 0.2 (no flag) stays `✓ Done`. Under the block, up to three short sections, each only when it has something:

```
Checked
  ✓ T2  Write the tests · ran it, by Reviewer: Ran `node test.js`, 18 passed.
Not run or opened
  ○ T3  Write the README · read only, by Reviewer: Read it against the job.
The team asks you
  ! Reviewer: Please try it on your phone.
```

  A downgraded claim shows why in brackets instead of the agent's own words (`· read only, by Reviewer (it said it ran the work, but it ran no command on this turn)`). The next step for a result with a web page is `› Open the page: orchez open <id>`; otherwise it is the result folder.

## Ctrl-C

- During `run`/`start`, the first Ctrl-C prints `Pausing after the current step. Press Ctrl-C again to stop now.` right away and pauses. The second stops. Either way the exit code is 130.
- `serve` and `open` are servers: Ctrl-C is how they stop, so they exit with 0.
- Everywhere else, Ctrl-C exits immediately with 130.

## Prompts

- Only when stdin is a TTY. The default answer is in capitals (`[Y/n]`).
- Every prompt has a flag: `-y, --yes`.
- Shell access needs the word `yes` typed, or `--allow-shell -y`.

## `pnpm start` / `orchez serve`

```
> orchez-workspace@0.1.1 start /path/to/orchez      ← pnpm's own echo; it can't be turned off
> orchez serve

  Orchez 0.1.1

  Local      http://localhost:4317
  Runs       ~/.orchez
  Providers  ✓ claude-cli, codex-cli · 8 more can be set up: pnpm orchez providers

  Press Ctrl-C to stop.
```

- The web app is rebuilt only when one of its files (or the core code it imports) is newer than the build. A spinner shows while it builds, and the block then says `web app built in 1s`.
- No Vite build log, unless the build fails: then its output and an `error:` follow.
- The demo provider (no AI) is left out of the providers line, because it is always there.
- `pnpm orchez …` runs the CLI's bin directly (the CLI is a root devDependency), so pnpm echoes nothing and `ELIFECYCLE` never appears.
- Warnings, such as shell access being allowed or runs being resumed, go below the block as `!` lines.
- On Ctrl-C it prints one line (`Stopping… running teams resume next time.`) and exits with 0.

## `orchez open <run>`

```
Serving ~/.orchez/runs/r313fffa084/main (read-only)
  http://127.0.0.1:62910/index.html
Opened it in your browser. Press Ctrl-C to stop.
```

- The address is on stdout, so `orchez open last | head -2` gives it to a script; the browser line goes to stderr. `ORCHEZ_NO_BROWSER=1` serves without opening a browser.
- Like `serve`, it is a server: Ctrl-C (or SIGTERM) stops it with exit code 0, not 130.
- A run without a web page is an error with the result folder as the hint.

## Width

- Use `process.stdout.columns`, or 80 when unknown.
- Only TTY output is truncated (with `…`), and only the flexible column (titles).

## Completions

`orchez completion {bash|zsh|fish}` prints a script for the user's shell config. It completes commands and flags, and for `--provider`, the provider ids. The scripts are generated from the command table, so a new command or flag is completed without extra work.

## Tests

`apps/cli/test/output.test.ts` pins this file down with snapshots in `apps/cli/test/snapshots/`: help pages, every error, the JSON shapes, pipe output, colour rules, ASCII symbols and completions. After an intended change, run `UPDATE_SNAPSHOTS=1 pnpm --filter @orchez/cli test` and review the snapshot diff like code.
