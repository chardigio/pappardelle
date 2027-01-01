# Workspace-Aware Agents, MCP Tools, and Hooks

Set `workspace_aware_agents: true` in `.pappardelle.yml` to let agents in a repository inspect and control their workspace, drive companion panes, message other spaces, and supervise running sessions. Off by default, the MCP server serves nothing in the repository.

## Plugin and MCP setup

`install.sh` (and `U` / `pappardelle update`) runs `pappardelle plugin install` and `pappardelle mcp install`:

- Claude Code gets the `pappardelle-marketplace` marketplace from the install (`~/.pappardelle/repo` or `~/.pappardelle/local`) at user scope and loads skills, hooks, and the MCP server in place. Run `/reload-plugins` in open sessions after an update or local install
- Codex gets the marketplace plus `codex plugin add` for skills, and its session hook is registered in `~/.codex/hooks.json` pointing at the install so Codex does not re-prompt for trust on every plugin hash change
- agy gets a symlink from `~/.gemini/config/plugins/pappardelle` to the install. Restart open agy sessions after an update
- `pappardelle mcp install` registers `pappardelle mcp` in Codex, OpenCode, Antigravity, and Pi through each CLI's own `mcp add` (preserving symlinks and comments in their config files). In Codex, a server that is already there keeps your settings for it, such as `env_vars` or a tool's `approval_mode`, and one with a `default_tools_approval_mode` gets no approvals from Pappardelle. Run it again if you install one of those CLIs later

## MCP tools and CLI

`pappardelle mcp` exposes explicit tools backed by the matching `pappardelle` CLI subcommands. Any agent without MCP (or a human in a shell) can run the same commands from the repo or any worktree; see [`plugins/pappardelle/skills/pappardelle-agent/SKILL.md`](../plugins/pappardelle/skills/pappardelle-agent/SKILL.md) for the full tool-to-CLI table.

| Tools                                                                                                                                | Purpose                                                                                                               |
| ------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| `companion_run`, `companion_type`, `companion_press_keys`, `companion_read`, `companion_resize`, `companion_close`, `companion_list` | Run, drive, read, and arrange named panes in a space's companion                                                      |
| `companion_width`                                                                                                                    | Set a space's companion column width in the TUI                                                                       |
| `spaces_list`, `space_read`, `space_highlight`                                                                                       | Inspect open spaces, read recent turns, and highlight a space in the rail                                             |
| `space_get`                                                                                                                          | Look up a space's phase, title, worktree, branch, and runtime session/pane info                                       |
| `space_message`                                                                                                                      | Message another space's agent, tagged `[from @KEY]`                                                                   |
| `space_send`, `space_press_keys`                                                                                                     | Prompt or press keys in a space's agent TUI                                                                           |
| `space_open`, `space_close`, `tui_restart`                                                                                           | Open or close spaces, a child space under a parent included, and restart the TUI                                      |
| `space_station_chef`                                                                                                                 | Mark your space a station chef, the coordinator of an epic                                                            |
| `space_reparent`, `space_promote`                                                                                                    | Move spaces between stations; make an issue an epic and its space a station chef                                      |
| `agent_profiles_list`                                                                                                                | List the agent profiles `space_open` can launch                                                                       |
| `config_check`                                                                                                                       | Say whether the config loads, with its validation errors and the keys Pappardelle doesn't know                        |
| `partner_add`, `partner_remove`                                                                                                      | The sous-chef's: add, replace or remove a partner agent under `agents:` in the main checkout's config files           |
| `link_pr`                                                                                                                            | Record an existing PR or MR for the workspace                                                                         |
| `space_screen`, `space_state`, `space_question_tabs`, `space_wait`, `space_watch`                                                    | Watch other spaces' agents and inspect prompts or multi-tab questions; `space_watch` with no keys covers your station |
| `space_answer`                                                                                                                       | Answer a permission prompt or question (including multi-select and typed answers)                                     |
| `space_relay`                                                                                                                        | Record spaces relayed in a sous-chef question so it dismisses if answered directly                                    |
| `space_holds`, `space_hold_resolve`                                                                                                  | List prompts held for the chef, and approve or dismiss one                                                            |
| `space_queue`, `space_schedule`, `space_schedules`, `space_unschedule`                                                               | Queue messages or wake an agent later with an OS timer                                                                |
| `tui_panes`, `tui_focus_log`                                                                                                         | Diagnostics for TUI panes and focus events                                                                            |

Common CLI examples:

```bash
pappardelle companion run --pane app --split right -- npm run dev
pappardelle companion width 40%
pappardelle spaces --json
pappardelle space get --json
pappardelle read STE-20 --turns 3
pappardelle state STE-20
pappardelle wait STE-20 --until ready
pappardelle answer STE-20 --option 1
pappardelle holds
pappardelle schedule STE-20 --after-limit
```

