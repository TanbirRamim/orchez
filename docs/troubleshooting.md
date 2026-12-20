# Troubleshooting

Common setup problems, what they mean, and what to try. If you are stuck,
run `orchez doctor` first — it checks Node, agents on PATH, and the store,
and its output is the most useful thing to include in a bug report.

## `Port is busy, trying ...`

Another process is already using the board's port. orchez does not fail:
it retries on the next port and prints the address it actually bound, for
example `Orchez board: http://localhost:4318/`. Open the printed URL, not
the one you expected. To free the original port instead, stop the other
process (often an earlier orchez board that is still running) and start
again.

## No agent detected / `No agent`

orchez drives the AI tools you already have; it does not bundle one. If
setup or `orchez doctor` reports no agent, none of Muse, Codex,
Gemini CLI, or opencode was found on your PATH. Install at least one,
open a new terminal so PATH updates apply, and run `orchez doctor` again
to confirm it is detected before running `orchez init`.

## `The plan has no agents`

The suggested team came back empty, so there is nothing to approve. This
usually means the agent that would draft the team is not available (see
above) or the job description was too vague to staff. Check
`orchez doctor`, then describe the job in a sentence or two — what you
want built and any constraints — and run `orchez init` again. You can
also skip the suggestion and add agents yourself on the board.

## Board does not update / stale run

The board is a live view of the run store. If cards stop moving:

1. Confirm the daemon is still running — the terminal that started the
   board should still be attached; a closed terminal stops it.
2. Reload the board page; it reconnects to the same run.
3. Run `orchez status` in the project folder to see the run's state from
   the CLI. If the CLI and board disagree, restart the board with
   `orchez board` and reload.

Work already produced is kept in `.orchez/` in your project, so
restarting the board does not lose it.

## Daemon will not start

- **Node too old:** orchez needs Node 20 or newer. `orchez doctor`
  reports the version it found; upgrade Node and retry.
- **Port busy:** see above — use the printed URL.
- **Store errors:** if `.orchez/` was moved or partially deleted, run
  `orchez doctor` in the project folder and include its output in a bug
  report instead of deleting the folder, so finished work is not lost.

## Still stuck?

Open an issue with your OS, Node version, the exact command you ran, the
full error message, and the output of `orchez doctor`.
