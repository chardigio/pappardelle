# 🦀🍝🦀 Pappardelle 🦀🍝🦀

[![Test](https://github.com/chardigio/pappardelle/actions/workflows/test.yml/badge.svg)](https://github.com/chardigio/pappardelle/actions/workflows/test.yml)
[![Bun](https://img.shields.io/badge/bun-1.5.0%2B9749a871a-orange)](https://bun.sh/)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

A TUI for multi-clauding without losing your marbles.

Pappardelle is an issue tracker-integrated agent multiplexer with swappable terminal backends, featuring [Rex](https://www.superlogical.com/rex/docs) alongside tmux, and an optional orchestration mode led by a sous-chef agent. Give it an issue key or a short description and it pairs a Linear, Jira, or beads issue with an isolated git worktree, an agent session (Claude Code by default, or Codex, agy, OpenCode, Pi), and a companion pane (`gitui` by default) in a 3-pane layout.

![Pappardelle running on Rex](assets/rex-layout.jpg)

https://github.com/user-attachments/assets/abeaf413-5a1e-448a-ac53-2956a8ada5bf

## Using Pappardelle

Launch from a repository root:

```bash
pappardelle
```

### Layout

Pappardelle opens three panes:

- Left pane: the ticket rail showing open spaces and live status indicators (orange animation for working, green dot for idle, blue dot for unread finished turns, blue `?` for questions, red `!` for permissions or errors; press `?` for the legend)
- Center pane: the agent session for the selected space
- Right pane: the companion pane for that space's worktree (`gitui` by default, configurable per repo or per profile via `companion_command` and `companion_splits`)

Each space's agent and companion run in independent sessions, so quitting Pappardelle leaves them running and relaunching `pappardelle` reattaches to them.

### Terminal backends: Rex and tmux

Pappardelle has swappable terminal backends, with [Rex](https://www.superlogical.com/rex/docs) and `tmux` (the default) both supported first-class.

Set `backend: rex` in `.pappardelle.yml` (or try it for one run with `PAPPARDELLE_BACKEND=rex pappardelle`) to run each repo in a dedicated `pappardelle-<repo>` Rex session. Under Rex, spaces swap in place beside a borderless rail with no viewer-pane indirection, dialogs and the floating sous-chef (`Shift+Option+s`) open in Rex floating layers, and Pappardelle registers session-scoped shortcuts (`Option+f`, `Option+r`, `Option+j`/`Option+k`, `Option+s`) plus `Cmd+K` command palette actions. Native OSC 7501 status notifications and OSC 7577 program resume work out of the box.

`tmux` is the default backend if you aren't running Rex (requires tmux 3.4+; see [docs/tmux.md](docs/tmux.md) for synchronized-output builds and recommended config):

![Pappardelle running on tmux](assets/Screenshot%202026-03-02%20at%204.18.44%E2%80%AFPM.png)

Experimental `herdr` and `herdr-app` backends also exist. See [Terminal backend](pappardelle-config.md#terminal-backend) for the full feature comparison.

### Opening and closing spaces

Press `n` in the rail to open the new-space dialog:

![New session dialog](assets/new-session-dialog.png)

Type an issue key, a Linear URL, or a description of what you want to build, then press `Enter` to confirm or pick a profile (`/` filters profiles; `a` picks a one-off agent override). Starting the prompt with `/` autocompletes skills and commands from `.claude/skills` and `.claude/commands`.

You can also open spaces from a shell in the repo or any of its worktrees:

```bash
pappardelle STE-20
pappardelle "fix auth bug"
pappardelle --profile mobile "fix auth bug"
pappardelle --resume STE-20
```

To close a space, press `x` or `Delete` in the rail, or run `pappardelle close <issue-key>` (`--yes` skips confirmation). Closing runs any `pre_workspace_deinit` hooks, ends the space's agent and companion sessions, and removes it from the rail while leaving the git worktree on disk. Press `K` in the rail to close every space whose issue is already done or canceled.

Press `q` in the rail to quit the TUI without stopping your running agents.

To update Pappardelle, press `U` in the TUI (live even before the update banner appears) or run `pappardelle update` from a shell. `pappardelle restart` restarts the TUI in place without touching running agents; `pappardelle restart --hard` ends all agent and companion sessions too.

### Keyboard shortcuts

In the rail:

| Key               | Action                                    |
| ----------------- | ----------------------------------------- |
| `j` / `k`, arrows | Move up and down the rail                 |
| `PgUp` / `PgDn`   | Move between the agents and the rail      |
| `Enter` / Right   | Focus the agent pane                      |
| `n`               | Open a new space                          |
| `x` / `Delete`    | Close the selected space                  |
| `K`               | Close all done or canceled spaces\*       |
| `/`               | Search spaces                             |
| `g`               | Open PR / MR in browser\*                 |
| `i`               | Open issue in browser\*                   |
| `d`               | Open worktree in IDE (`ide_command`)\*    |
| `o`               | Open workspace apps and links\*           |
| `p`               | Run `git pull`\*                          |
| `e`               | Show warnings and errors\*                |
| `s`               | Jump to the sous-chef (main agent)\*      |
| `U`               | Update Pappardelle to the latest release  |
| `q`               | Quit TUI (leaves spaces running)          |
| `?`               | Show keyboard shortcuts and status legend |

\*Overridable or disableable in `.pappardelle.yml` or `.pappardelle.local.yml`.

From any pane in the Pappardelle window, `Option+s` (`M-s`) jumps straight to the `main` space's agent pane (configurable via `sous_chef.key`). Under `backend: rex`, session shortcuts also include `Shift+Option+s` (floating sous-chef overlay), `Option+f` (next space needing attention), `Option+r` (focus rail), and `Option+j` / `Option+k` (cycle spaces).

### Workspace-aware agents and orchestration

Turn on `workspace_aware_agents: true` to give agents Pappardelle's MCP tools and workspace rules. Each space's agent can drive its own companion pane (splitting panes to show diffs, dev servers, logs, or rendered pages as it works), inspect other spaces, and message sibling agents as `@KEY` across harnesses (Claude Code, Codex, agy, OpenCode, Pi).

Add `sous_chef: {enabled: true}` to enable orchestration mode, which runs the main checkout's agent as a coordinator across your open spaces. The sous-chef watches running spaces, approves safe in-space permission prompts while holding riskier calls for your review, relays questions, schedules wake-ups after usage limits, nudges stalled agents, and opens or closes spaces. Jump to it from any pane with `Option+s` (`Shift+Option+s` for the floating overlay in Rex, or `s` from the rail), and put repo-specific instructions in `SOUS-CHEF.md` at the repo root.

With sous-chef mode on, a space first opened on an epic launches as a station chef, which coordinates the epic end to end: it agrees the scope with you, opens a child space per child issue (`pappardelle --parent STE-20 STE-21`), answers and relays their prompts itself, and merges their work into its branch. Any space can open child spaces of its own the same way, and so can a partner agent. `pappardelle reparent` moves spaces between stations, and `pappardelle promote` turns a task into an epic run by a station chef. Put your own instructions for station chefs in `STATION-CHEF.md` at the repo root.

Pin permanent partner agents beside the sous-chef at the top of the rail with `agents:` in `.pappardelle.yml`. A partner has no issue or worktree and either launches an agent profile in the main repo root (with its own Claude auto memory) or attaches to an existing tmux session, such as a review queue or chat bot. With `workspace_aware_agents: true`, every space tool accepts a partner's name as its key so the sous-chef can watch and relay to it.

See [Workspace-aware agents, MCP tools, and hooks](docs/agents-and-mcp.md), the [`/sous-chef` skill](plugins/pappardelle/skills/sous-chef/SKILL.md), [Sous-Chef Mode](pappardelle-config.md#sous-chef-mode), [Child spaces and station chefs](docs/agents-and-mcp.md#child-spaces-and-station-chefs), and [Partner agents](pappardelle-config.md#partner-agents) for details.

### Spec-driven development

![Spec-driven development in Linear](assets/spec-driven-development-linear.png)

Setting `initialization_command: do` (using the starter [`/do` skill](examples/skills/do/README.md) or your own) starts each new space with planning before code: the agent clarifies ambiguous requirements with `AskUserQuestion` and writes the agreed spec back to the issue description.

The [`comment-question-answered.py`](plugins/pappardelle/hooks/comment-question-answered.py) hook posts each `AskUserQuestion` exchange as a comment on the Linear, Jira, or beads issue automatically, so anyone reviewing the PR can see what was asked and decided.

## Installation

Install the compiled CLI and the Pappardelle plugin (skills, hooks, and MCP server for Claude Code, Codex, and agy):

```bash
curl -fsSL https://raw.githubusercontent.com/chardigio/pappardelle/main/install.sh | bash
```

Then run the setup wizard from any repository where you want to use Pappardelle. It checks prerequisites, writes `.pappardelle.yml`, and offers to set up `~/.tmux.conf`:

```bash
claude /init-pappardelle
```

### Prerequisites

`install.sh` downloads its pinned Bun and compiles the binary (requiring a C compiler, `cc`), so running Pappardelle afterwards needs neither Node nor a separate Bun.

| Tool                                                                   | Required           | Install                                                                                      |
| ---------------------------------------------------------------------- | ------------------ | -------------------------------------------------------------------------------------------- |
| git                                                                    | Yes                | `brew install git`                                                                           |
| [Rex](https://www.superlogical.com/rex/docs)                           | Yes (Rex backend)  | [superlogical.com/rex/docs/installation](https://www.superlogical.com/rex/docs/installation) |
| tmux 3.4+                                                              | Yes (tmux backend) | `brew install tmux` ([synchronized-output build recommended](docs/tmux.md#tmux-version))     |
| jq                                                                     | Yes                | `brew install jq`                                                                            |
| yq                                                                     | Yes                | `brew install yq`                                                                            |
| [Claude Code](https://docs.anthropic.com/en/docs/claude-code/overview) | Yes\*              | `curl -fsSL https://claude.ai/install.sh \| bash`                                            |
| [linctl](https://github.com/raegislabs/linctl)                         | Optional           | `brew tap raegislabs/linctl && brew install linctl` (Linear)                                 |
| [acli](https://developer.atlassian.com/)                               | Optional           | `brew tap atlassian/homebrew-acli && brew install acli` (Jira)                               |
| [bd](https://github.com/gastownhall/beads)                             | Optional           | See the beads install docs (Beads)                                                           |
| [gh](https://cli.github.com/)                                          | Optional           | `brew install gh` (GitHub)                                                                   |
| [glab](https://gitlab.com/gitlab-org/cli)                              | Optional           | `brew install glab` (GitLab)                                                                 |

\*Or another CLI configured via `agent_profiles` (Codex, agy, OpenCode, Pi).

If you use the tmux backend, [`examples/tmux.conf`](examples/tmux.conf) adds mouse support, Ctrl+Shift+arrow pane navigation, and extended keys so Shift+Enter works in Claude Code. See [docs/tmux.md](docs/tmux.md) for tmux version details and server reload steps, and [CONTRIBUTING.md](CONTRIBUTING.md) to install from a local clone.

## Configuration

Run `/configure-pappardelle` in Claude Code to edit your setup interactively, or edit `.pappardelle.yml` (shared in git), `.pappardelle.local.yml` (personal, gitignored), or `~/.pappardelle/.pappardelle.yml` (defaults across repos).

- [Configuration reference](pappardelle-config.md) covers profiles, agent profiles (Claude, Codex, agy, OpenCode, Pi), partner agents, issue watchlists, auto-remove-when-done, companion commands and splits, custom keybindings, lifecycle hooks, terminal backends, status colors, and sous-chef settings
- [`/configure-pappardelle` skill docs](plugins/pappardelle/skills/configure-pappardelle/SKILL.md) cover the interactive configuration guide
- [`examples/monorepo-pappardelle.yml`](examples/monorepo-pappardelle.yml) is a full production config for a polyglot monorepo
- [`examples/skills/do/README.md`](examples/skills/do/README.md) (and [`examples/skills/do-multi-repo/SKILL.md`](examples/skills/do-multi-repo/SKILL.md)) provide starter initialization skills for `initialization_command: do`

Pappardelle ships seven plugin skills in [`plugins/pappardelle/skills`](plugins/pappardelle/skills): `/init-pappardelle`, `/configure-pappardelle`, `/sous-chef`, `/station-chef`, `/update-pappardelle`, `/link-pr`, and `pappardelle-agent` (workspace CLI and MCP reference).

## More documentation

- [Workspace-aware agents, MCP tools, and hooks](docs/agents-and-mcp.md) (MCP/CLI tools, approval guardrails, OS timers, rules delivery, hooks)
- [tmux setup and version requirements](docs/tmux.md) (minimum version, synchronized-output preview builds, `examples/tmux.conf`)
- [Program status and program resume](docs/protocols.md) (OSC 7501 and OSC 7577 details, terminal notifications, Rex resume)
- [Wrangling multi-repo changes](docs/multi-repo.md) (parent-repo orchestration, on-demand shallow clones, agent teams)
- [Contributing](CONTRIBUTING.md) (building from source, tests, integration tests, logging, terminal backends, and releases)
