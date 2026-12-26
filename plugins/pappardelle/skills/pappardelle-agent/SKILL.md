---
name: pappardelle-agent
description: >-
  What the Pappardelle MCP tools don't cover: how a workspace is laid out, the CLI behind the tools
  for agents without them, and updating or restarting Pappardelle. Load it when the user asks to
  update or restart Pappardelle, or when you need to work with Pappardelle and have no
  `companion_run` or `spaces_list` tool.
---

# Pappardelle agent

Pappardelle gives each issue a git worktree, an agent session (Claude, or the agent the space's profile runs), and a companion pane next to it. The user watches both. The pappardelle MCP server has tools for all of this, and says how to keep the companion showing your work.

## Where you are

- `PAPPARDELLE_SPACE` is the key of your space, such as `STA-696` or `pappardelle-dq9`. The main checkout's session has no `PAPPARDELLE_SPACE`; its key is `main`
- `PAPPARDELLE_MAIN_REPO_ROOT` is the main checkout
- `PAPPARDELLE_BACKEND` names the terminal backend: `tmux` (the default and supported one), or the experimental `herdr` or `herdr-app`
- Each space has a worktree, an agent and a companion. Each companion split runs on its own, and the TUI shows it in a pane beside the companion. Splits show only in the TUI, not in the terminal launchers
- A space opened under a parent space is its child space: its branch starts from the parent's, and the parent supervises it. `space_get` and `spaces_list` give its `parent`
- Under `tmux`, the agent, companion and each split are tmux sessions on Pappardelle's inner socket, and the TUI runs in the session `pappardelle-{repo}` on the default tmux server
- Under `herdr` and `herdr-app`, they are herdr-core (`hc`) terminals, shown in a herdr workspace or the Herdr window. The `tmux` and `panes` fields of `space_get` are null
- A partner agent (`agents:` in the config) is a permanent agent beside the main checkout's, with no issue or worktree. `PAPPARDELLE_SPACE` is its name, which is also its key for every space tool. A launched partner runs in the main checkout like a space's agent. An attached one, such as a chat bot, runs on its own tmux server, and the space tools reach it there under every backend. `spaces_list` lists them under `partners`

Get a space's worktree path, branch, profile, tmux socket, session names and targets, pane ids, PR, pipeline and status from the `space_get` tool. Never build them from the key. `space` picks the space and defaults to yours, `field` returns one value such as `worktreePath` or `tmux.agentTarget`, and `all` lists the main space and every open space.

Never drive tmux, `hc` or Herdr directly. The sessions are on another socket or core, and Pappardelle handles naming, exact-match targets, and quoting.

A space is named `@KEY` (`@STA-696`, `@main`, or `@sous-chef` for main), and every tool and command that takes a space key takes that form too. Message another space's agent with `space_message`: it arrives as `[from @<your space>] <text>` with a hint to reply the same way, through the receiving agent's own channel where it has one (`codex queue`, OpenCode's API, agy's inbox) and typed into its input box otherwise. Answer a `[from @<key>]` message with `space_message` to that key, only when there is something to say. In Claude Code, talk to another Claude space with `SendMessage` and `ListAgents` instead: sessions are named by space key (`SendMessage({to: "STA-696", message: "..."})`, and main's session by repo: `<repo>-sous-chef` when `sous_chef.enabled` is true, `<repo>-main` otherwise, such as `pappardelle-sous-chef`; a partner agent is its name). `space_send` types into an agent's TUI as the user would, for slash commands and the user's own words.

## Without the MCP tools

If you don't have the tools, either the repo's config doesn't set `workspace_aware_agents: true`, or your agent doesn't have the server: `pappardelle mcp install` adds it to Codex, OpenCode, Antigravity and Pi. Every tool is also a `pappardelle` command. Run them from the repo or any of its worktrees. `pappardelle --help` and `pappardelle companion --help` have the details.

| Tools                        | Command                                                                                                                                            |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `companion_*`                | `pappardelle companion run\|keys\|read\|resize\|close\|list\|width`                                                                                |
| `spaces_list`                | `pappardelle spaces [--json]`                                                                                                                      |
| `space_get`                  | `pappardelle space get [KEY] [--json] [--field NAME] [--agent-profile NAME]`, `space list` for `all`                                               |
| `space_read`                 | `pappardelle read KEY [--turns N] [--json]`                                                                                                        |
| `space_highlight`            | `pappardelle highlight KEY [--focus]`                                                                                                              |
| `space_message`              | `pappardelle message KEY --from SENDER`, with the text on stdin                                                                                    |
| `space_send`                 | `pappardelle send KEY`, with the text on stdin                                                                                                     |
| `space_press_keys`           | `pappardelle send KEY --keys Escape`                                                                                                               |
| `space_open`                 | `pappardelle [--resume\|--no-resume] [--wait] [--select] [--profile NAME] [--agent-profile NAME] [--parent KEY] [--station-chef] [--yes] -- INPUT` |
| `space_station_chef`         | `pappardelle station-chef [KEY]`                                                                                                                   |
| `space_reparent`             | `pappardelle reparent KEY... (--parent KEY \| --detach)`                                                                                           |
| `space_promote`              | `pappardelle promote [KEY]`                                                                                                                        |
| `agent_profiles_list`        | `pappardelle agent-profile list [--json]`                                                                                                          |
| `config_check`               | `pappardelle config check [--json]`                                                                                                                |
| `partner_add`                | `pappardelle partner add <name> --layer local\|project --description=<text> [...]`                                                                 |
| `partner_remove`             | `pappardelle partner remove <name>`                                                                                                                |
| (no tool)                    | `pappardelle partner dry-run <name> <automation>`                                                                                                  |
| `space_screen`               | `pappardelle screen KEY [--companion [--pane NAME]] [--lines N]`                                                                                   |
| `space_state`                | `pappardelle state KEY --json`, `--tabs` for `space_question_tabs`                                                                                 |
| `space_wait`                 | `pappardelle wait KEY --until STATE [--timeout S] --json`                                                                                          |
| `space_watch`                | `pappardelle watch [KEY...] [--until STATE...] [--since CURSOR] --json`                                                                            |
| `space_answer`               | `pappardelle answer KEY --option N...`, `--text T` or `--keys K`                                                                                   |
| `space_queue`                | `pappardelle queue KEY`, with the text on stdin                                                                                                    |
| `space_schedule*`            | `pappardelle schedule\|schedules\|unschedule`                                                                                                      |
| `tui_panes`, `tui_focus_log` | `pappardelle tui panes\|focus-log`                                                                                                                 |
| `space_close`                | `pappardelle close KEY --yes`                                                                                                                      |
| `tui_restart`                | `pappardelle restart`                                                                                                                              |
| `link_pr`                    | `pappardelle link-pr URL [--workspace ROOT]`, from the source repository                                                                           |

Keep the companion showing your work there too: what a decision depends on before you ask, what to review before you ask for a review, and the app or a test watcher in a split so the user can watch it. Every space starts with main open, running the companion command: check what main and any splits show, and reuse or change an open pane before adding a split. The companion is for showing, not checking: verify with tests, curl, agent-browser or your own shell. The companion is an open terminal sandbox: a quick script that shows what you're building, kitty graphics, a process's output, the terminal app itself to try, or a login or a typed command waiting for the user.

## Child spaces

A space can open child spaces and supervise them itself. The spaces a supervisor covers are its station.

- Open one with `space_open`, `parent` set to your own key and `input` set to the key of an issue that is a child of your issue in the tracker. Its branch starts from the local tip of the branch checked out in your worktree. A child can't open children, and `main` has none
- A space's supervisor is its parent while the parent is open, and `main` otherwise. `space_answer` and `space_relay` work only for the supervisor, and the user can always answer in the space itself
- Holds are resolved only by the user or the sous-chef. A parent reports a child's hold id to the sous-chef in a message
- `space_watch` with no keys covers your station: your open children, or for `main` every space with no open parent
- A parent can't close while it has open or starting children. Close them first
- A partner agent opens children under its own name. It has no issue or worktree, so `input` is any issue key or a description, the child's branch starts from the default branch, and the partner stays its supervisor
- `space_station_chef` marks your space a station chef, the coordinator of an epic, and the station-chef skill has the routine for running a station. With `sous_chef.enabled`, an epic's space is one from its first open
- `space_reparent` moves spaces under another parent, adopts spaces with no parent, or with `detach` takes them out from under their parent. Under a space it sets the tracker parent first (by hand in Jira, then again). `space_promote` makes a space's issue an epic and the space a station chef

## Supervising another space

To keep an agent in another space moving, wait on it instead of checking it over and over:

1. `space_wait` with `until: ready` returns when the agent stops working: idle, at a prompt or question, at a usage limit, or with a draft in its composer. It returns after 50 seconds either way; call it again
2. At `permission`, bring plan-approval prompts (`permission.kind === 'plan_approval'`) to the user and answer with `space_answer` only on their word (its Yes options bypass the tool check; use `keys: ["Escape"]` plus `space_send` to request changes). For every other permission prompt, `space_answer` approves once what stays inside the space (file paths and commands/tools that pass hard stops and the model check) and holds anything else in `space_holds` (declining the prompt and telling the agent to carry on) for the user to decide with `space_hold_resolve` — don't retry a held call another way
3. At `question`, `space_question_tabs` reads every question of a multi-question dialog. Answer it with the user's choice: `option` for one, `options` for every tick on a multi-select question, or `text` for a typed answer in its free-text row. A multi-question dialog takes one `space_answer` per question in sequence, waiting for each result to succeed before making the next call (never in parallel to the same space; re-read `space_state` after a failure), then `option: 1` on its review step. An answer the dialog didn't take fails with the step it got stuck on. On Codex and OpenCode (`space_state`'s `prompt.source.from` is `codex-daemon` or `opencode-api`) the answer goes through the agent's own API: answer a dialog of several questions in one `space_answer` with `answers`, one `{options}` or `{text}` per question in the order of `prompt.questions`
4. At `usage_limit`, `space_schedule` with `after_limit` sends `continue` once it resets. `keep_going` checks every interval, continues after limits, and nudges an agent that sits idle twice in a row. Scheduled wake-ups dismiss Codex's model-switch offer and agy's `Models & Quota` panel before sending; if a one-shot wake-up defers (for example over a draft or dialog), `space_schedules`, `space_state` and `space_watch` surface the reason and retry count
5. `space_send` refuses while a prompt is up, over a draft unless `force`, and while the agent's input box isn't on screen (a person may have a dialog such as `/model` open: leave it to them and retry in a few minutes, since the space already reads idle). Not submitted means the text is in the input box but didn't send: check `space_screen` before sending again. Not confirmed means the text was pasted but not seen in the input box: check the same way. `space_message` refuses the same way only when it has to type; on a refusal, carry on and retry once after `space_wait` with `until: idle`, or in a few minutes when the input box isn't on screen

To supervise several spaces, loop on `space_watch` instead. With `until: [blocked]` it returns every space of your station waiting on a person, each with its prompt, question or dialog. Handle them, then call it again with the `cursor` it returned: a space that changed while you were busy comes back at once, and one still on a prompt you already saw doesn't. `result: timed_out` means nothing changed; call it again with the same cursor. Two identical prompts in a row look unchanged, so after answering a space, check it with `space_state` if `space_watch` stays quiet.

Every send, answer, schedule and reported watch change is logged in `~/.pappardelle/repos/{repo}/supervise.jsonl`.

## Updating and restarting Pappardelle

`update` and `restart --hard` stay commands, not tools, so that they take a deliberate step. The plain restart is also the `tui_restart` tool.

| Command                                | Does                                                                                                                                                                                                                                                                                                   |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `pappardelle update --no-restart-tuis` | Installs the latest release and leaves running TUIs on the old build                                                                                                                                                                                                                                   |
| `pappardelle update --restart-tuis`    | Installs the latest release and restarts every running TUI in place. Exits 1 if one doesn't come back                                                                                                                                                                                                  |
| `pappardelle restart`                  | Restarts this repo's TUI on the build that ran the command and confirms it came up. Agent sessions keep running                                                                                                                                                                                        |
| `./install.sh && pappardelle restart`  | From a Pappardelle checkout: typechecks and builds it, copies the build to `~/.pappardelle/local`, points `pappardelle` and every agent's plugin at that copy, moves this repo's TUI onto it. Later builds in the checkout change nothing until the next `install.sh`, and the worktree can be removed |
| `pappardelle restart --hard --yes`     | Ends every agent and companion session, this one included, then restarts every TUI                                                                                                                                                                                                                     |

1. Always pass a flag to `update`. There is no terminal here, so without one it never restarts TUIs
2. A nonzero exit after a successful install means a TUI isn't confirmed on the new build. Relay the line naming the TUI and the reason
3. Use `pappardelle restart` when the TUI looks frozen or stale. If it exits nonzero, relay its reason
4. `install.sh` installs a copy of the checkout it runs from. Run it from the worktree whose build the user wants. Processes already running (MCP servers, pane monitors, the status daemon) keep their binary until they restart; hooks and anything they start afterwards use the new build
5. `--help` on `restart` or `update` changes nothing. Both reject unknown flags with exit 2
6. Under `herdr` and `herdr-app`, `restart`, `restart --hard`, `update --restart-tuis` and `tui panes`/`focus-log` say they are not supported and exit 1; `update` still installs first. Ask the user to quit the TUI with q and run `pappardelle` again
7. Run `restart --hard --yes` only when the user explicitly asks to reset every session. Say first that it ends every agent session including yours, and wait for the go. Your reply won't arrive after it runs