The MCP server serves the space whose worktree it was started in, and a partner agent in the main checkout. It ignores a `PAPPARDELLE_SPACE` from another space or another repo: OpenCode's shared service starts every directory's server with the environment of the agent that started the service. In a directory no space is stored for, such as a child repo cloned into a space's worktree, a worktree an agent made, or an attach partner's own repo, `PAPPARDELLE_SPACE` still names the space. The CLI trusts it wherever it runs, so an agent can `cd` elsewhere.

`space get` reads from Pappardelle's stores (`PAPPARDELLE_SPACE`, else the worktree or main checkout holding cwd) so scripts never have to construct session names or worktree paths from issue keys. Run `pappardelle space --help` and `pappardelle companion --help` for all options.

Partner agents configured under `agents:` in `.pappardelle.yml` appear under `partners` in `spaces_list` and use their name as the space key across `space_read`, `space_state`, `space_watch`, `space_answer`, and `space_send`. `space_open` starts a launched partner without filing an issue, a partner can open [child spaces](#child-spaces-and-station-chefs) under its own name, `space_close` refuses partners, and partners wake the sous-chef only when blocked on a person (never for sitting idle). Edits to `agents:` apply without a TUI restart: an added launched partner starts at once, a removed partner closes after its last child space and starts fresh if it is added back later, and a changed one restarts and resumes its session, so its MCP instructions follow its new description. A changed `initialization_command` drops its conversation, so its next start is fresh and runs the new first prompt; a running one restarts at once. Standing instructions go in its `instructions_file`, which every launch prompts it to read. An emoji change shows on its row. The sous-chef adds and removes partners with `partner_add` and `partner_remove`. A partner's [automations](../pappardelle-config.md#automations) send it their scripts' output as `[from <automation>]` messages, and start a launched partner that isn't running to take it. See [Partner agents](../pappardelle-config.md#partner-agents) for configuration details.

## Child spaces and station chefs

A space can open child spaces and supervise them itself, the way the sous-chef supervises the repo's spaces. `pappardelle --parent STE-20 STE-21` opens STE-21 as a child space of STE-20:

- STE-21 has to be a child of STE-20's issue in the tracker, and STE-20 has to be open. `--parent` takes an issue key, never a description, unless the parent is a partner agent (below)
- An agent names only its own space as the parent. You and the sous-chef can name any space
- The child's branch starts from the local tip of the branch checked out in the parent's worktree, and `pappardelle spaces` counts its commits against that branch. A branch that already has the child's name is never reset: the open is refused
- A child stays its parent's child until it is moved. Opened again, with or without `--parent`, it keeps the base branch recorded when it was admitted or last moved, and the tracker is not asked again. Once that branch is gone, a new branch for it starts from the default branch
- Stations are one level deep: a child can't open children, and the main checkout is never a parent or a child
- The parent alone answers and relays its children's prompts (`answer`, `relay`). A call from any other space is refused, the sous-chef's included, and you can always answer in the child itself. While the parent is closed, its children fall under the sous-chef
- Holds are resolved only by you or the sous-chef. A parent reports a child's hold to the sous-chef by message
- `pappardelle watch` with no keys covers the caller's station: a parent's open children, or for the main checkout every space with no open parent
- A parent refuses to close while it has open or starting children. `pappardelle close` names them, and the TUI lists them and closes them all on confirm, leaving their issue states alone
- The rail draws each station as a tree, in the parent's status group. The parent's row shows how many children are open (`+3`), and each child takes one line under it, its key cut to what the parent's doesn't say: `.1` for `epic.1`, `501` for `RXAI-501` under `RXAI-488`. `pappardelle spaces --json` gives each child's `parent`

A [partner agent](../pappardelle-config.md#partner-agents) runs a station the same way, with `pappardelle --parent reviewer STE-30` or `space_open` with `parent` set to its own name:

- A partner has no issue, so any issue key opens under it. So does a description, which files the issue first
- The child's branch starts from the default branch, like any other space's, and it ships its own PR
- A partner is never closed, so its children never fall under the sous-chef. Pappardelle wakes it for them as it wakes any parent, and the note goes to the sous-chef to pass on when it can't
- The rail lists a partner's children under its row at the top, each on one line with its whole key
- It follows the House Rules and Running the Station sections of `/station-chef`. It writes no brief and merges nothing

Spaces move between stations with `pappardelle reparent KEY... --parent P` or `space_reparent`: a child to another parent, a space with no parent adopted under one, or with `--detach` a child left with no parent. The chef, the sous-chef and any space that runs a station may call it, for any space:

- Under a space, each issue's tracker parent is set to P's issue first (`bd update --parent`, `linctl issue update --parent`), and the move is refused for a key whose write fails. acli can't set a Jira parent, so set it in Jira by hand, then run the move again. A partner parent, and a detach, change nothing in the tracker
- The link records P's checked-out branch as the base. Branches are never rewritten: when a moved branch carries commits from its old base that the new base lacks, the moved space is told to rebase, and its PR may already target the right branch
- Stations stay one level deep: a parent is never moved under another, and a space with recorded children never becomes one until they are moved or detached. An adopted station chef stops being one
- Every key is checked before anything is written, and one refusal moves nothing. The moved space and the supervisors it left and joined are told; a note that can't be delivered is printed for the caller to pass on

`pappardelle promote [KEY]` or `space_promote` makes a space's issue an epic in the tracker (`bd update --type epic`, `acli`'s `--type Epic`; Linear has no epic type, so it is left as it is) and marks the space a station chef. A child space is detached before it can be promoted.

A station chef is a space whose agent coordinates an epic end to end with the [`/station-chef` skill](../plugins/pappardelle/skills/station-chef/SKILL.md). It agrees the outcome, the child issues, their order and the delivery with you, records that brief as a comment on the epic, opens a child space per child issue, and merges their work into its branch with git and `gh`. The PR from its branch to main waits for your word.

- With [sous-chef mode](../pappardelle-config.md#sous-chef-mode) on, a space first opened on an epic is a station chef, from the command line, the TUI, `space_open` and the watchlist alike. An epic is a beads issue of type `epic`, a Jira issue of type Epic, or a Linear issue with sub-issues
- `pappardelle --station-chef STE-20`, `pappardelle station-chef [KEY]` or `/station-chef` typed in a space marks any other space a station chef
- It first launches on the agent profile [`station_chef.agent_profile`](../pappardelle-config.md#station-chefs) names, or on the space's usual one when that is unset. `--agent-profile` picks another for one open
- Its first prompt is `<skill_prefix>station-chef`, on resume too
- It answers a child's question itself when the brief, your earlier answers, the agreed designs, the repo's rules or the code settle it, and tells you in a line what it answered and from what. It relays the rest to you, and always what lands on main, leaves the repo or deletes work for good
- It reads your own instructions from [`STATION-CHEF.md`](../pappardelle-config.md#station-chefs) at the main checkout's root, and so does any other space or partner that runs a station
- Pappardelle wakes a Claude Code parent when one of its children blocks, goes idle or closes, as it wakes the sous-chef. For a parent it can't wake, such as a space running Codex or OpenCode, the note goes to the sous-chef, which passes it on. With sous-chef mode off, that parent checks its children at the start of each turn. A [partner](../pappardelle-config.md#partner-agents) with the Pappardelle MCP server is woken itself, also on Codex or OpenCode

## Approval guardrails and supervision

The `companion_*`, `space_get`, `agent_profiles_list`, `space_send`, `space_message`, and supervision tools are auto-approved (via a plugin hook in Claude Code, including plan mode), because companion updates and multi-space watching run continuously. So are `space_open`, `space_close` and `space_station_chef`, since a space that runs a station opens and closes its child spaces with nobody at its prompt, and `config_check`, which only reads. So are `space_reparent` and `space_promote`, which write an issue's tracker parent or type and change which space supervises another: any space that runs a station can call them for any space. `partner_add` and `partner_remove`, which only the sous-chef is offered, ask each time, since they rewrite the config, which can name a binary the TUI runs. Two guardrails always hold and cannot be bypassed by tools:

- `space_answer` approves once whatever stays inside the space: its worktree, scratchpad, temp directories, isolated tmux sockets and Rex servers, and git on its own branch, outside agent settings (`.claude/settings*.json`, `.mcp.json`, `.codex/`, `.git/`). Commands first pass hard stops (deploy/cloud CLIs such as `dokku`, `doctl`, `aws`, `gcloud`, `kubectl`, `wrangler deploy`, publishes, `sudo`, deletes outside the space or through a link the same command may have made, `git clean` and `git reset --hard` outside it, ending the user's tmux or Rex sessions, pushes to the default branch, dropping shared stashes or worktrees, and answering agent prompts, or a command that can't be read for certain), then a model check (`approval_classifier`, defaulting to Haiku via `claude -p` or `gemini-4-hydrogen-low` via `agy -p`). Hard stops and rejections are held: the prompt is declined, the agent is told to carry on, and the hold waits in `pappardelle holds` (`space_hold_resolve` asks first). Only a space's supervisor and the chef can answer its prompts: the supervisor is its parent space while that is open, else the sous-chef. Only the sous-chef and the chef resolve holds; Codex edits are judged by the files their prompt lists, and held when it leaves some out; persistent always-allow options error; Claude plan-approval prompts are relayed to the chef; and `pappardelle answer --force` is the CLI override
- `space_send` refuses while a permission prompt or question is on screen, and refuses over text sitting in the input box unless forced. It also refuses, forced or not, while the input box of Claude, Codex, agy or OpenCode isn't on screen, as when `/model` is open; scheduled sends try again later. A send whose text was pasted but not seen in the input box, say because a dialog opened at that moment, ends as not confirmed, and a scheduled message isn't sent again after it, since it could arrive twice. `space_message` uses the receiving agent's own channel (`codex queue`, OpenCode API, agy inbox) when available, and applies the same refusal when it must type, as it does to a [partner](../pappardelle-config.md#partner-agents) on Codex or OpenCode, and to main on OpenCode beside a launched partner on OpenCode or when another agent's OpenCode session may be the last one viewed in the main checkout

Every send, answer, schedule, and reported `space_watch` change is logged to `~/.pappardelle/repos/<repo>/supervise.jsonl`.

`space_schedule` creates OS user timers (`systemd-run --user` on Linux, `launchd` in `~/Library/LaunchAgents` on macOS) that run `pappardelle schedule fire` even when no TUI or agent is running. Wake-ups dismiss Codex's model-switch offer and agy's `Models & Quota` panel before sending; deferred one-shots retry and report their reason in `schedules`, `state`, `watch`, and `supervise.jsonl`.

## Companion and messaging rules

Agents receive rules telling them to keep the companion showing their work (`scripts/companion-rules.txt`) and how to message other spaces (`scripts/messaging-rules.txt`). Spaces are addressed as `@KEY` (`@main` or `@sous-chef` for the main checkout), and messages arrive tagged `[from @KEY]`. In sous-chef mode a space is told to update the sous-chef when it is blocked, finishes, opens a PR or changes plan; a child space updates its parent instead. Claude Code uses `SendMessage` for other Claude spaces and `space_message` for non-Claude spaces; other agents use `space_message` for all spaces.

| Agent                 | How the rules reach it                                                                                                                                                          |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code, OpenCode | The MCP server's instructions                                                                                                                                                   |
| Codex                 | `.codex/config.toml`, written into the worktree at launch and git-excluded, and `-c developer_instructions=...` at launch. Either replaces any you set in your own Codex config |
| Pi                    | `--append-system-prompt` at launch                                                                                                                                              |
| Antigravity           | `.agents/rules/pappardelle.md`, written into the worktree at launch and git-excluded                                                                                            |

Before launching a Codex agent, Pappardelle starts Codex's app-server daemon (`codex app-server daemon start` in the agent's `CODEX_HOME`) and attaches the TUI with `--remote` so `space_state` and `space_answer` use the daemon API. If the daemon does not start within 15 seconds, or the repo already has its own `.codex/config.toml`, Codex falls back to in-process launch and screen-based prompt handling. A Codex [partner](../pappardelle-config.md#partner-agents) always launches in-process.

## Agent hooks

Defined in [`plugins/pappardelle/hooks/hooks.json`](../plugins/pappardelle/hooks/hooks.json) (Claude Code), [`plugins/pappardelle/hooks.json`](../plugins/pappardelle/hooks.json) (agy), and `~/.codex/hooks.json` (Codex):

| Hook                           | Trigger                                                                       | What it does                                                                                                                                                                                                                                                             |
| ------------------------------ | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `update-status.py`             | Every Claude session and tool event                                           | Sends session status to the [status daemon](../pappardelle-config.md#status-daemon) using `PAPPARDELLE_REPO` and `PAPPARDELLE_SPACE` (or falls back to the stored worktree holding cwd). Records Claude's session id on `SessionStart` and `UserPromptSubmit` for resume |
| `comment-question-answered.py` | `PostToolUse` (AskUserQuestion)                                               | Posts Q&A exchanges as comments on the issue (Linear, Jira, or beads)                                                                                                                                                                                                    |
| `zap-notification.py`          | `PreToolUse`, `Notification` (`permission_prompt`)                            | Sends push notifications via [ntfy](https://ntfy.sh/) when Claude needs user input. Gated solely on `PAPPARDELLE_NTFY_TOPIC`; leave unset to keep it silent                                                                                                              |
| `record-agent-session.py`      | Codex `SessionStart`, `UserPromptSubmit`; agy `SessionStart`, `PreInvocation` | Records the agent's session id for its space so a relaunch resumes the space's own conversation (see [Session resume](../pappardelle-config.md#session-resume))                                                                                                          |
