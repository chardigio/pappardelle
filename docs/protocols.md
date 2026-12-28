# Program Status and Program Resume

## Program status

The ticket rail reads [OSC 7501 Program Status Protocol](https://www.superlogical.com/rex/docs/build/program-status) reports (revision 0.4) from programs running in the center pane.

| Agent       | Status source through tmux                                       |
| ----------- | ---------------------------------------------------------------- |
| Codex       | Native reports, no opt-in                                        |
| OpenCode    | Native reports, no opt-in                                        |
| Pi          | Native reports with `PI_PROGRAM_STATUS=1`                        |
| agy         | Native reports with `AGY_CLI_OSC7501=on`                         |
| Claude Code | Existing status hooks; native reports require a capability reply |

| Status                                                   | Indicator                                    |
| -------------------------------------------------------- | -------------------------------------------- |
| Working                                                  | Orange animation                             |
| Idle, or done and already looked at                      | Green dot                                    |
| Finished a turn you haven't looked at (unread)           | Blue dot                                     |
| Blocked on a question                                    | Blue question mark and attention highlight   |
| Blocked on permission, authentication, or another reason | Red exclamation mark and attention highlight |
| Error                                                    | Red cross                                    |
| Unknown                                                  | Dim question mark                            |

Child records contribute to the workspace indicator. Priority is blocked, error, working, done, then idle; ties prefer the root record, then the latest update. Messages, titles, and progress are saved in snapshots. Workspace auto-removal follows the issue tracker's completion state.

Claude hooks supply fallback status until the pane emits its first valid native report. A capability query alone does not change the source. After native reporting starts, OSC remains authoritative, including after a clear or terminal reset. Matching Claude hook details can supply the working tool or compaction indicator.

Native working and blocked records have no timeout. Returning from the agent command to the login shell emits OSC 133 A and removes active records; done and error survive. An agent started again from that shell emits no mark when it ends: its monitor sees the shell back in front on the terminal instead, within about a quarter of a second. In a shell without job control (`set +m`) such an agent still reads as running after it ends. Monitoring stays pinned to the agent pane across window selection and splits. Replacing its process creates a new generation. Monitors remain alive when the TUI closes; closing a workspace revokes its snapshots and leases through both the TUI and CLI. Hook fallback retains its ten-minute timeout for active work.

A read-only `pipe-pane` monitor parses status without wrapping the agent and sends each snapshot to the [status daemon](../pappardelle-config.md#status-daemon). Agent sessions set Pi and agy's reporting overrides so they report through tmux without capability negotiation. The monitor never injects replies or keyboard input. Existing unrelated pane pipes are left with their owner, with hooks providing fallback. Existing sessions gain a monitor when the TUI opens. See [installed-agent results and QA evidence](../integration-tests/STE-37-verification.md) and [local protocol verification](../integration-tests/README.md#program-status).

### Reporting to the terminal

The TUI reports status back to the terminal it runs in, with the same protocol, so a terminal that supports it ([Rex](https://www.superlogical.com/rex/docs/build/program-status), for one) can show a tab as working or blocked while you are elsewhere. Each space with a known status gets a child record titled with its issue. Its `id` is its place in the rail and its key, such as `01.STA-12`, because the terminal lists child records by id. By default only the main space, where the sous-chef runs, reports blocked, error and done; every other space reports working or idle with its real state in the message, so a terminal that rings for those states rings for the coordinator and not for every agent working in parallel. [`status_notifications`](../pappardelle-config.md#status-notifications) reports every space's real state, or nothing, instead. Under the default the root record is the sous-chef's own; otherwise it carries the most urgent space (blocked, error, working, done, then idle; ties go to the higher row in the rail) with `app=pappardelle`, which the children inherit. Terminals that don't know the protocol ignore it. Standalone `idow` windows report nothing.

A space is unread when its agent finishes a turn (working to idle, or a native `done`) while you aren't looking at it: the agent viewer shows another space, or the terminal doesn't have focus. The rail draws it with a blue dot and the terminal gets `done`; once you look at it, or it starts working again, it goes back to green and `idle`. Unread lives in the TUI process, so a restart starts every space as read.

Reports reach the terminal through tmux's passthrough. The TUI sets `allow-passthrough all` on its own rail pane, which keeps reports flowing while another window of its session or a zoomed pane hides the rail, and unsets it when it closes in your own session. A client that attaches, or switches back to the TUI's session, gets every record again; otherwise nothing is reported twice, since a terminal announces every report it gets. Quitting clears the TUI's records; a TUI that crashed leaves its records until the next one starts and clears them.

## Program resume

Under the tmux backend, Pappardelle implements the [OSC 7577 Program Resume Protocol](https://www.superlogical.com/rex/docs/build/program-resume) (revision 0.5) in both directions. Under `backend: rex`, Rex is the terminal: see [Under Rex](#under-rex).

As the terminal of a space's agent pane, its companion main pane and every companion split, it gives each pane's first process a fresh `OSC7577_TOKEN` and keeps what the program in the pane reports. When the pane is made again after the tmux server dies, a reboot or `pappardelle restart --hard`, the pane runs the reported command instead of what it runs by default:

| Pane                                | Runs when there is no record, or the record's program can't start |
| ----------------------------------- | ----------------------------------------------------------------- |
| Agent                               | The profile's resume-or-fresh launch                              |
| Companion main                      | The companion command                                             |
| A configured split                  | Its configured command                                            |
| A split opened with `companion run` | The command it was opened with, in its direction and size         |

- A record is used once: the pane that restores it starts without it until its program reports again
- Closing a space, closing a split, replacing a pane's program with `companion run` and exiting a pane's shell discard that pane's records. A split that is closed, whose shell exits or whose session is killed while tmux runs stays closed after a restart. A program that exits on its own loses its record within a few seconds: two after the pane next checks, which it does at its next prompt or at most five seconds later
- Each argument of a record reaches the program as one argument, never as shell source, after the user's shell has run its startup files. A record whose reported directory is gone is not restored
- Records are rows in the [state database](../pappardelle-config.md#state-database), which only the user can read. Running as root, Pappardelle gives no token and restores nothing

### Under Rex

Rex gives each block's program its token and keeps what it reports. While a rail runs, Pappardelle keeps a copy of the record Rex would resume for each pane, since Rex drops a block's records once it has restored the block. After the Rex server restarts, it brings every block back running your shell, and Pappardelle starts each pane again, restoring its copy as above. Running `pappardelle` again closes the shell Rex restored in the old rail's block before it opens a new rail, and starts every space whose blocks it closed, not only the one it shows. The table and the rules above hold, with three differences:

- Pappardelle copies the records when a rail opens and while it runs: a record reported while no Pappardelle TUI runs for the repo is lost if the Rex server restarts before one opens
- Every Rex agent pane runs its agent on a terminal of Pappardelle's status filter, and Rex takes no report from a program on another terminal. The filter gives the agent a token of its own and reports the record it would resume to Rex as its own. Rex sees the filter, not the agent, so no `resume.trust` rule matches an agent pane, and it always comes back from Pappardelle's copy
- A block Rex restored with its program running, because a `resume.trust` rule in its config matched, is kept as it is, and Pappardelle's copy of what that block reported before the restart is dropped

As a program, Pappardelle started outside tmux in a terminal that gives it a token, such as Rex, reports itself, so that terminal reopens it in the same directory after it restarts. It reports no arguments: they may describe a new space. It strips an inherited token from everything it starts. Rex resumes only commands its config trusts, so under `backend: rex` Pappardelle adds a `resume.trust.pappardelle` rule for the command it reports (`~/.local/bin/pappardelle` for an installed one) to the Lua file it keeps loaded from Rex's `init.lua`, beside its key bindings. The loader stays in `init.lua` after Pappardelle quits, so the rule outlives a TUI that quits as the machine shuts down. After the Rex server restarts, it brings the rail back running Pappardelle, which then starts every space again.
