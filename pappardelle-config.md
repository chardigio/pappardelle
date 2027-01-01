# Pappardelle Configuration System

This document describes the `.pappardelle.yml` configuration file format that controls workspace setup behavior for the Pappardelle TUI and dow/idow scripts.

## Overview

The `.pappardelle.yml` file replaces the previous `.git` directory requirement. Instead of assuming a specific project structure, pappardelle now reads configuration from this file to understand how to set up workspaces for different project types.

**Key Design Decisions:**

- **Layered configuration**: A personal home config, the repo's committed config, and a gitignored local override, deep-merged in that order
- **Profile-based**: Different project types (iOS apps, backend services) have named profiles
- **Required**: Pappardelle exits with an error if no layer provides a config file
- **Templated**: Supports variable expansion for dynamic values
- **Provider-agnostic**: Supports multiple issue trackers (Linear, Jira, Beads) and VCS hosts (GitHub, GitLab)

## File Location

Config is assembled from up to three files, deep-merged lowest → highest priority:

| #   | Layer   | Path                                 | Purpose                                  | Committed?            |
| --- | ------- | ------------------------------------ | ---------------------------------------- | --------------------- |
| 1   | Home    | `~/.pappardelle/.pappardelle.yml`    | Your personal defaults across every repo | No (outside the repo) |
| 2   | Project | `<repo-root>/.pappardelle.yml`       | Repo-level settings shared with the team | Yes                   |
| 3   | Local   | `<repo-root>/.pappardelle.local.yml` | Your per-repo overrides                  | No (gitignored)       |

Later layers override earlier ones key by key, so a home config setting `initialization_command` still applies in a repo whose `.pappardelle.yml` never mentions it. Only the conflicting keys are replaced — `keybindings` are smart-merged rather than wholesale replaced.

A running TUI picks up an edit to any layer without a restart, and the rail says `Config reloaded`. Some settings are read only when something starts:

- An agent's launch (profile, model, flags, env) applies at its next start
- An agent's MCP instructions are built when its session starts
- `backend:` and the tracker and VCS host settings apply when the TUI next starts

## Configuration Schema

```yaml
# .pappardelle.yml - Pappardelle workspace configuration
version: 1

# Issue tracker provider (optional, defaults to linear)
issue_tracker:
  provider: linear # "linear", "jira", or "beads"
  # base_url: https://mycompany.atlassian.net  # Required for jira

# VCS host provider (optional, defaults to github)
vcs_host:
  provider: github # "github" or "gitlab"
  # host: gitlab.mycompany.com  # Optional for self-hosted GitLab

# Claude configuration (optional; applies only when the agent is claude)
claude:
  dangerously_skip_permissions: true # Pass --dangerously-skip-permissions to Claude (default: false)

# Skill the agent runs on new sessions (optional, agent-agnostic), named
# without its prefix: the agent profile's skill_prefix goes in front, so claude
# gets /idow and codex $idow. Replaces the deprecated
# claude.initialization_command, which is still accepted with a warning.
initialization_command: idow

# Agent profiles for the agent pane (optional). A built-in `claude` agent
# profile always exists; see the Agent profiles section below.
agent_profiles:
  claude:
    command: claude
    model: opus # Launch model (optional, default: the CLI's own default)
    effort: high # Reasoning effort (optional, default: the CLI's own default)
  codex:
    command: codex # Base binary (required)
    args: --yolo # Appended to every invocation (optional)
    model: gpt-5.5 # Rendered with codex's built-in `-m {model}` (optional)
  argon:
    command: agy # Antigravity CLI: flags, prompt and resume are built in
    model: gemini-4-argon-medium

# Default agent profile for all profiles — a name from `agent_profiles:`
# (optional, default: claude)
# agent_profile: codex

# Approval classifier for `pappardelle answer` (optional).
# Unset tries `claude` (haiku) and falls back to `agy` (gemini-4-hydrogen-low)
# when `claude` is not installed. Set `command` to `claude` or `agy` (or a path
# to one) to pin a backend directly.
# approval_classifier:
#   command: agy
#   model: gemini-4-hydrogen-low

# Commands to run after git worktree is created (optional).
# Without this section, create-worktree.sh just creates the branch.
# Uses the same CommandConfig format as profile commands.
# Note: `post_worktree_init` is also accepted for backwards compatibility.
post_workspace_init:
  - name: 'Copy .env'
    run: 'cp -n ${REPO_ROOT}/.env ${WORKTREE_PATH}/.env 2>/dev/null || true'
  - name: 'Set PORT'
    run: "sed -i '' 's/^PORT=.*/PORT=5${ISSUE_NUMBER}/' ${WORKTREE_PATH}/.env"
  - name: 'Install dependencies'
    run: 'cd ${WORKTREE_PATH} && uv sync --quiet'
    continue_on_error: true

# Commands to run before workspace deletion (optional).
# If any command fails (without continue_on_error), the deletion is aborted.
# Useful for cleanup tasks like closing issues or removing worktrees from disk.
pre_workspace_deinit:
  - name: 'Close issue'
    run: 'linctl issue update ${ISSUE_KEY} --state Done'
    continue_on_error: true
  - name: 'Remove worktree'
    run: 'git worktree remove ${WORKTREE_PATH} --force'
    continue_on_error: true

# Terminal application for workspace windows (optional, default: iTerm)
terminal:
  app: 'iTerm' # Currently only iTerm is supported

# Lifecycle hooks (optional)
# Commands that run at specific points during workspace setup.
hooks:
  # Runs after the workspace is fully created (worktree, PR, apps opened)
  post_workspace_create:
    - name: 'Run setup script'
      run: 'cd ${WORKTREE_PATH} && ./setup.sh'
      continue_on_error: true
      # background: true  # Run in background, don't wait

# Default profile used when no match is found
default_profile: stardust-jams

# Default emoji rendered in the ticket-rail prefix when a profile has no
# `emoji:` of its own (or when no profile can be matched, e.g. main worktree
# and pending placeholder rows like "Starting new session…" / "Opening…" /
# "Watchlist: …" while a session is spinning up).
# Empty string = "reserve the slot but render nothing in it" so emoji-less
# rows still align with their emoji-bearing siblings.
#
# This key is optional. If you set `emoji:` on at least one profile and
# omit `default_emoji` entirely, Pappardelle auto-promotes unmatched rows
# to a blank-but-reserved slot for you (equivalent to `default_emoji: ''`).
# If NO profile has an `emoji:` anywhere in the config, the emoji slot is
# not rendered at all and the TUI looks identical to pre-STA-924.
default_emoji: ''

# Named profiles for different project types
profiles:
  stardust-jams:
    # Keywords that auto-select this profile
    # Matched against user input (case-insensitive)
    keywords:
      - stardust
      - jams
      - music
      - spotify
      - playlist

    # Issue tracker projects that map to this profile (case-insensitive).
    # When a user enters an issue key (e.g., STA-123), the issue's project
    # is checked against these entries to auto-select the profile. On Linear,
    # entries are project names; on Jira, an entry may be either the project's
    # display name ("Pappardelle Testing") or its key ("KAN") — both match
    # (STA-1649). Beads has no project field, so entries are ID prefixes:
    # "myproj" matches myproj-a1b2.
    #
    # The FIRST entry doubles as the default project for newly-created issues:
    # `idow "add dark mode"` resolves the matched profile, takes
    # `tracker_projects[0]`, looks up its Linear project UUID, and assigns the
    # new issue to it. Reorder the list when the active project for new work
    # changes (e.g. once an MVP project completes, move 'Stardust Jams Quality'
    # to position 0). Profiles with no `tracker_projects` create unassigned
    # issues, matching the pre-STA-959 default. This create-time default is
    # Linear-only — Jira's `--project KEY` is the team prefix, already
    # per-profile-overridable.
    tracker_projects:
      - 'Stardust Jams MVP'
      - 'Stardust Jams Quality'

    # Display name shown in profile picker
    display_name: 'Stardust Jams (iOS Music App)'

    # Optional emoji shown in the TUI ticket rail (left of the Claude status
    # icon) and in the new-session profile picker. Falls back to the top-level
    # `default_emoji` when omitted.
    emoji: '🎵'

    # Per-profile team prefix override (optional)
    # When set, issues created under this profile use this team prefix
    # instead of the global team_prefix. Does not affect bare-number
    # normalization (that always uses the global prefix).
    # team_prefix: JAM

    # Generic template variables injected into workspace context.
    # Keys become available as ${KEY} in templates.
    vars:
      IOS_APP_DIR: '_ios/stardust-jams'
      BUNDLE_ID: 'io.stardustlabs.stardust'
      SCHEME: 'stardust-jams'

    # VCS label for PRs/MRs (provider-agnostic, preferred)
    vcs:
      label: 'stardust_jams'
    # Legacy alias (still works): github: { label: 'stardust_jams' }

    # Links to open in browser (templated)
    links:
      - url: '${ISSUE_URL}'
        title: 'Issue'
      - url: '${PR_URL}'
        title: 'PR/MR'
        # Optional: only open if variable is non-empty
        if_set: 'PR_URL'

    # Applications to open
    apps:
      - name: 'Cursor'
        path: '${WORKTREE_PATH}'
      - name: 'Xcode'
        path: '${WORKTREE_PATH}/${IOS_APP_DIR}/${SCHEME}.xcodeproj'
        if_set: 'IOS_APP_DIR'
      - name: 'iTerm'
        # Custom command instead of just opening
        command: |
          osascript -e 'tell application "iTerm" to create window with default profile'

    # Commands to run during setup (in order)
    commands:
      - name: 'Generate Xcode project'
        run: 'cd ${WORKTREE_PATH}/${IOS_APP_DIR} && xcodegen generate'
        continue_on_error: false
      - name: 'Setup QA simulator'
        run: '${SCRIPT_DIR}/setup-qa-simulator.sh --worktree ${WORKTREE_PATH} --issue-key ${ISSUE_KEY} --ios-app-dir ${IOS_APP_DIR} --bundle-id ${BUNDLE_ID}'
        background: true # Run in background, don't wait
        # Optional: add `--pre-boot-hook <cmd>` to change the clone before its first
        # boot. The script runs `<cmd> --udid <udid> --bundle-id <id>` after the clone;
        # a failed hook is only a warning. For example, a hook can run simslim
        # (github.com/MobAI-App/simslim) to turn off background daemons.

  king-bee:
    keywords:
      - king
      - bee
      - hive
      - spelling
      - wordle
    display_name: 'King Bee (iOS Spelling Game)'
    vars:
      IOS_APP_DIR: '_ios/King Bee'
      BUNDLE_ID: 'com.cd17822.King-Bee'
      SCHEME: 'King Bee'
    github:
      label: 'the_hive'
    links:
      - url: 'https://linear.app/stardust-labs/issue/${ISSUE_KEY}'
        title: 'Linear Issue'
      - url: '${PR_URL}'
        title: 'GitHub PR'
        if_set: 'PR_URL'
    apps:
      - name: 'Cursor'
        path: '${WORKTREE_PATH}'
      - name: 'Xcode'
        path: '${WORKTREE_PATH}/${IOS_APP_DIR}/${SCHEME}.xcodeproj'
        if_set: 'IOS_APP_DIR'
    commands:
      - name: 'Generate Xcode project'
        run: 'cd "${WORKTREE_PATH}/${IOS_APP_DIR}" && xcodegen generate'
      - name: 'Setup QA simulator'
        run: '${SCRIPT_DIR}/setup-qa-simulator.sh --worktree ${WORKTREE_PATH} --issue-key ${ISSUE_KEY} --ios-app-dir "${IOS_APP_DIR}" --bundle-id ${BUNDLE_ID}'
        background: true

  backend:
    keywords:
      - backend
      - api
      - server
      - database
      - migration
    display_name: 'Backend Service'
    # No iOS configuration for backend-only work
    github:
      label: 'platform'
    links:
      - url: 'https://linear.app/stardust-labs/issue/${ISSUE_KEY}'
        title: 'Linear Issue'
      - url: '${PR_URL}'
        title: 'GitHub PR'
        if_set: 'PR_URL'
    apps:
      - name: 'Cursor'
        path: '${WORKTREE_PATH}'
    commands:
      - name: 'Sync dependencies'
        run: 'cd ${WORKTREE_PATH} && uv sync --all-groups'
        continue_on_error: true
```

## Template Variables

The following variables are available for use in templates:

| Variable              | Description                                   | Example                                                  |
| --------------------- | --------------------------------------------- | -------------------------------------------------------- |
| `${ISSUE_KEY}`        | Issue key                                     | `STA-361`                                                |
| `${ISSUE_NUMBER}`     | Numeric part of issue key                     | `361`                                                    |
| `${ISSUE_URL}`        | Full issue URL (tracker-specific)             | `https://linear.app/...` or `https://jira.../browse/...` |
| `${TITLE}`            | Issue title                                   | `Add dark mode`                                          |
| `${DESCRIPTION}`      | Issue description                             | (full text)                                              |
| `${WORKTREE_PATH}`    | Full path to worktree                         | `/Users/charlie/.worktrees/stardust-labs/STA-361`        |
| `${REPO_ROOT}`        | Git working tree pappardelle is running in    | `/Users/charlie/code/stardust-labs`                      |
| `${MAIN_REPO_ROOT}`   | Main checkout (differs only under a worktree) | `/Users/charlie/code/stardust-labs`                      |
| `${REPO_NAME}`        | Repository directory name                     | `stardust-labs`                                          |
| `${PR_URL}`           | GitHub PR URL (may be empty)                  | `https://github.com/...`                                 |
| `${MR_URL}`           | GitLab MR URL (may be empty)                  | `https://gitlab.com/.../merge_requests/1`                |
| `${SCRIPT_DIR}`       | Directory containing dow/idow scripts         | `/path/to/_dev/scripts/pappardelle/scripts`              |
| `${HOME}`             | User home directory                           | `/Users/charlie`                                         |
| `${VCS_LABEL}`        | VCS label from profile (provider-agnostic)    | `stardust_jams`                                          |
| `${GITHUB_LABEL}`     | Deprecated alias for `${VCS_LABEL}`           | `stardust_jams`                                          |
| `${TRACKER_PROVIDER}` | Issue tracker provider name                   | `linear`, `jira`, or `beads`                             |
| `${VCS_PROVIDER}`     | VCS host provider name                        | `github` or `gitlab`                                     |

Additionally, any keys defined in a profile's `vars` section become template variables. For example, `vars: { IOS_APP_DIR: "_ios/MyApp" }` makes `${IOS_APP_DIR}` available in all templates.

### Variable Expansion

Variables are expanded using `${VAR_NAME}` syntax. Environment variables are also available.

```yaml
# All of these work:
path: '${WORKTREE_PATH}'
path: '${HOME}/.worktrees/${REPO_NAME}/${ISSUE_KEY}'
run: "echo ${ISSUE_KEY} | tr '[:upper:]' '[:lower:]'"
```

### Conditional Fields

Use `if_set` to only include an item when a variable has a non-empty value:

```yaml
links:
  - url: '${PR_URL}'
    title: 'GitHub PR'
    if_set: 'PR_URL' # Only opens if PR_URL is not empty
```

`PR_URL`/`MR_URL` are the ones that actually need this. Provisioning only
_looks up_ an existing PR — it never opens one — so a freshly created workspace
has an empty `${PR_URL}` until the agent pushes its first real commit and opens
the PR itself. Anything consuming `${PR_URL}` (links, keybindings, hooks) must
either carry `if_set: 'PR_URL'` or branch on the empty case in shell.

## Profile Selection Logic

Profile selection uses two complementary strategies depending on the input type:

### Existing Issue Key (e.g., `STA-123` or `123`)

When the input is an existing issue key, the issue is fetched from the tracker and its **project** is used for matching:

1. **Project Matching**: The issue's project is checked against each profile's `tracker_projects` list (case-insensitive). On Linear the candidate is the project name (e.g., "The Hive Quality"); on Jira both the project's display name ("Pappardelle Testing") and its key ("KAN") are tried (STA-1649)
2. **Auto-selection**: If a profile matches, it's auto-selected
3. **Fallback**: If no project match is found, the default profile is used

### Description (e.g., `"add playlist shuffle feature"`)

When the input is a description (not an issue key):

1. **Keyword Matching**: Each word in the input is checked against all profile keywords
2. **Preselection**: The highest-scoring match is preselected in the TUI's profile picker
3. **Confirmation** (STA-1837): Enter moves focus to the picker, which lists _every_
   profile with the preselected one first; a second Enter accepts it, so
   Enter-Enter reproduces the old auto-select. Arrow keys (or `j`/`k`) pick any
   other profile without rewording the prompt, `/` filters the list by display
   name or profile key (Enter selects the highlighted match), and Esc returns
   to the prompt.
   Picking a profile also picks its [agent profile](#agent-profiles), and the
   choice is saved with the workspace, so reattaching later relaunches the same
   agent even if
   the issue title no longer matches the profile's keywords
4. **Project assignment** (Linear, STA-959): The new issue is created in the
   profile's `tracker_projects[0]` Linear project. Resolved at create-time via
   `linctl project list --json --include-completed` (case-insensitive name
   match). If the name doesn't resolve (typo, archived project), pappardelle
   warns and creates the issue unassigned — same as pre-STA-959 behavior.
   Profiles without `tracker_projects` always create unassigned issues.
5. **No Match**: The default profile is preselected; the picker still lists all of them
6. **Explicit Override**: A trailing `!` on a keyword (e.g. `music!`) forces that
   profile to the front of the picker

### Selection Flow

```
User input: "add playlist shuffle feature"

1. Tokenize: ["add", "playlist", "shuffle", "feature"]
2. Match against keywords:
   - stardust-jams: "playlist" matches! (score: 1)
   - king-bee: no matches (score: 0)
   - backend: no matches (score: 0)
3. Single winner → stardust-jams preselected in the picker
4. Enter accepts it (or arrow to another) → proceed with workspace setup

User input: "fix api bug"

1. Tokenize: ["fix", "api", "bug"]
2. Match against keywords:
   - stardust-jams: no matches
   - king-bee: no matches
   - backend: "api" matches! (score: 1)
3. Single winner → backend preselected in the picker
4. Enter accepts it (or arrow to another) → proceed with workspace setup

User input: "update homepage"

1. Tokenize: ["update", "homepage"]
2. Match against keywords: no matches
3. Picker opens with the default profile first, then the rest in config order:
   > Backend Service          (default)
     Stardust Jams
     King Bee
```

## Error Handling

### Missing Config File

```
Error: No .pappardelle.yml found for this repo.

Pappardelle requires a configuration file to operate.

Create .pappardelle.yml at: /path/to/repo/.pappardelle.yml
Or set machine-wide defaults in: ~/.pappardelle/.pappardelle.yml

See https://github.com/chardigio/pappardelle for the configuration schema.
```

### Invalid Config

```
Invalid .pappardelle.yml configuration:
  - profiles.stardust-jams.vars.BUNDLE_ID: must be a string
  - profiles.backend.commands[0].run: required string field
```

The headline names the broken file: `~/.pappardelle/.pappardelle.yml`, `.pappardelle.yml` or `.pappardelle.local.yml`. When the errors come from several files, or one that no single file explains, it reads `Invalid Pappardelle configuration:` and each error names its file where there is one, as in `.pappardelle.local.yml: agent_profiles.opus.model: must be a string`.

`pappardelle config check` prints these errors without starting anything. When one file can't be read or parsed, it still checks the others, and marks each error `(checked without <file>)`, since that file may settle it. It also lists the keys Pappardelle doesn't know. They don't make the config invalid, since Pappardelle ignores them, but they are usually misspelled: fix them.

A config that fails validation, fails to parse, has a layer whose top level isn't a map or can't be read is invalid, never treated as a missing one, so nothing falls back to the built-in defaults in its place:

- The TUI still starts, and the rail shows `<file> is invalid: …`, or `The config is invalid: …` when no single file is to blame, until the config loads. The exception is a layer that can't be read or parsed, or whose top level isn't a map, when no readable layer names `backend:` and `PAPPARDELLE_BACKEND` is unset: the broken file may be the one naming the backend, so the TUI and the verbs that need a backend exit 2 with `The backend is unknown: …` rather than start spaces on the wrong one. Fix the file, or set `PAPPARDELLE_BACKEND`, to get past it. An edit that breaks a file the TUI already loaded keeps the rail on the last config that loaded; one the TUI started on leaves keybindings, watchlists and rail settings off until the file loads. Either way, fixing the file brings everything back with no restart
- Spaces aren't created or opened: the new-space dialog shows the errors, `idow` and `pappardelle <prompt>` exit with them, and keybinding commands don't run
- A dead agent or companion session isn't restarted with the wrong command; the rail names the space
- Closing a space skips its `pre_workspace_deinit` commands and says so; when the config breaks while the TUI runs, `auto_remove_when_done` and watchlists wait until it loads
- Agents' MCP tools are off, and the server's instructions name the errors. An MCP server, the supervisor wake loop, its approval rules and message delivery that started on a good config keep the last config that loaded
- `pappardelle <verb> <number>` can't expand a bare number without `team_prefix`; a full issue key still works

### Profile Not Found

```
Error: Profile "nonexistent" not found.

Available profiles:
  - stardust-jams: Stardust Jams (iOS Music App)
  - king-bee: King Bee (iOS Spelling Game)
  - backend: Backend Service
```

## Implementation Components

### pappardelle/source/config.ts

New module for configuration handling:

```typescript
import YAML from 'js-yaml';
import fs from 'node:fs';
import path from 'node:path';
import {execSync} from 'node:child_process';

interface PappardelleConfig {
	version: number;
	default_profile: string;
	default_emoji?: string; // Fallback emoji for the ticket-rail prefix
	issue_tracker?: {
		provider: 'linear' | 'jira' | 'beads';
		base_url?: string; // Required for jira
		default_issue_type?: string; // Default issue type for new issues. Jira: "Task". Beads: "task".
	};
	vcs_host?: {
		provider: 'github' | 'gitlab';
		host?: string; // For self-hosted GitLab
	};
	post_workspace_init?: CommandConfig[]; // Commands to run after worktree creation (legacy: post_worktree_init)
	pre_workspace_deinit?: CommandConfig[]; // Commands to run before workspace deletion
	terminal?: {
		app?: string; // "auto" (default), "iTerm" or "Ghostty"
	};
	list_view?: {
		layout?: 'single_line' | 'two_line'; // TUI list row layout. Default: two_line for beads, single_line otherwise.
		primary?: 'key' | 'title'; // Which leads a two_line row in the status color. Default: key.
		group_by?: 'status'; // Group the rail by issue status. See "Status Groups".
		groups?: Array<{
			name: string;
			color: string;
			statuses?: string[];
			categories?: Array<'todo' | 'in_progress' | 'done'>;
		}>;
	};
	layout?: {
		rail_width?: number | string; // Starting pane widths: columns (30) or a percentage ("25%"). See "Pane Widths".
		claude_width?: number | string;
		companion_width?: number | string;
	};
	companion_command?: string; // Command run in the companion pane (default: gitui). Per-profile overridable. "" = plain shell.
	companion_splits?: CompanionSplit[]; // Panes started beside the companion, each framed. Per-profile overridable. See "Companion splits".
	ide_command?: string; // Command the `d` key runs to open an editor (default: cursor). Per-profile overridable. "" = disable `d`.
	initialization_command?: string; // Skill the agent runs on new sessions, without its prefix (e.g. "idow"). Agent-agnostic; replaces claude.initialization_command.
	agent_profiles?: Record<string, AgentProfileConfig>; // Named agent profiles for the agent pane. Built-in "claude" always exists.
	agent_profile?: string; // Default agent profile name for all profiles (default: "claude"). Per-profile overridable.
	approval_classifier?: {
		command?: string; // "claude", "agy", or an absolute path to one. Unset tries claude and falls back to agy on ENOENT.
		model?: string; // Model passed to the classifier CLI; requires command (defaults to "haiku" for claude, "gemini-4-hydrogen-low" for agy).
	};
	claude?: {
		initialization_command?: string; // DEPRECATED: use the top-level initialization_command
		dangerously_skip_permissions?: boolean; // Launch with --dangerously-skip-permissions (claude agents only)
		model?: string; // DEPRECATED: set model on an agent profile. Still the fallback for claude agent profiles without one.
		effort?: string; // DEPRECATED: set effort on an agent profile. Same fallback as model.
		extra_args?: string[]; // DEPRECATED: set args on an agent profile. Raw flags for claude agent profiles, after model/effort.
	};
	profiles: Record<string, Profile>;
}

interface AgentProfileConfig {
	command: string; // Base binary or command (required), e.g. "codex"
	args?: string; // Appended to every invocation (e.g. "--yolo")
	resume_args?: string; // Appended for the resume attempt; {session_id} is the recorded session. Built in for claude, codex and agy; others default to none.
	is_claude?: boolean; // Force/suppress claude treatment. Unset = basename of first token == "claude".
	model?: string; // Launch model, rendered through model_args. "" = no flag.
	effort?: string; // Reasoning effort, rendered through effort_args. "" = no flag.
	mode?: string; // Execution mode, rendered through mode_args. "" = no flag.
	model_args?: string; // Flag template containing {model}. Built in for claude, codex and agy.
	effort_args?: string; // Flag template containing {effort}. Built in for claude, codex and agy.
	mode_args?: string; // Flag template containing {mode}. Built in for agy ("--mode {mode}").
	prompt_args?: string; // Template with {prompt} once, for a CLI that won't take a bare prompt. Built in for agy ("-i {prompt}").
	skill_prefix?: string; // Goes before a skill name (initialization_command, the sous-chef launch prompt, send_skill). "$" for codex, "/" otherwise.
	env?: Record<string, string>; // Variables set on the agent's tmux session. Strings only, no PAPPARDELLE_ names. Merged per variable across layers.
}

interface Profile {
	keywords: string[];
	tracker_projects?: string[]; // Issue tracker projects. Used for project-based matching when fetching an existing issue — Linear project names; Jira project names or keys (STA-1649) — and `tracker_projects[0]` is used as the default Linear project for issues created under this profile (STA-959).
	display_name: string;
	emoji?: string; // Shown in the TUI ticket rail to the left of the Claude status icon
	team_prefix?: string; // Override global team_prefix for issue creation
	jira?: {
		issue_type?: string; // Override the Jira issue type used when creating issues under this profile (e.g. "Feature", "Bug"). Falls back to issue_tracker.default_issue_type, then "Task".
	};
	agent_profile?: string; // Agent profile to run in this profile's agent pane. "" = clear an inherited reference back to claude.
	initialization_command?: string; // Override the global init command for this profile (agent-agnostic)
	claude?: {
		initialization_command?: string; // DEPRECATED: use the profile-level initialization_command
		model?: string; // DEPRECATED: select an agent profile that sets model. Still overrides the global claude.model fallback.
		effort?: string; // DEPRECATED: select an agent profile that sets effort.
		extra_args?: string[]; // DEPRECATED: select an agent profile that sets args. Replaces the global claude.extra_args; [] clears it.
	};
	companion_command?: string; // Override the top-level companion-pane command for this profile (e.g. a dev server). "" = plain shell.
	companion_splits?: CompanionSplit[]; // Replaces the top-level companion_splits for this profile.
	ide_command?: string; // Override the top-level `d`-key editor command for this profile. "" = disable `d` for this profile.
	vars?: Record<string, string>; // Generic template variables
	vcs?: {
		label: string; // Provider-agnostic VCS label for PRs/MRs
	};
	github?: {
		label: string; // Legacy alias, still supported
	};
	links?: LinkConfig[];
	apps?: AppConfig[];
	post_workspace_init?: CommandConfig[]; // Profile-specific post-workspace-init commands (legacy: post_worktree_init)
	pre_workspace_deinit?: CommandConfig[]; // Profile-specific pre-workspace-deinit commands
	commands?: CommandConfig[];
}

// Load config from git root
function loadConfig(): PappardelleConfig {
	const repoRoot = execSync('git rev-parse --show-toplevel', {
		encoding: 'utf-8',
	}).trim();
	const configPath = path.join(repoRoot, '.pappardelle.yml');

	if (!fs.existsSync(configPath)) {
		throw new ConfigNotFoundError(repoRoot);
	}

	const content = fs.readFileSync(configPath, 'utf-8');
	const config = YAML.load(content) as PappardelleConfig;

	validateConfig(config);
	return config;
}

// Template variable expansion
function expandTemplate(
	template: string,
	vars: Record<string, string>,
): string {
	return template.replace(/\$\{(\w+)\}/g, (match, varName) => {
		return vars[varName] ?? process.env[varName] ?? match;
	});
}

// Profile selection based on keywords
function selectProfile(
	config: PappardelleConfig,
	input: string,
): {profile: Profile; profileName: string} | null {
	const words = input.toLowerCase().split(/\s+/);
	const matches: Array<{name: string; score: number}> = [];

	for (const [name, profile] of Object.entries(config.profiles)) {
		const score = profile.keywords.filter(kw =>
			words.some(w => w.includes(kw.toLowerCase())),
		).length;

		if (score > 0) {
			matches.push({name, score});
		}
	}

	// Sort by score descending
	matches.sort((a, b) => b.score - a.score);

	if (matches.length === 1) {
		return {
			profile: config.profiles[matches[0].name]!,
			profileName: matches[0].name,
		};
	}

	return null; // Multiple or no matches - need user input
}
```

### dow/idow Script Updates

The bash scripts will be updated to:

1. Read `.pappardelle.yml` using `yq` (YAML processor for bash)
2. Implement keyword matching logic
3. Prompt for profile selection when needed
4. Extract profile values for use in workspace setup

```bash
# Load config
CONFIG_PATH="$(git rev-parse --show-toplevel)/.pappardelle.yml"

# Select profile based on input
select_profile() {
    local input="$1"
    # ... keyword matching logic ...
}

# Get profile value
get_profile_value() {
    local profile="$1"
    local path="$2"
    yq -r ".profiles.$profile.$path // empty" "$CONFIG_PATH"
}
```

## Migration Guide

### From Current System

1. Create `.pappardelle.yml` at repository root (see example above)
2. Update dow/idow scripts (automatic with this PR)
3. Test with: `dow "test stardust jams feature"` (should auto-select profile)

### Existing Workspaces

Existing worktrees and workspaces continue to work. The config is only used when creating new workspaces.

## Provider Configuration

### Issue Tracker Providers

Pappardelle supports multiple issue tracker backends. Configure with the top-level `issue_tracker` field.

| Provider | CLI Tool | Default |
| -------- | -------- | ------- |
| `linear` | `linctl` | Yes     |
| `jira`   | `acli`   | No      |
| `beads`  | `bd`     | No      |

**Linear** (default — no config needed):

```yaml
# These are equivalent:
issue_tracker:
  provider: linear
# Or simply omit the field entirely
```

**Jira** (requires `base_url`):

```yaml
issue_tracker:
  provider: jira
  base_url: https://mycompany.atlassian.net
  # Optional. Issue type used when creating new issues. Defaults to "Task".
  # Set this if your Jira project doesn't allow "Task" (e.g. your project's
  # allowed types are "Feature, Epic, Bug, ..."). Can be overridden per
  # profile via `profiles.<name>.jira.issue_type`.
  default_issue_type: Task
```

**Per-profile Jira issue type override.** When you have multiple profiles
each pointing at a different Jira project, set `jira.issue_type` on the
profile to override the global default. Resolution order:
`profiles.<name>.jira.issue_type` → `issue_tracker.default_issue_type` → `"Task"`.

```yaml
profiles:
  data-analytics:
    team_prefix: DA
    jira:
      issue_type: Feature # DA project doesn't accept "Task"
```

**Beads** ([beads](https://github.com/gastownhall/beads) — local, git-native
issue tracking through the `bd` CLI).

```yaml
issue_tracker:
  provider: beads

team_prefix: myproj
```

`default_issue_type` accepts `task`, `bug`, `feature`, `epic`, `chore` and
`decision`, and defaults to `task`.

All `bd` commands run from the main repository root, so every worktree reads
and writes the one canonical database rather than whatever copy its branch
carries.

### VCS Host Providers

Configure with the top-level `vcs_host` field.

| Provider | CLI Tool | Default |
| -------- | -------- | ------- |
| `github` | `gh`     | Yes     |
| `gitlab` | `glab`   | No      |

**GitHub** (default — no config needed):

```yaml
vcs_host:
  provider: github
```

**GitLab** (optionally specify self-hosted instance):

```yaml
vcs_host:
  provider: gitlab
  host: gitlab.mycompany.com # Optional, defaults to gitlab.com
```

The GitHub and GitLab status rails discover the workspace repo and nested Git checkouts
(including `src/<repo>`) up to three directory levels below the workspace. It
uses each checkout's `origin` project and current branch, so branch names do not
have to match the issue key. Only remotes on the selected host are queried:
the configured GitLab host, or `GH_HOST` (default `github.com`) for GitHub.
Symlinks, hidden directories, dependency/build directories, and detached checkouts
are skipped.

Matching open PRs/MRs are fetched in one batched request using each checkout's exact
branch. The rail sums unresolved discussions, flags any merge conflict, and combines
pipeline states across the repos. If a repo lookup fails, the workspace keeps its
previous status until a complete result is available. Polling starts when workspaces
load, then repeats every 60 seconds. GitLab additionally caches results per project
and branch for 60 seconds and fetches additional discussion pages when needed.
GitHub follows PRs associated with the branch in `origin`, including PRs from a fork
to its upstream repository.

### Backwards Compatibility

Omitting `issue_tracker` and `vcs_host` defaults to Linear + GitHub. Existing configs that don't specify these fields continue to work unchanged.

The `github.label` field in profiles is still supported as a legacy alias for `vcs.label`. If both are present, `vcs.label` takes precedence.

### Example: Jira + GitLab Configuration

```yaml
version: 1

issue_tracker:
  provider: jira
  base_url: https://mycompany.atlassian.net

vcs_host:
  provider: gitlab
  host: gitlab.mycompany.com

default_profile: backend

profiles:
  backend:
    keywords:
      - backend
      - api
      - server
    display_name: 'Backend Service'
    vcs:
      label: 'backend'
    links:
      - url: '${ISSUE_URL}'
        title: 'Jira Issue'
      - url: '${MR_URL}'
        title: 'GitLab MR'
        if_set: 'MR_URL'
    apps:
      - name: 'Cursor'
        path: '${WORKTREE_PATH}'
    commands:
      - name: 'Install dependencies'
        run: 'cd ${WORKTREE_PATH} && npm install'
```

### CLI Tool Requirements

| Provider | Tool     | Install                                                                                |
| -------- | -------- | -------------------------------------------------------------------------------------- |
| Linear   | `linctl` | `brew tap raegislabs/linctl && brew install linctl`                                    |
| Jira     | `acli`   | See [Atlassian CLI docs](https://developer.atlassian.com/cloud/jira/platform/rest/v3/) |
| Beads    | `bd`     | See [beads install docs](https://github.com/gastownhall/beads)                         |
| GitHub   | `gh`     | `brew install gh`                                                                      |
| GitLab   | `glab`   | `brew install glab`                                                                    |

## Agent profiles

An agent profile is a named launch definition for the agent pane (the pane that runs Claude Code by default): the command, its args and resume args, the model, reasoning effort and execution mode, and whether it gets Claude treatment. The `agent_profiles` section defines them, and `agent_profile` — settable globally and per workspace profile — selects one by name. This is what lets a profile run the OpenAI Codex CLI, the Antigravity CLI (`agy`) or any other CLI instead of Claude.

Claude, Codex and agy are built in: a profile for one of them needs only `command`, `model`, `effort` and `mode`. Pappardelle supplies the rest from `scripts/builtin-agents.json`, keyed by the command's basename, and any field the profile sets wins:

| Agent    | `model_args`      | `effort_args`                        | `mode_args`     | `prompt_args` | `resume_args`                 | `skill_prefix` |
| -------- | ----------------- | ------------------------------------ | --------------- | ------------- | ----------------------------- | -------------- |
| `claude` | `--model {model}` | `--effort {effort}`                  | —               | bare prompt   | `--resume {session_id}`       | `/`            |
| `codex`  | `-m {model}`      | `-c model_reasoning_effort={effort}` | —               | bare prompt   | `resume {session_id}`         | `$`            |
| `agy`    | `--model {model}` | `--effort {effort}`                  | `--mode {mode}` | `-i {prompt}` | `--conversation {session_id}` | `/`            |

The claude entry follows Claude gating (below) rather than the basename. A wrapper around codex or agy (`codex-local`, `env FOO=1 agy`) doesn't match an entry, so it sets these fields itself.

agy's model ids can already name an effort (`gemini-4-hydrogen-medium`, ending in `-low`, `-medium`, `-high`, `-xhigh` or `-max`). Combining an effort-suffixed agy model id with `effort` causes agy to warn and silently switch to another model, so config validation rejects that combination. To set `effort` on an agy profile, use the base model name (`model: gemini-4-hydrogen`, `effort: high`).

Agent profiles are separate from the workspace `profiles` section: a workspace profile picks the agent profile its spaces run with `agent_profile:`.

```yaml
agent_profiles:
  codex:
    command: codex # Base binary (required)
    args: --yolo # Appended to every invocation (optional)
    model: gpt-5.5 # Optional
    effort: high # Optional
  argon:
    command: agy
    model: gemini-4-argon-medium
  claude-local:
    command: claude-local # A wrapper/alias around claude
    is_claude: true # Force claude treatment despite the name (optional)
  opus:
    command: claude
    model: opus
    effort: max
  aider:
    command: aider
    model: sonnet
    model_args: --model {model} # Required before an unknown CLI can take a model

# Global default (optional, default: claude)
agent_profile: codex

profiles:
  codex-experiments:
    agent_profile: codex # Per-profile reference (wins over the global `agent_profile`)
  deep-work:
    agent_profile: opus
```

| Field          | Type      | Default  | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| -------------- | --------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `command`      | `string`  | —        | Base binary or command, e.g. `codex` or `/usr/local/bin/claude`. Required.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `args`         | `string`  | `""`     | Free-form flag string appended to every invocation (launch and resume). Codex's `--yolo` goes here — the skip-permissions pattern for non-claude agents.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `resume_args`  | `string`  | built in | Appended for the resume attempt of the resume-then-launch chain. `{session_id}` is replaced with the workspace's recorded session id (see [Session resume](#session-resume)); with none recorded, claude falls back to `--continue` and other agents launch fresh. Built in for claude, codex and agy (see the table above); other agents default to none (launch directly). An explicit `''` also means "launch directly". Skipped when `idow` starts a new issue, and when it recreates a missing worktree for args with no `{session_id}` (claude keeps them, since its `--continue` follows the directory).                                                                                                                                                                                                                                                                                                                             |
| `is_claude`    | `boolean` | derived  | Force or suppress claude treatment (see below). Unset ⇒ basename of the command's first token == `claude`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `model`        | `string`  | —        | Model to launch with, substituted into `model_args`. Not validated against known names, so a typo surfaces when the CLI rejects it. `''` passes no flag.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `effort`       | `string`  | —        | Reasoning effort to launch with, substituted into `effort_args`. `''` passes no flag.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `mode`         | `string`  | —        | Execution mode to launch with, substituted into `mode_args`. For `agy`, accepts `accept-edits`, `auto`, or `plan` (leaving it unset uses agy's global `settings.json`, and `''` clears an inherited value so no `--mode` flag is passed).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `model_args`   | `string`  | built in | Flag template containing `{model}`. Built in for claude, codex and agy; any other CLI needs it before `model` can be set. `''` clears an inherited template while `model` is unset.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `effort_args`  | `string`  | built in | Flag template containing `{effort}`. Built in for claude, codex and agy. `''` clears an inherited template while `effort` is unset.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `mode_args`    | `string`  | built in | Flag template containing `{mode}`. Built in for agy (`--mode {mode}`); any other CLI needs it before `mode` can be set. `''` clears an inherited template while `mode` is unset.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `prompt_args`  | `string`  | built in | How the launch prompt reaches the CLI, with `{prompt}` standing in for it exactly once. Built in for agy (`-i {prompt}`), which refuses a bare prompt; any other agent gets the prompt as its last bare argument. Applies to the prompt `idow` launches with and the sous-chef launch prompt; a relaunch with no prompt leaves it out.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `skill_prefix` | `string`  | built in | What goes before a skill name: the `initialization_command` at launch, the sous-chef launch prompt, and `send_skill` keybindings. Built in: `$` for codex (codex runs skills as `$name` and keeps `/` for its own commands), `/` for anything else.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `env`          | `map`     | `{}`     | Environment variables for the agent, e.g. `{CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: '1'}`. Set on the agent's tmux session when it is created, so they reach the resume attempt and the fresh launch alike, plus the shell left in the pane after the agent exits; the companion doesn't get them. Values must be strings (quote `'1'`), names must be valid variable names, and `PAPPARDELLE_` names are rejected since Pappardelle sets those. Layers merge it per variable, so a repo file can add or override one without repeating the rest. A change reaches a running space only once its session is recreated. Not for secrets: values are visible in tmux's environment and the `tmux new-session` argv. Values travel as `tmux new-session` arguments, which tmux caps at about 16KB in total, so keep them short. Adding env to `claude` means defining `agent_profiles.claude`, which needs `command: claude` like any other entry. |

**Semantics:**

- In the new-session profile picker, `a` on a profile opens a tmux popup to pick a different agent profile for the space (`idow --agent-profile <name>`). The space keeps it: later relaunches use it and resume its conversation until another agent profile is picked. The `profile's agent` row at the top of the popup takes the pick back. From the command line it is `pappardelle --agent-profile <name> <issue-key or prompt>` (the sous-chef's `space_open` has the same `agent_profile` option), and `pappardelle agent-profile list` prints the names it takes.
- `agent_profile:` is a **string reference** into the `agent_profiles:` map — no inline definitions. A built-in `claude` agent profile (command `claude`) always exists; defining `agent_profiles.claude` shadows it.
- Resolution: workspace profile `agent_profile` → top-level `agent_profile` → `claude`. An explicit `agent_profile: ''` at the profile level clears an inherited reference back to claude.
- Two kinds of space resolve another name first when it is set: the main space in sous-chef mode launches on [`sous_chef.agent_profile`](#sous-chef-mode), and a station chef on [`station_chef.agent_profile`](#station-chefs).
- An existing space relaunches on the agent profile it last ran, not the one config names now, so switching `agent_profile` doesn't strand a space's conversation. Only new spaces, and the main space, follow the config; pick an agent profile explicitly to move an existing space. idow says so when the two differ, and warns when the last-run agent profile is no longer defined, in which case the configured one launches.
- Referencing an undefined agent profile is a validation error, as is an `agent_profiles` entry without a `command`. `idow` fails the same way on an undefined name.
- `model`, `effort` and `mode` reach the CLI through their templates, placed after `args` and before the resume args, so codex's `resume` subcommand still follows every flag. Values that aren't a bare token are single-quoted for the shell (`'claude-opus-5[1m]'`). Setting `model`, `effort` or `mode` on a CLI with no template, or a template without its placeholder, is a validation error in the TUI and an error in `idow`.
- `env` is per agent profile, so the sous-chef, which launches with `sous_chef.agent_profile` (or the top-level `agent_profile`), gets it only if that profile sets it. To give spaces a variable the sous-chef shouldn't have (Claude Code's `CLAUDE_CODE_EXPERIMENTAL_CODE_MODE`, say), put it on the agent profiles workspace profiles select and leave the sous-chef's without it. `env:` replaces `command: env X=1 claude`, which also loses claude gating without `is_claude: true`
- Claude agent profiles that set no `model` or `effort` of their own fall back to the deprecated `claude.model` / `claude.effort` (see [Claude Configuration](#claude-configuration)); other CLIs never read those

**Claude gating.** Several behaviors Pappardelle injects are Claude Code features, not generic agent features: the `~/.claude.json` pre-trust write, the `--name`/`--dangerously-skip-permissions` flags, the `--model`/`--effort` templates, and the `--resume {session_id}` default. Whether an agent gets them is decided by the agent profile's explicit `is_claude` when set, else by whether the basename of the command's first token equals `claude`:

- `command: claude` and `command: /usr/local/bin/claude` both gate as claude — a pinned install path keeps full behavior
- Wrappers with other names (`claude-local`, `my-claude-wrapper`) don't auto-detect — they opt in with `is_claude: true`. Without it they're generic agents: the `claude:` block silently no-ops for them, and `model`/`effort` need templates.
- `is_claude: false` works in reverse: a binary that happens to be named `claude` can opt out of the injections
- Not gated: `initialization_command` (the launch prompt — every agent gets it, through `prompt_args` where set) and the companion pane
- `agy` profiles also pre-trust each worktree in `~/.gemini/antigravity-cli/settings.json` (`trustedWorkspaces`) on launch so agy does not stop on a folder-trust dialog. When the profile's `env` or `command` sets `HOME`, the file is the one in that home

**Sessions and status.** The agent pane's tmux sessions are named `agent-{repo}-{key}` (renamed from the old `claude-{repo}-{key}`; live legacy sessions are automatically renamed in place at startup and on attach). The profile a space was created or last picked with is persisted. When the TUI recreates a dead session, or `idow` reopens an existing space without `--profile`, it resolves the agent profile (and model/effort/mode/companion) from that profile. Spaces that predate profile persistence fall back to issue-title keyword matching in the TUI and to `default_profile` in `idow`. Claude Code reports rail status through its hooks, and Codex, OpenCode, Pi and agy report natively via OSC 7501 program status (Pappardelle sets `PI_PROGRAM_STATUS=1` and `AGY_CLI_OSC7501=on` on agent sessions automatically). Other CLIs without OSC 7501 show an `unknown` status icon.

Example codex and agy launches, given the config above and issue STA-123:

```
codex --yolo -m gpt-5.5 -c model_reasoning_effort=high resume <recorded id> || <clear-error> || codex --yolo -m gpt-5.5 -c model_reasoning_effort=high '$idow STA-123'
agy --model gemini-4-argon-medium --conversation <recorded id> || <clear-error> || agy --model gemini-4-argon-medium -i '/idow STA-123'
```

`idow`'s resume mode, and a TUI relaunch, pass no prompt: when the resume attempt fails or there is nothing to resume, the agent starts idle.

### Session resume

Relaunching a workspace's agent (the TUI recreating a dead session, `idow` reopening a space) resumes the workspace's own conversation by id. "Most recent" resume flags aren't safe for this: codex's `resume --last` picks the newest codex session from any directory, so it would pull another workspace's conversation in.

- The agent's hooks record its session id in the [state database](#state-database), under its agent profile's name with the pid and start time of the agent process, on `SessionStart` and `UserPromptSubmit`. A new conversation in the pane (Claude's `/clear`, say) replaces that agent profile's id. While that process runs (the same pid with the same start time, since pids get reused), no other agent can replace it; a relaunch can.
- The relaunch uses the space's last-run agent profile, so a config that has since switched agents still reopens the conversation (see Agent profiles above). The main space follows its configured one.
- `{session_id}` in `resume_args` is replaced with the id recorded under the launching agent profile. With nothing recorded, claude falls back to `--continue`, which only looks in the workspace's directory, so spaces from before id recording keep their conversation. Other agents skip the resume attempt and launch fresh.
- Claude records through the `update-status.py` hook Pappardelle already installs. Codex records through `record-agent-session.py`, which `pappardelle plugin install` adds to `~/.codex/hooks.json`. Codex asks to trust a new hook on its next launch; until it's trusted, codex spaces launch fresh.
- agy records through the same `record-agent-session.py`, which the plugin registers for agy as the named hook `pappardelle-session` (see [`hooks.json`](plugins/pappardelle/hooks.json)), on `SessionStart` and `PreInvocation`. A new conversation in the pane (`/clear`) updates the recorded id so a relaunch opens the new conversation, while another agy process cannot overwrite a live owner's id (if an agy subagent fires `PreInvocation` from the same pid, its id may replace the recorded one until the next top-level turn)
- Any agent with Claude Code-style hooks (a JSON payload on stdin carrying `session_id`) can use `record-agent-session.py` the same way
- Agents started from inside the agent (Claude running codex for a review, `claude -p` in a script) inherit the pane's environment, so the hook only records the agent that is the pane's top-level process, and only when it is the same kind as the agent profile: Claude's hook records for a claude agent profile, `record-agent-session.py` for any other. The agent profile's `command` can be a wrapper (`claude-local`, `env FOO=1 codex`). Claude started by hand in a non-claude pane, or the reverse, isn't recorded. Two non-claude agents look the same to the hook: agy run by hand in a pane whose codex has exited saves its id under the codex profile, and the relaunch falls back to a fresh codex.
- codex 0.159+ runs hooks in its shared app-server daemon, outside the pane. For those the hook finds the agent session whose directory holds the hook's `cwd` and records into that space, when its agent profile isn't a claude one. A new conversation in the pane (`/new`, `/clear`, `/fork` or `/resume`) replaces the id at its first prompt, unless another codex runs in the space's directory, such as one started by hand in the companion pane: the hook can't tell which of the two it is for, so the recorded id stays. A partner agent's codex doesn't count when it runs in-process. Until that first prompt, a relaunch opens the conversation before it, and after `/fork` or `/resume` a space message goes there too. A `/side` chat is never recorded. The hook only tells claude apart from other agents: a codex run by hand in an agy space's companion pane, before the agy has recorded, saves its id under the agy profile, and the relaunch then opens a new agy conversation
- `idow` deletes the recorded sessions and the last-run agent profile when it starts a new issue, since they belonged to an earlier workspace with the same key. Recreating the worktree of an existing issue keeps them

## Claude Configuration

The `claude` section configures Claude-specific launch flags. It can be set globally and/or per-profile, and applies only when the workspace's agent profile gates as claude (see Agent profiles above).

```yaml
# Global (applies to all profiles unless overridden)
claude:
  dangerously_skip_permissions: true # Optional, default: false

# Agent-agnostic initial prompt (top-level and/or per-profile)
initialization_command: idow

profiles:
  stardust-jams:
    initialization_command: do-stardust
```

| Field                          | Type       | Default | Description                                                                                                                                                                                                                                   |
| ------------------------------ | ---------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `initialization_command`       | `string`   | `""`    | Top-level / profile-level (not inside `claude:`). Skill the agent runs when opening a new session, named without its prefix, like `idow`. When empty, the agent opens with just the issue key; a profile's `''` clears the top-level command. |
| `dangerously_skip_permissions` | `boolean`  | `false` | When `true`, Claude is launched with `--dangerously-skip-permissions`. This bypasses all permission prompts. Only enable in trusted repositories.                                                                                             |
| `model`                        | `string`   | `""`    | Deprecated: set `model` on an agent profile. Still the fallback for claude agent profiles that set no model of their own.                                                                                                                     |
| `effort`                       | `string`   | `""`    | Deprecated: set `effort` on an agent profile. Same fallback as `model`.                                                                                                                                                                       |
| `extra_args`                   | `string[]` | `[]`    | Deprecated: set `args` on an agent profile. Raw flags for claude agent profiles, each shell-quoted as one argument, placed after the model/effort flags. A profile list replaces the global list; `[]` on a profile clears it.                |

The initialization command is combined with the agent profile's `skill_prefix` and the issue key: `<prefix><command> <issue-key>` (e.g., `/idow STA-481` for claude, `$idow STA-481` for codex). A value that still starts with `/` is the old form: the TUI warns and offers to rewrite it, and `idow` refuses to launch until it is rewritten. It applies to every agent, which is why it lives outside the `claude:` block. The old `claude.initialization_command` spelling is deprecated but still accepted (with a warning naming the file to edit); setting both spellings at the same level _in the same file_ is a validation error. Across config layers, each file's old spelling is read as the new key before the layers merge, so the more specific layer wins whichever spelling it uses: a project still on the old spelling overrides a home config that has migrated, and neither conflicts with the other.

**Per-profile overrides**: When a profile defines `initialization_command`, it takes precedence over the global value. This allows different profiles to use different initialization skills (e.g., `do-stardust` for profiles that use a TODO.md checklist workflow).

**Model and effort** moved to agent profiles (see [Agent profiles](#agent-profiles)), where they work for any CLI. `claude.model` and `claude.effort` still work, with a warning naming the file to edit, as the fallback for claude agent profiles that set no `model`/`effort` of their own. The fallback keeps its old layering: a profile's `claude.model` wins over the top-level one, and an explicit `''` at the profile level clears the inherited value.

To migrate, move the values onto the agent profile a workspace profile selects:

```yaml
# Before
claude:
  model: opus
profiles:
  docs:
    claude:
      model: sonnet

# After
agent_profiles:
  claude:
    command: claude
    model: opus
  claude-sonnet:
    command: claude
    model: sonnet
profiles:
  docs:
    agent_profile: claude-sonnet
```

Pappardelle offers to do this for you when it starts on an old-format config. It rewrites every file that still has `claude.model`, `claude.effort`, `claude.extra_args`, `claude.initialization_command` an `initialization_command` starting with `/`, or an agy agent profile whose `model_args` or `effort_args` ends with `-i` (the home, repo and local files), keeping comments, and only when the rewritten config launches every profile exactly as before. The `-i` goes, since agy's built-in `prompt_args` passes the prompt now. While it rewrites, it also removes agent profile fields that only repeat a built-in default (see [Agent profiles](#agent-profiles)), such as a codex `resume_args: resume {session_id}`; those alone never prompt a rewrite. Otherwise it says why and offers to open Claude with a prompt describing the change. Declining leaves the files and their warnings alone until the next start. Two things to know before accepting:

- Each file's agent profiles take the values they launch with today, and some of those may come from your home config, so the repo `.pappardelle.yml` can pick up personal settings. Check the diff before committing it
- The home config is shared by every repo. Once it is rewritten, a repo still on the old format stops using its own `claude.model` / `claude.effort` wherever the home config's agent profile sets them, and that repo's own rewrite can't bring them back. Rewrite those repos first, or move their values by hand

**Extra args** (`claude.extra_args`) take any `claude` flag that has no field of its own. They are deprecated like `model` and `effort`, since an agent profile's `args` does the same job, but they keep working for claude agent profiles. They come last on the command line, after the flags rendered from `model` and `effort`, so an extra arg that repeats `--model` or `--effort` wins. The startup rewrite won't touch such a config; when moving it by hand, keep the extra arg's value. An agent profile's own `args` don't replace them, so a profile that restricts tools keeps its limits whichever claude agent profile it runs. The main use is a profile that runs with no human watching and must have fewer tools, like the run-robodogfood profile in this repo:

```yaml
profiles:
  run-robodogfood:
    claude:
      extra_args:
        - --strict-mcp-config # load no MCP servers (also removes claude.ai connectors and plugin servers)
        - --no-chrome # Claude in Chrome is not an MCP server, so it needs its own flag
        - --tools
        - Bash,Read,Write,Edit,Glob,Grep,Agent,Skill,Monitor
```

When the TUI creates a space's session again (after a crash, or after the agent exits), it uses the profile that `idow` saved for the space in the [state database](#state-database). `pappardelle space get KEY --field profile` prints it. Only a space with no saved profile (or a saved name that no profile has now) falls back to the issue title's keywords. So still give a restricted profile a keyword that its issue titles always contain, and put it above any profile that shares a keyword with it, because file order wins a tie. The same order applies to `agent_profile` and `companion_command`.

Omitting `model`, `effort` and `extra_args` everywhere leaves the launch command byte-identical to a config that predates them; nothing is passed to the CLI unless you ask for it.

## Issue Watchlist

The `issue_watchlist` section enables automatic workspace creation for issues assigned to you. Pappardelle polls the issue tracker every 30 seconds and spawns workspaces for matching issues that don't already have one.

```yaml
issue_watchlist:
  assignee: me # 'me' auto-detects from CLI, or use explicit username/email
  statuses:
    - To Do
    - In Progress
    - In Review
  labels: # Optional: only watch issues with any of these labels
    - pappardelle
    - platform
  key_prefixes: # Optional: only watch these issue-key prefixes (e.g. STA-*, not WAB-*)
    - STA
  max_workspaces: 5 # Optional: most workspaces this watchlist keeps open at once
```

| Field            | Type       | Required | Description                                                                                                                                                                                                                                                                                                                                                                        |
| ---------------- | ---------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `assignee`       | `string`   | No       | The issue tracker username/email to match. Use `me` for auto-detection via the CLI tool (linctl/acli). Omit to match all assignees.                                                                                                                                                                                                                                                |
| `statuses`       | `string[]` | Yes      | Non-empty list of issue status names to watch. Only issues with one of these statuses will trigger workspace creation.                                                                                                                                                                                                                                                             |
| `labels`         | `string[]` | No       | When set, only issues with at least one matching label are watched. Matching is case-insensitive. Omit to watch all matching issues regardless of labels.                                                                                                                                                                                                                          |
| `key_prefixes`   | `string[]` | No       | When set, only issues whose key prefix (the part before the first `-`, e.g. `STA` in `STA-123`) is in the list are watched. Useful when one tracker account spans multiple workspaces — watch `STA-*` but not `WAB-*`. Case-insensitive. Omit (or use `[]`) to watch every prefix.                                                                                                 |
| `max_workspaces` | `integer`  | No       | Most workspaces this watchlist may have open at once, counting the ones it spawned that are still open or still spawning. Closing a workspace frees its slot; an issue changing status does not. When more new issues match than there are free slots, the oldest issues (by creation date) spawn first and the rest wait for a later poll. Must be at least 1. Omit for no limit. |

**How it works:**

1. Pappardelle polls the issue tracker every 30 seconds using the configured statuses (and optionally assignee)
2. For Linear: calls `linctl issue list --state <status>` per status (adds `--assignee <user>` when configured)
3. For Jira: uses JQL `status IN ("To Do", "In Progress") ORDER BY created DESC`, then reverses the page so results run oldest first (adds `assignee = currentUser()` when configured)
4. If `key_prefixes` is configured, results are filtered client-side to only issues whose key prefix is in the allowlist
5. If `labels` is configured, results are filtered client-side to only include issues with at least one matching label
6. New issues (not already in the space list) are auto-spawned as full workspaces via `idow`. In [sous-chef mode](#sous-chef-mode) an epic among them launches as a station chef, as it does when opened by hand
7. If `max_workspaces` is set, only as many new issues as there are free slots are spawned, oldest first. Slots are recorded in the [state database](#state-database), so the cap holds across restarts and across several Pappardelle instances on the same repo. Workspaces opened before `max_workspaces` was set, or opened by hand, don't count
8. Each issue is only spawned once per Pappardelle session (tracked in memory)

**Note:** The `assignee: me` value uses `currentUser()` in Jira JQL and `me` in linctl, both of which resolve to the authenticated user automatically. When `assignee` is omitted, issues from all assignees matching the configured statuses will be watched.

### Per-profile watchlists

A profile may declare its own `issue_watchlist` with the **same shape** as the top-level one. Profile watchlists are polled _in addition_ to the top-level one (additive, never a replacement) — so you can watch one set of statuses everywhere and a different, bespoke status for a single project:

```yaml
issue_watchlist: # watches "To Do" across every project
  assignee: me
  statuses:
    - To Do
  labels:
    - pappardelle

profiles:
  chaz:
    display_name: Charlie Personal
    team_prefix: CHAZ
    tracker_projects:
      - CHAZ
    issue_watchlist: # ALSO watch a project-specific status, scoped to CHAZ-*
      assignee: me
      statuses:
        - For Pappardelle
```

**Auto-scoping to the profile's team:** when a profile watchlist omits `key_prefixes`, pappardelle injects the profile's effective `team_prefix` (the profile's own, else the global `team_prefix`) as the sole key-prefix filter, so the watchlist only pulls in that team's issues. An explicit `key_prefixes` on the profile watchlist always wins, and if no `team_prefix` is configured anywhere the watchlist stays unscoped (matches every prefix, exactly like the top-level one). The top-level watchlist is **never** auto-scoped — it's the "watch every project" catch-all.

**Separate caps:** each watchlist enforces its own `max_workspaces`. A profile watchlist's workspaces don't count against the top-level cap, or the other way round. When the top-level watchlist is at its cap, an issue it defers can still be spawned by a profile watchlist that also matches it.

**Spawned profile:** workspaces created by a profile watchlist are forced to that profile (`idow --profile <name>`), so they run the right profile-specific setup and show its rail emoji immediately. (The top-level watchlist passes no profile, so `idow` resolves it from the issue's tracker project — unchanged from before.)

**Off-by-default:** when no profile defines `issue_watchlist`, behavior is byte-identical to a single top-level watchlist — see the `getResolvedWatchlists` regression tests in `source/config.test.ts`.

## Auto-Remove When Done

The top-level `auto_remove_when_done` flag tells pappardelle to remove a space from the ticket rail as soon as its tracker issue reaches a terminal state (`completed` or `canceled`). Off by default — when the field is absent or `false`, behavior is identical to master.

```yaml
auto_remove_when_done: true # default: false
```

```typescript
auto_remove_when_done?: boolean;
```

**How it works:**

- Triggered by the tracker's normalized `state.type` — `completed` (Linear "Done", Jira "Done") and `canceled` (Linear "Cancelled").
- Jira has no separate canceled category. Pappardelle reads the locale-independent `statusCategory.key` (`new` / `indeterminate` / `done`), so every status in the Done category counts as `completed`, "Won't Do" included.
- Runs the same teardown as closing with `x`/`Delete`: executes `pre_workspace_deinit` hooks (global + profile-matched), removes the space from the persisted registry, kills its tmux sessions, and clears the viewer panes if it was active.
- The on-disk worktree is **not** deleted — same as a manual close.
- No safety guards: a Done ticket is removed even if its branch has uncommitted changes or an open PR. Pair with `pre_workspace_deinit` if you want a guard.
- Piggybacks on the 10s `loadSpaces` refresh, so newly-Done tickets disappear within a poll cycle.

## Partner agents

The top-level `agents:` map adds partner agents: permanent agents under the main agent (the sous-chef) in the top section of the rail. A partner has no issue, worktree or PR. It is for an agent that coordinates or answers rather than codes, such as a review queue or a chat bot.

```yaml
agents:
  reviewer:
    emoji: '🔍'
    description: Reviews every open PR # one line: its role
    agent_profile: codex # default: the top-level agent_profile
    initialization_command: review-queue # first launch only
    instructions_file: agents/reviewer.md # read at every launch
  trotbot:
    emoji: '🐴'
    description: iMessage bot for the racing group
    agent_profile: opus # the program that starts trotbot reads its flags
    attach: {socket: trotbot, session: trotbot}
```

```typescript
agents?: Record<string, {
	emoji?: string;
	description?: string; // one line, at most 120 characters
	agent_profile?: string;
	initialization_command?: string;
	instructions_file?: string; // relative to the main repo root, ~/… or absolute
	attach?: {
		socket: string; // a -L name, or a path for -S
		session: string;
		tmux?: string; // the tmux binary that runs that server; default: tmux on PATH
		resize?: boolean; // default false: a person's own client keeps the size
	};
	automations?: {
		name: string;
		run: string;
		every?: string; // absent: long-lived
		when?: string;
		ignore?: string[]; // regular expressions
	}[];
}>;
```

In the rail:

- The key is the partner's name. It must be lowercase letters, digits, `-` or `_`, start with a letter, and not be `main`, so it can never collide with an issue key
- Rows show in config order. Absent `agents:` keeps the rail identical to before
- A partner's open child spaces are listed under its row, one line each, and the row shows how many there are (`+2`). With more of them than half the rail's height, the box scrolls with the selection and its border shows the rows on screen (`4-12/23`)
- While a ticket is selected, the top section shows only its first 3 rows and its border counts the agents (`9 agents`), so many partners never crowd the rail on a phone. Select a row in it (`k` from the top ticket, a click, or `PgUp`) and it shows every row again. `PgUp` goes back to the agent selected last there, and `PgDn` to the ticket selected last. The stacked layout (rail on top) lists the agents with the spaces, so it shows every row
- A **launched** partner (no `attach`) starts in the main repo root when it is added to a running TUI's config, or when you first select its row after the TUI starts. One that was running when `pappardelle restart --hard` ended it starts again on its own, as spaces do, and one you had stopped stays stopped. After the Rex server restarts, one you had stopped starts too if its pane was still open: Rex brings every pane back as a shell, so the two look the same. Its first launch is fresh, never claude's `--continue`, because `--continue` in the main repo root would resume the sous-chef's conversation. Later launches resume its own recorded session. When its agent has exited to the shell, selecting the row leaves that shell be; `Enter` on the row, `pappardelle <name>` and `space_open` start the agent again
- `instructions_file` holds a launched partner's standing instructions. Every launch, resumed ones included, prompts the partner to read the file and follow it, so a resumed partner takes a turn when it starts. On a fresh start the sentence follows `initialization_command`, so that skill gets it as its arguments. An edit to the file counts from the next launch; a changed path restarts a running partner. When the file is missing, the partner still starts and the log says so. A pane that comes back through [program resume](docs/protocols.md#program-resume) runs the command its agent reported instead, without the prompt
- An **attach** partner shows a session that runs on its own tmux server: `socket` is a `-L` name, or a path for `-S`. Pappardelle never starts or kills it. When the session is down, the pane says so and attaches again within 5 seconds of its return. `initialization_command` and `instructions_file` are rejected on an attach partner, since nothing is launched
- Edits to `agents:` apply to a running TUI. An added partner gets its row. A removed one is closed, unless it still has open child spaces: then its row stays, marked `removed`, and it closes after its last child does. A closed partner's conversation is dropped: added back, even unchanged, it starts fresh and runs its `initialization_command`. The next TUI to start does the same for a partner removed while none was running. One added back before any TUI saw it go keeps its conversation. So does one added back while it stays for its child spaces: it is started if it has stopped, and closed and started again if its launch or `initialization_command` changed. If Pappardelle restarted while a launched partner was held, a changed launch waits for its next start, and a changed `initialization_command` isn't noticed. A launched partner whose launch changed (its agent profile, that profile's env, its description, its `instructions_file`) is restarted if it is running and resumes its session; an attach partner whose session changed is shown again. A changed `initialization_command` drops the partner's recorded conversation, so its next start is fresh and runs the new first prompt; a running partner is closed and started again at once, and a stopped one waits to be selected. A partner started less than 30 seconds ago counts as running, however it was started. An edit made while Pappardelle can't tell whether the partner runs, or can't close it, is applied once it can. An emoji edit restarts nothing. A config that can't be read, or reads as missing, changes no partner: they keep running and keep their rows until a config loads
- A launched partner on Codex runs without Codex's app-server daemon, and one on OpenCode runs with `--standalone`, unless its profile names a `--server`. The daemon and OpenCode's shared service each run one Pappardelle MCP server for the main checkout, which would take the partner for the sous-chef
- While a partner last launched on OpenCode is in `agents:`, or stays for its open child spaces, messages to a main space on OpenCode are typed into its input box, and its prompts are answered in main itself, not with `space_answer`. OpenCode's shared service can't tell main's session from the partner's, since both are in the main checkout
- Other sessions can be in the main checkout too: those of a partner you removed or moved to another CLI, of an attach partner, or of an OpenCode you run there yourself. So a main space on OpenCode is also typed into, and its prompts answered in main itself, whenever the session last viewed there isn't the one whose turn main itself reported. That lasts until main finishes a turn while its row is selected, since OpenCode doesn't count a session you aren't looking at as viewed. A main that just started is reached through the service after its first turn. An attach partner on OpenCode in the main checkout is always typed into, since Pappardelle doesn't see its reports
- `agent_profile` on an attach partner only records the model and effort for the program that starts it, and nothing falls back to the top-level `agent_profile`. That program reads the flags with `pappardelle agent-profile flags <name>`, which prints the profile's `args`, model, effort and mode on one line (`--model opus --effort high`), or an empty line when the partner names no profile. In a shell: `eval "flags=($(pappardelle agent-profile flags trotbot))"`, then `claude "${flags[@]}"`
- `attach.tmux` names the tmux binary that runs the partner's server, with `~` for the home folder. A client from a different tmux build can fail to talk to a server, so name the binary when the partner uses its own copy. When the file is missing, Pappardelle uses the `tmux` on PATH
- The viewer attaches with tmux's `ignore-size`, so it never takes the window size from a client that a person attached, such as a terminal window on the partner. When the viewer is the only client, the session takes the size of the pane, as it does for any tmux client. Two viewers follow the one used last. `attach.resize: true` makes the viewer an ordinary client, which resizes the session when you use it
- Under each backend (`tmux`, `herdr`, `herdr-app`, `rex`) the partner's row runs like a space's agent: a launched partner is the backend's own session or block, and an attach partner's is a viewer that attaches to the partner's tmux session
- A partner's space key is its name. Pappardelle sets `PAPPARDELLE_SPACE=<name>` and `PAPPARDELLE_REPO` for a launched partner, so the status hook files its status under `<repo>-<name>`. An attached process must export both itself, or its dot stays `?` (and, in the main repo root, lands on the main row)
- `x` refuses to close a partner, and `o` and `i` do nothing. Remove it from `agents:` to remove the row and end its sessions, once its child spaces have closed. Close its child spaces first: they stay its children, so with the partner gone only you can answer their prompts
- `emoji` falls back to the top-level `default_emoji`

Memory: Claude Code gives every session in a repo one auto memory folder, so a partner would share it with the sous-chef and every space's agent. A launched partner that runs Claude gets its own instead, in `~/.pappardelle/repos/<repo>/agents/<name>/memory`, outside the repo. An attach partner sets its own when it starts: `claude --settings '{"autoMemoryDirectory": "<folder>"}'`.

With `workspace_aware_agents: true`, partners work with the MCP tools:

- `spaces_list` (`pappardelle spaces`) lists the partners under `partners`, apart from the spaces, with each one's role, status, whether it runs, its last exchange and its automations: their schedule, when a scheduled one last started, whether a long-lived one runs, and why one is failing
- Every space tool takes a partner's name as its key, such as `space_read`, `space_state`, `space_watch`, `space_answer` and `space_send`. For an attach partner they act on its session on its own tmux server under every backend, and never end it. A watch of every space includes the attach partners that run
- `space_read` finds a partner's conversation by the session id in its status file, since the partners and the sous-chef share the main checkout's transcript folder
- `space_open` with a partner's name starts a launched partner that isn't running, and files no issue. It never starts an attach partner. `space_close` refuses a partner
- A partner can open [child spaces](docs/agents-and-mcp.md#child-spaces-and-station-chefs) with `space_open` and `parent` set to its own name, from any issue key or a description. It alone answers and relays their prompts, and Pappardelle wakes it when one blocks, goes idle or closes. A child starts from the default branch and ships its own PR. `space_reparent` with `parent` set to its name moves an open space under it, such as a review the partner takes over, with no tracker change
- A partner's MCP instructions give it its name and role, and tell it to open a space with `space_open` for task-level work, as its own child space when it names itself as `parent`. In sous-chef mode, the sous-chef shows the partners on its board and relays to them, but never nudges or closes them. A partner wakes the sous-chef only when it waits on a person, such as at a permission prompt: idle is where it waits for its next message

### Automations

A partner's `automations:` list holds scripts Pappardelle runs for it. What a script prints goes to the partner as a message, so the script holds only its own logic: no target to name and no wake-up call.

```yaml
agents:
  reviewer:
    description: Reviews every open PR
    automations:
      - name: new-prs # lowercase letters, digits, - or _
        run: scripts/new-prs.sh # sh -c, from the main repo root
        every: 5m # 10s to 24h
        when: weekdays 09:00-18:00 # optional: [daily|weekdays|weekends|mon,tue,...] [HH:MM-HH:MM]
        ignore: ['^bot: ', '\bskip-review\b'] # optional: lines not to send
      - name: inbox
        run: tail -F ~/inbox.log # no every: long-lived
```

- **Scheduled** (`every:`): run once per interval, and only inside `when:` when it is set. Its stdout, cut to 16 KiB, is one delivery. A run that prints nothing sends nothing. A run that takes longer than the interval (or a minute, if that is longer) is stopped. The last run of each is kept in the [state database](#state-database), so a TUI restart doesn't run them all again at once
- **Long-lived** (no `every:`): started when the TUI starts and each of its stdout lines is a delivery. When it ends it is started again, after a wait that grows from 1 second to 5 minutes while it keeps ending quickly. Many programs buffer stdout when it isn't a terminal: use `stdbuf -oL`, `grep --line-buffered` or the program's own flag. `PYTHONUNBUFFERED=1` is set for Python
- A delivery opens with `This is from your automation:`, then `[from <automation>] <output>`. Deliveries that arrive while the partner works wait until it is idle with an empty composer, and go as one message. A queue over 64 KiB drops its oldest deliveries and says how many in the next message. A partner that hasn't taken its output for 10 minutes raises a notice
- A launched partner that isn't running, or whose agent exited, is started to take its output. One that needs starting again soon after is started at growing waits, from 1 minute to 15. An attach partner is never started: its output waits for its session. Under herdr an exited agent can't be told from an idle one, so its output waits until it is started
- Output is typed only into an input box Pappardelle can read (Claude, Codex, agy, OpenCode), or handed to the agent's own message channel. A partner running another program never gets it: its output waits, and after 10 minutes raises the notice
- Delivery is at most once: output that was handed over and may not have arrived is not sent again, and output still queued when the TUI quits is lost
- Automations run only while the TUI does, one set per repo however many TUIs are open. Quitting the TUI stops them, and their scripts with everything they started
- Scripts run with `PAPPARDELLE_PARTNER`, `PAPPARDELLE_AUTOMATION` and `PAPPARDELLE_AUTOMATION_STATE_DIR`, a folder kept between runs (`~/.pappardelle/repos/<repo>/agents/<partner>/automations/<name>`) for what a script needs to remember, such as what it reported last. Pappardelle never deletes it
- `PAPPARDELLE_AUTOMATION_FIRST_RUN=1` is set until a run has done well: a scheduled one that exits 0, a long-lived one that stays up for a minute. A script can take it to record what is there now and print nothing. A long-lived one stopped within its first minute gets it again. Pappardelle remembers it with a `.pappardelle-ran` file in the state folder, so deleting the folder starts over
- `ignore:` is a list of JavaScript regular expressions. A line of output that matches one is not sent, and a run with no other lines sends nothing. Quote them in single quotes: YAML reads `"\b"` in double quotes as a backspace
- A failed run, or a long-lived automation that keeps ending, raises a notice (the count in the rail's header, listed under `e`) with its last stderr line, and `spaces_list` says why it is failing; the next good run clears both, and so does editing or removing the automation while the TUI runs. `spaces_list` still says so after a TUI restart. What a failed run printed on stdout is not sent
- `pappardelle partner dry-run <partner> <automation>` runs one from the config once, outside its `when:` too, and prints what would be sent without sending it. The script really runs, so what it does elsewhere happens, but it gets a copy of its state folder, so what it remembers there is unchanged. It runs with your shell's variables, not the TUI's. A long-lived one is stopped after 30 seconds, or `--for 5m`
- Edits apply to a running TUI: an added automation starts, a removed one is stopped, a changed one is stopped and started again, and removing the partner stops all of its automations. A later config layer that sets a partner's `automations:` replaces the whole list. `partner_add` keeps the automations of the entry it replaces

## Terminal backend

The top-level `backend` chooses what runs each space's agent, companion and splits, and where the rail shows them: `tmux` (the default), `rex`, `herdr` or `herdr-app`. `PAPPARDELLE_BACKEND` overrides it for one run, so `PAPPARDELLE_BACKEND=rex pappardelle` tries a backend without editing a config.

`tmux` (the default) and `rex` are supported backends. `herdr` and `herdr-app` are experimental: some things work only under `tmux` and `rex` (see the table below), and their behaviour may change between releases.

```yaml
backend: rex # default: tmux
```

```typescript
backend?: 'tmux' | 'herdr' | 'herdr-app' | 'rex';
```

- Names are exact and case-sensitive, with no aliases. An unknown value in the config or in `PAPPARDELLE_BACKEND` is an error: Pappardelle prints `<value> is not a backend. Use one of: tmux, herdr, herdr-app, rex` and exits 2
- `tmux` runs a `pappardelle-<repo>` session for the rail, and per-space `agent-<repo>-<key>` / `companion-<repo>-<key>` sessions on the `pappardelle_inner` socket. Viewer panes run `tmux attach`
- `herdr` and `herdr-app` both run each space's programs as [herdr-core](https://herdr.dev) (`hc`) terminals, labelled with the space's key and repo. They differ in what shows them
- `herdr` shows them in a `herdr` workspace for the repo. Viewer panes run `hc attach`. Running `pappardelle` outside a herdr pane, inside tmux included, opens or focuses that workspace, starting a herdr server if none is running. Quitting the rail leaves its pane at a shell, and the next `pappardelle` runs the rail there again
- `herdr-app` shows them in the Herdr desktop window. Start Pappardelle from a pane in Herdr: it lays out the tab it starts in, with the rail, the agent pane and the companion pane. Outside the window it says so and exits
- `rex` keeps each repo in its own dedicated `pappardelle-<repo>` [Rex](https://www.superlogical.com/rex/docs) session (creating it and delegating there when started from outside it). Each space's programs run as Rex terminal blocks (`com.superlogical.terminal.shell`) and swap in place beside a borderless rail (`session.move_block` / `session.detach_block`) with no viewer-pane indirection; dialogs and the floating sous-chef overlay (`⇧⌥S`) open in Rex floating layers (`session.new_layer`). Session-scoped shortcuts and `Cmd+K` command palette actions (`Switch Space`, `Open Space`, `Toggle Sous-Chef Overlay`, `Jump to Sous-Chef`, `Jump to Next Space Needing Attention`, `Next`/`Previous Space`, `Focus Rail`/`Agent`/`Companion`, `Restart Rail`) are managed via a sibling Lua file loaded from Rex's `init.lua` and hot-reloaded with `server.config_reload`
- Under `rex`, while the phone app rexling is attached to the repo's session, a tap on a rail row also moves the focus to that space's agent, since a phone shows one pane at a time. The focus is the session's, so a click on a desktop attached with it does the same. Without a phone a click only selects, and during a search a tap only highlights the match. It never starts a partner whose agent has exited
- The agent command, env, resume and companion command are the same under every backend. Each space's programs get `PAPPARDELLE_BACKEND`
- Programs keep running when the rail quits, as tmux sessions do: hc keeps a terminal alive with no viewer attached, and Rex keeps detached blocks running in the session
- Pappardelle doesn't ask hc to replace a program that dies (hc's `keep`): an agent or companion ended by a signal, or by a restart of the core, finishes as if it had exited. The agent resumes its session the next time the space is shown
- A send into an agent showing an approval or question, or into Claude, Codex, agy or OpenCode while its input box isn't on screen, is refused under every backend. Under herdr-core, hc reports the prompt and Pappardelle gives the same `prompt` result; under `rex`, Rex's styled `vt` capture and `paste` input run the same draft and prompt checks as tmux
- Agent status under herdr-core and Rex comes from what the agent reports over OSC 7501 (`com.superlogical.terminal.program_status` and `rex events` under Rex). Under `rex`, `status_notifications: sous_chef` routes agent OSC 7501 reports through Pappardelle's status filter so non-sous-chef agent blocks do not trigger terminal notifications directly. The tmux startup gate, which holds an agent until its status monitor attaches, and the hidden status bar on inner sessions have no equivalent

What each backend needs installed, beside Pappardelle's own prerequisites:

| Backend     | Needs                                                                                                                   |
| ----------- | ----------------------------------------------------------------------------------------------------------------------- |
| `tmux`      | tmux                                                                                                                    |
| `herdr`     | `hc` (`curl -fsSL https://releases.herdr.dev/core/install.sh \| sh`) and the `herdr` CLI (`brew install herdr`)         |
| `herdr-app` | `hc`, and the Herdr app (`brew install --cask herdr-app`), with Pappardelle started from a pane in its window           |
| `rex`       | `rex` CLI and Rex server ([superlogical.com/rex/docs/installation](https://www.superlogical.com/rex/docs/installation)) |

What differs between them:

| Behaviour                                                                                                 | `tmux`                                                               | `herdr`                                                                                                                                                                                                                       | `herdr-app`                                                 | `rex`                                                                                                                                                                                                 |
| --------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pane sizes                                                                                                | Pappardelle's layout, kept on every resize                           | Pappardelle's layout, set again when the tab resizes                                                                                                                                                                          | Pappardelle's layout once at startup; a drag of yours stays | Pappardelle's layout, kept on resize via `session.resize_pane`                                                                                                                                        |
| Split border drags remembered                                                                             | Yes                                                                  | No                                                                                                                                                                                                                            | No                                                          | Yes (companion column drag)                                                                                                                                                                           |
| `pappardelle companion width` / `companion_width`                                                         | Yes                                                                  | No: `Nothing stored`, exit 1                                                                                                                                                                                                  | No: `Nothing stored`, exit 1                                | Yes                                                                                                                                                                                                   |
| Typing without Enter (`companion keys --no-enter`, `companion_type` with `enter: false`, `answer --text`) | Yes                                                                  | No: refused, exit 1                                                                                                                                                                                                           | No: refused, exit 1                                         | Yes                                                                                                                                                                                                   |
| A draft in the agent's input box                                                                          | Pappardelle refuses the send unless forced; scheduled sends wait     | hc holds the send up to 60 s while someone types                                                                                                                                                                              | hc holds the send up to 60 s while someone types            | Pappardelle refuses the send unless forced; scheduled sends wait                                                                                                                                      |
| `sous_chef.key`, global shortcuts & palette                                                               | Bound in tmux (`sous_chef.key`)                                      | Not bound                                                                                                                                                                                                                     | Not bound                                                   | Session-scoped via Rex `init.lua` + `server.config_reload` (`sous_chef.key`, `⇧⌥S` floating sous-chef, `⌥F` next attention, `⌥R` focus rail, `⌥J`/`⌥K` cycle spaces, plus 11 `Cmd+K` palette actions) |
| `restart`, `restart --hard`, `update --restart-tuis`, `tui panes`, `tui focus-log` and their tools        | Yes                                                                  | `… is not supported under backend: herdr`, exit 1                                                                                                                                                                             | `… is not supported under backend: herdr-app`, exit 1       | Yes (`focus-log` event-driven via `rex events`)                                                                                                                                                       |
| Keys                                                                                                      | Every key name                                                       | Not shifted symbols (`!`, `?`, `:`, `~`), Alt with a capital or a shifted symbol, Ctrl on a digit or a symbol other than `@ [ \ ] /`, Shift on Space or BSpace, Ctrl with Shift on a letter, the keypad (`KP…`), or non-ASCII | Same as `herdr`                                             | Named keys, function keys, keypad (`KP…`), Ctrl/Alt/Shift combos, and exact UTF-8                                                                                                                     |
| `shown` in `companion list`                                                                               | `true` or `false`                                                    | `unknown`                                                                                                                                                                                                                     | `unknown`                                                   | `true` or `false`                                                                                                                                                                                     |
| Dialogs                                                                                                   | tmux popups                                                          | Inside the rail; no `a` agent override, beads issue viewer or config-fix offer                                                                                                                                                | Same as `herdr`                                             | Rex floating panes (`session.new_layer`), including `n` new space                                                                                                                                     |
| [Program resume](docs/protocols.md#program-resume) (OSC 7577)                                             | Panes restore their records; the rail reports itself to its terminal | No: panes start their configured programs, and nothing is reported                                                                                                                                                            | Same as `herdr`                                             | Panes restore Rex's record after the Rex server restarts, kept while a rail runs; the rail reports itself to Rex                                                                                      |
| `tmux` and `panes` in `space get`, `tmuxSession` in `spaces`                                              | Filled                                                               | `null`                                                                                                                                                                                                                        | `null`                                                      | `null`                                                                                                                                                                                                |

- Keys are tmux's key names under every backend: `Escape`, `Enter`, `Tab`, `BTab`, `Space`, `BSpace`, the arrows, `Home`, `End`, `PageUp` (`PPage`, `PgUp`), `PageDown` (`NPage`, `PgDn`), `Delete` (`DC`), `Insert` (`IC`), `F1` to `F12`, the keypad (`KP0` to `KP9`, `KP/`, `KP*`, `KP-`, `KP+`, `KP.`, `KPEnter`) or one character, each after any of the modifiers `C-` (or `^`), `M-` and `S-`, such as `M-Enter`, `C-Left`, `S-Up` or `C-M-x`
- A key herdr-core cannot type stops the whole press before anything is typed: `Nothing pressed: ~ cannot be typed under backend: herdr`. Capital letters are typed as Shift plus the letter
- When the terminal runtime can't be asked (say hc isn't installed, or the core doesn't answer), nothing reads that as no agent running: `spaces` exits 1 and `space get`/`space list` exit 4, each saying why in its text and in `runtimeUnavailable` in its JSON, with statuses from the hook's last record; the rail shows the spaces' status as unknown and lists the reason with its errors
- Plain `pappardelle update` under a herdr backend installs, then says the running TUIs need restarting by hand (quit with `q` and run `pappardelle` again) and exits 0
- Under `herdr-app`, a space's terminal takes the size of the pane that shows it. When you select another space it goes back to hc's headless size, 200x120, so an agent's screen reflows on every switch
- Companion splits work under both herdr backends. Under `herdr-app`, a change to which splits exist or how they are arranged makes the split panes again; a restarted program is shown in its existing pane

## Workspace-Aware Agents

The top-level `workspace_aware_agents` flag lets agents in the repo see and change their workspace. Off by default.

```yaml
workspace_aware_agents: true # default: false
```

```typescript
workspace_aware_agents?: boolean;
```

- **On:**
  - the pappardelle MCP server serves its tools (`companion_*`, `space_*`, `spaces_list`, `link_pr` and the rest) in this repo
  - the server's instructions tell each agent which space it's in, to keep the companion showing its work, and how to message other spaces
  - Codex and Pi get the companion rules at launch, and agy gets a git-excluded rule file (`.agents/rules/pappardelle.md`) in its worktree with its space identity, messaging rules (`space_message`), companion rules and, for `main` with `sous_chef.enabled: true`, the sous-chef routine. A child space is told to report to its parent, and a station chef to run `/station-chef`
- **Off:** the server serves nothing in this repo, as if it weren't a Pappardelle repo, and agents launch without the rules. The `pappardelle` CLI verbs work either way
- The MCP server reads the flag when an agent starts, and the rules go in at launch, so a running agent keeps what it started with

## Sous-Chef Mode

The top-level `sous_chef` map runs the agent in the main checkout as the coordinator of the repo's spaces, and sets which agent profile it runs, the key that jumps to it and the emoji its row shows.

```yaml
sous_chef:
  enabled: true # default: false
  agent_profile: claude # default: the top-level agent_profile
  key: M-s # default: M-s; false or '' turns it off
  emoji: 👨‍🍳 # default: default_emoji, then 👨‍🍳
```

```typescript
sous_chef?: {
	enabled?: boolean;
	agent_profile?: string;
	key?: string | false;
	emoji?: string;
};
```

| Field           | Type              | Default                   | Description                                                                                                                                                                                                                                                                         |
| --------------- | ----------------- | ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enabled`       | `boolean`         | `false`                   | Turns sous-chef mode on. Needs `workspace_aware_agents: true`, since the sous-chef works through the MCP tools; config validation rejects it without.                                                                                                                               |
| `agent_profile` | `string`          | top-level `agent_profile` | The agent profile the main checkout's agent launches with while `enabled` is true, a name from `agent_profiles:` (or `claude`). `''` or leaving it out uses the top-level `agent_profile`. Workspace profiles keep their own.                                                       |
| `key`           | `string \| false` | `M-s`                     | The tmux key that jumps to the sous-chef. See [Sous-chef key](#sous-chef-key).                                                                                                                                                                                                      |
| `emoji`         | `string`          | `default_emoji`, then 👨‍🍳  | Shown left of main's row in the rail, and before `main` in Rex's Switch Space picker, while `enabled` is true. `''` keeps the slot blank. Outside sous-chef mode main's row takes the emoji of a row with no profile: `default_emoji`, or a blank slot when a profile has an emoji. |

- Each field merges on its own across config layers, so `~/.pappardelle/.pappardelle.yml` can name the sous-chef's `agent_profile` for every repo while each repo sets `enabled`
- The main checkout's agent launches with `<skill_prefix>sous-chef` as its first prompt when it is Claude, Codex (`$sous-chef`), agy (`-i '/sous-chef'`), or a profile that sets `prompt_args`, so it opens on the board. A resumed conversation gets the prompt too. Claude agents also get `--name <repo>-sous-chef`, so sous-chefs of different repos have different names in ListAgents and SendMessage reaches the right one. Outside sous-chef mode a Claude main gets `--name <repo>-main`
- The rail, the agent pane's frame, window titles and status records show the main space as `sous-chef`; only the Claude session name carries the repo. The CLI and MCP tools still take the key `main`, and `@sous-chef` still names it
- The pappardelle MCP server tells a session in the repo but outside any space to keep the other spaces moving: watch them with `space_watch`, bring each prompt and question to you, and answer on your word
- It tells Claude agents inside a space to reach the coordinator with SendMessage to `<repo>-sous-chef` when the sous-chef runs Claude, and with `space_message` to `main` when it runs another agent. Agents other than Claude Code are always told to use `space_message`
- The launch applies when the TUI next starts the main checkout's agent session. To apply it now, end that session (`/exit`, then `exit` in the shell left behind) and select the main row again
- While `enabled` is true, a space first opened on an epic launches its agent as a [station chef](docs/agents-and-mcp.md#child-spaces-and-station-chefs), which coordinates the epic through child spaces: `<skill_prefix>station-chef` is its first prompt, on resume too, on the agent profile [`station_chef.agent_profile`](#station-chefs) names or else the space's usual one, and under its own name. An epic is a beads issue of type `epic`, a Jira issue of type Epic, or a Linear issue with sub-issues. `--station-chef`, `pappardelle station-chef` or `/station-chef` marks any other space, with `enabled` on or off
- The sous-chef deals with a station chef's child spaces only through the station chef: its watch and wake-ups leave them out, and it can't answer or relay their prompts
- Put your own instructions for the sous-chef in `SOUS-CHEF.md` at the main checkout's root, such as which spaces to prioritize, what it may approve without asking, or how to report. `/sous-chef` reads it first and follows it over its own routine, and the MCP instructions point the sous-chef at it so it still applies after the conversation is compacted. Commit it to share it, or leave it untracked to keep it to yourself
- A main checkout running Pi or another unregistered CLI without `prompt_args` gets the MCP instructions and the rail label, without a rename or bare `/sous-chef` prompt

### Sous-chef key

`sous_chef.key` sets the key that jumps to the sous-chef: from any pane in the Pappardelle window (the rail, an agent pane or a companion pane), it selects the `main` space and focuses its agent pane. It is on by default with `M-s` (Option+s), whether or not `enabled` is set. When the rail has focus, plain `s` does the same; it is an overridable default like `g`, so a custom `s` keybinding replaces it.

```yaml
sous_chef:
  key: M-j # default: M-s; false or '' turns it off
```

- The value is a tmux key name, as `bind-key` takes it: `M-s` for Option+s, `C-g` for Ctrl+g, `F12`
- The default `M-s` is zsh's `spell-word` in emacs mode, which shells inside the Pappardelle window lose; pick another key if you use it
- `M-` keys need the terminal to send Option as Meta (an "Option as Meta" or "Option as Alt" setting on macOS)
- Pappardelle binds the key in tmux's root table, so it replaces a root binding of your own for the same key. The binding acts only in Pappardelle's window: in any other window the key is passed on to the program running there, and it keeps being passed on after Pappardelle quits
- Set it in `.pappardelle.local.yml` to change it for yourself only
- If Pappardelle is killed without a clean exit while running inside a window of your own tmux session, the key stays bound in that window until Pappardelle runs there again or the window closes
- `pappardelle highlight main --focus` does the same from a script
- Bound under the `tmux` and `rex` [backends](#terminal-backend) (in `rex`, managed via a small loader block in Rex's `init.lua` and hot-reloaded with `server.config_reload`, scoped to Pappardelle's session so other Rex sessions keep the key). Under `herdr` and `herdr-app`, select the main row directly

## Station Chefs

The top-level `station_chef` map sets which agent profile a [station chef](docs/agents-and-mcp.md#child-spaces-and-station-chefs) launches with.

```yaml
station_chef:
  agent_profile: claude # default: the space's usual agent profile
```

```typescript
station_chef?: {
	agent_profile?: string;
};
```

| Field           | Type     | Default                           | Description                                                                                                                                                                         |
| --------------- | -------- | --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agent_profile` | `string` | the space's usual `agent_profile` | The agent profile a station chef's agent launches with, a name from `agent_profiles:` (or `claude`). `''` or leaving it out uses the one the space's workspace profile resolves to. |

- It applies to every station chef, whether its epic marked it or `--station-chef`, `pappardelle station-chef` or `/station-chef` did, with sous-chef mode on or off
- An agent profile picked for one open wins over it: `pappardelle --agent-profile <name> --station-chef <issue-key>`, `space_open`'s `agent_profile`, or `a` in the new-session profile picker
- A space that already ran an agent keeps the agent profile it last ran when it is marked a station chef, so its conversation resumes. idow says so when that differs from `station_chef.agent_profile`
- It merges across config layers like any other field, so `~/.pappardelle/.pappardelle.yml` can name it for every repo

Put your own instructions for station chefs in `STATION-CHEF.md` at the main checkout's root, such as which questions always come to you or how children deliver:

```markdown
- Always bring me questions about the public API or a new dependency
- Children open draft PRs and mark them ready once CI is green
- Run `bun run test` on your branch after each merge
```

- `/station-chef` reads it first and follows it over its own routine. So does a parent space that isn't a station chef, and a partner agent with child spaces
- The MCP instructions point a station chef at it, as agy's rule file does, so it still applies after the conversation is compacted. A file you add later is picked up when the agent next starts, or when it next runs `/station-chef`
- It is read from the main checkout, never from the space's worktree. Commit it to share it, or leave it untracked to keep it to yourself
- It can't lift the limits Pappardelle enforces itself, such as which space may answer a prompt and who resolves a hold

## Status Notifications

The top-level `status_notifications` mode sets how the TUI reports spaces to the terminal it runs in as [program status](docs/protocols.md#program-status), and so which spaces can make the terminal notify. Terminals such as Rex ring for blocked, error and done.

```yaml
status_notifications: sous_chef # default: sous_chef; all or off
```

```typescript
status_notifications?: 'sous_chef' | 'all' | 'off';
```

| Mode        | What the terminal gets                                                                                                                                                                                                |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sous_chef` | Every space shows in the terminal's preview, but only the main space reports blocked, error and done. Every other space reports working or idle, with its real state in the message, so only the coordinator notifies |
| `all`       | Every space with its real state, so any of them can notify                                                                                                                                                            |
| `off`       | Nothing                                                                                                                                                                                                               |

## Repo `.envrc`

Pappardelle reads the `export NAME=value` lines of the repo's `.envrc`, with or without direnv, so a repo can have its own `LINCTL_API_KEY`, `PAPPARDELLE_BACKEND` and so on.

- The `.envrc` of the checkout the command runs in comes first, then the main checkout's for what it doesn't set, since a space's worktree often has none of its own
- What the environment already sets wins, so `PAPPARDELLE_BACKEND=tmux pappardelle` is a one-run override of the `.envrc` too
- A value is read as bash reads it: quotes, backslashes, `~`, `$NAME` and `${NAME}`. `$PWD` is the directory of the `.envrc`
- Pappardelle runs nothing to read a value, so not one such as `$(op read …)` or `${NAME:-default}`. It leaves the variable unset and lists a notice in the rail's errors (`e`), unless direnv has already set it
- `idow` reads the `PAPPARDELLE_*` settings the same way, so a space is recorded in the database, and opened on the backend, that the commands use. One that takes a shell to read, or is set inside an `if`, is ignored by both, with a warning
- `idow` gets every other variable by sourcing the files in bash, so the tracker CLI and setup commands also get the values only a shell can read. There the `.envrc` wins over the environment

## State Database

Pappardelle keeps its state in one SQLite database, `~/.pappardelle/state.db`, shared by every repo. Claude hook status and program status are the exception: they are stored nowhere and go through the [status daemon](#status-daemon).

- What the database holds: the open spaces and watchlist reservations, each space's identity, its saved profile, issue title, rail status, recap and PR links, issue meta, highlight requests, state colors, agent sessions, companion widths and layout requests, scheduled wake-ups and queued messages, holds, each automation's last run, failure and running script, the TUI marker and the update check
- A space's identity is its worktree path, tmux socket and agent and companion session names, stored by `idow` when it creates the space and by the TUI for the main space when it starts. Everything that runs afterwards (the TUI, the CLI commands, the reaper, `supervise` and the hooks) looks them up rather than building them from the issue key. An identity is kept after its space closes, so a key opened again keeps its names
- The startup reaper keeps a session when its name, or the name its split or legacy session belongs to, is stored for a space that is open, starting or closing, or for main. It reaps nothing when such a space has no stored identity
- A hook outside a pane names its space from the stored worktree that holds its directory: no git and no tracker config. The main space reports its status under `<repo>-main`. A hook whose directory is in no stored space reports no status
- The issue title is stored each time Pappardelle reads the issue from the tracker, and when `idow` opens the space
- `pappardelle space get` reads a space's stored values. Scripts and hooks should use it rather than reading the database
- The hooks need a Python whose SQLite is 3.37 or newer. A hook that cannot write to the database records nothing, and logs why to `~/.pappardelle/logs/hook-events.log` at most once a minute. Hook status does not use SQLite and is not affected
- A database that cannot be opened or read does not stop the TUI. The rail keeps running without the spaces and other state it could not read, reports the failed reads in its error list, and reads the database again once it can, with no restart
- Locks (`restart.lock`, `send-locks/`), the lease files in `program-status/`, `supervise.jsonl`, logs and config stay files
- `PAPPARDELLE_STATE_DB` moves the database, `PAPPARDELLE_STATUS_SOCKET` the status daemon's socket and `PAPPARDELLE_TMUX_SOCKET` the inner tmux server's. They exist for tests. The repo's [`.envrc`](#repo-envrc) may set them, and an empty value means unset

### Upgrading from state kept in files

Builds before this one kept this state in JSON files under `~/.pappardelle/repos/<repo>/` (beside the database, with `experimental.sqliteState` on).

- The first time the database is opened, everything in those files that the database doesn't already hold is imported, and the files are deleted. `install.sh` does this, so the files are gone once an update finishes
- A file that can't be read as state is kept where it is, and the import logs it
- What a repo's automations recorded (`automations.json`, `automation-failures.json` and `automation-groups.json`) is imported when its TUI next starts, since a TUI on the older build still writes those files. Until then `spaces_list` shows the automations as not run
- After an update, restart every running Pappardelle TUI. One still on the older build no longer sees the state it kept in files
- An agent pane started by a build older than v4.1.29 reports no program status until its agent is relaunched
- `experimental.sqliteState` is ignored. A config that still sets it gets a deprecation warning naming the file to delete it from

### Status daemon

The hooks and the agent panes' status monitors send Claude hook status and program status to the status daemon. It is one process per user, for every repo. It keeps the statuses in memory and pushes each change to the rail.

- It listens on `~/.pappardelle/status-1.sock`, beside the database
- It writes no state to disk. Its warnings and errors go to the log files
- The TUI and the status monitors start it when none is running. Hooks and CLI commands never start it
- It exits 10 seconds after its last connection closes. Each status monitor keeps a connection open, so it runs for as long as a TUI or a monitored agent pane exists
- A restarted daemon gets program status back within a second, because each status monitor sends its latest snapshot again. It gets hook status back from any process that was connected to it, such as a running TUI, which sends what it knew. With no such process, it has no hook status for an agent until that agent's next hook event
- A hook event fired while no daemon runs is dropped
- A status sent while the daemon cannot be reached is dropped too. An agent that asks for approval in the moment a daemon is being replaced can show its earlier status until its next hook event, or until the 10 minute timeout of an active status

## Issue Status Colors

The ticket rail paints an issue key with the exact color the tracker reports for that issue's status. The top-level `state_colors` map replaces that color for the statuses it lists. This matters most on Jira, where one color often covers several statuses ("In Progress" and "In Review" are the usual pair) and the rail cannot tell them apart.

```yaml
state_colors:
  In Progress: '#f2c94c'
  In Review: cyan
  Done: '#74d09f'
```

```typescript
state_colors?: Record<string, string>;
```

**How it works:**

- **One built-in default: In Review is purple (`#a78bfa`) on every tracker.** Jira files In Review in the same category as In Progress, so without it both are the same blue. It replaces Linear's team color for In Review too. A `state_colors` entry for In Review wins over it.
- **Every other status keeps its tracker color** when `state_colors` doesn't list it.
- **Names match case-insensitively**, and surrounding space is ignored, because a status name is prose a human copies out of a tracker UI. `in progress` matches `In Progress`.
- **Two names that differ only in letter case are a validation error**, since the match could not choose between them.
- **Accepted values**: hex (`#rgb` or `#rrggbb`) and the ANSI color names (`black`, `red`, `green`, `yellow`, `blue`, `magenta`, `cyan`, `white`, `gray`/`grey`, and their `*Bright` forms). Any other value fails validation at load time instead of falling back silently at render time.
- **A status the map does not list keeps its tracker color.** The map is a set of overrides, not a full palette.
- **The main-worktree row is not affected.** That row derives its color from the tracker's "In Progress" (dirty) and "Done" (clean) colors, and it keeps doing so.
- **Config layers merge key by key**, so `.pappardelle.local.yml` can override one status without restating the whole map.
- There is **no per-profile `state_colors`**. The tracker workflow is a property of the repo, not of a profile.

## List Layout

Each space in the TUI list normally occupies one row: status icon, issue key, then the title filling whatever width is left. `list_view.layout` can instead give the title a row of its own, indented to line up under the issue key.

Agent spaces (spaces with no issue behind them, which today means the main worktree where the sous-chef runs) sit at the top on one row each in either layout, since they have no title, with a dim rule under them separating them from the workspaces.

```yaml
list_view:
  layout: two_line # 'single_line' | 'two_line'
  primary: title # 'key' | 'title'
```

```typescript
list_view?: {
	layout?: 'single_line' | 'two_line';
	primary?: 'key' | 'title';
};
```

**Default is per-tracker.** With `list_view` absent, beads gets `two_line` and every other tracker gets `single_line`.

```
single_line:
🍝 ● pappardelle-29r Residual TUI flicker: rapid typing in the new-worksp…  (2) ✓

two_line:
🍝 ● pappardelle-29r                                                       (2) ✓
     Residual TUI flicker: rapid typing in the new-workspace issue field r…

two_line, primary: title:
🍝 ● Residual TUI flicker: rapid typing in the new-workspace issue fi…  (2) ✓
     pappardelle-29r
```

**`list_view.primary` picks what leads a two-line row.** With `key`, the default, the issue key is bold in its status color and the title is dim under it. With `title` the two swap: the title takes the first line, bold in the status color, and the key sits dim under it. A space whose title has not loaded keeps its key first. The single-line layout ignores the option.

**A station is a tree in either layout.** A parent's row shows how many of its children are open after its key (`+3`), and each child takes one line under it, key then title, whatever the layout. A child's key is cut to what its parent's doesn't say: what it adds (`.1` for `pappardelle-29r.1`), or its number when both issues are in one project (`501` for `RXAI-501` under `RXAI-488`). A child in another project keeps its whole key. With `primary: title` a child's key is dim and its title takes the status color.

```
 ● pappardelle-29r +2                                                      ✓
 │ Residual TUI flicker: rapid typing in the new-workspace issue field r…
 ├─● .1 Stop the redraw on every key
 └─✻ .2 Batch the issue lookups                                            ◔
```

## Status Groups

`list_view.group_by: status` splits the rail into groups, each under a header with a count:

```
 ● main
 ──────────────────────────
▾ In Progress (2)
 ● STE-70 Group rail workspaces by issue status
 ● STE-69 Review explainer
▾ In Review (1)
 ● STE-67 Review explainer
▸ Done (12)
```

```yaml
list_view:
  group_by: status
  groups: # optional; these are the defaults
    - name: In Progress
      color: '#4b9fea'
      categories: [todo, in_progress]
    - name: In Review
      color: '#a78bfa'
      statuses: [In Review]
    - name: Done
      color: '#4caf50'
      categories: [done]
```

**How it works:**

- **Off by default.** Without `group_by`, the rail is one flat list: agent spaces on top, one line each, a divider, then every workspace newest first.
- **Agent spaces stay above the groups.** Spaces with no issue behind them (the main worktree, where the sous-chef runs) aren't in any group. They sit at the top above the divider.
- **`groups` lists the rest, in rail order.** Leave it out for the defaults above. A layer that sets `groups` replaces the whole list, it doesn't merge item by item.
- **Placing a space:** a status named in some group's `statuses` goes to that group (names match case-insensitively). Otherwise the first group whose `categories` include the status's category takes it, and anything still unplaced, including an issue that hasn't loaded yet, goes to the first group.
- **Categories** are tracker-neutral: `todo` (Jira To Do, Linear Backlog/Todo/Triage, beads `open`), `done` (completed or canceled on any tracker, beads `closed`) and `in_progress` (everything else, including beads `in_progress` and `blocked`).
- **Validation** rejects a group with no `statuses` or `categories`, an unknown category, a color that isn't hex or an ANSI name, two groups with the same name, and a status listed in two groups.
- **Group colors are used on the header only.** Issue keys keep their tracker or `state_colors` color, so a To Do key stays gray inside In Progress.
- **Order inside a group** is the usual newest-first order.
- **A new space** that's still starting shows at the top of the first group.
- **Search** (`/`) shows the flat list with no headers.

Example: pull beads `blocked` issues into their own group.

```yaml
list_view:
  group_by: status
  groups:
    - name: Working
      color: blue
      categories: [todo, in_progress]
    - name: Blocked
      color: red
      statuses: [blocked]
    - name: Closed
      color: green
      categories: [done]
```

**Navigation:**

- Group headers are labels with the group's space count. `j`/`k` and the arrow keys skip them and the divider, moving between spaces in rail order
- The narrow layout (under 100 columns, rail on top) hides the headers to save rows. Spaces keep the group order
- A change to `list_view.groups` shows as soon as the file is saved

## Pane Widths

In the wide layout (terminals 90 columns and up) the rail, Claude and companion panes default to roughly 24/38/38, with the rail kept between 15 and 40 columns and the companion capped at 86. `layout` replaces those defaults.

```yaml
layout:
  rail_width: '10%'
  claude_width: '45%'
  companion_width: '45%'
```

```typescript
layout?: {
	rail_width?: number | string; // columns, or a percentage string like "25%"
	claude_width?: number | string;
	companion_width?: number | string;
};
```

A border you drag by hand keeps its width for the rest of the session. Under the Rex backend, Pappardelle sets the rail width only when it places the first pane beside the rail. After that it never moves the rail border, and a window resize scales the rail with the window.

## Companion Pane Command

The right pane of the 3-pane layout (the one that historically ran lazygit) runs the **companion command**. It defaults to `gitui`; set `companion_command` to run anything else.

```yaml
# Top-level default for every space.
companion_command: gitui # default: GIT_OPTIONAL_LOCKS=0 gitui

profiles:
  backend:
    display_name: Backend
    keywords: [backend, api]
    # A profile can override the top-level command — e.g. boot a dev server
    # instead of a git UI.
    companion_command: make run
```

```typescript
companion_command?: string; // top-level and per-profile
```

**How it works:**

- **Resolution order** (first defined wins): the matched profile's `companion_command` → the top-level `companion_command` → the built-in default `GIT_OPTIONAL_LOCKS=0 gitui`. Mirrors `getCompanionCommand()` in `source/config.ts`; the bash side lives in `scripts/resolve-agent-config.sh`.
- **Any command works** — a different git UI (`lazygit`, `tig`), a dev server (`npm run dev`), a log tailer (`tail -f log`), etc. The string is run verbatim in a shell-backed tmux session, so it persists even if the command exits.
- **Empty string = plain shell.** An explicitly empty `companion_command: ""` (top-level or per-profile) leaves the pane as a bare shell — nothing is launched. An _absent_ value falls through to the next resolution level; only an explicit `""` short-circuits to "run nothing".
- **The default carries `GIT_OPTIONAL_LOCKS=0`**, which keeps the git UI from taking lock files for read-only ops, avoiding contention with Claude's concurrent git calls. Custom commands run exactly as written — add the prefix yourself if your command is git-heavy.
- **Honored on every launch path** — the Pappardelle TUI, `idow`/`start-agent-session.sh`, and the terminal launchers all resolve the same value, so a session launched from any of them runs the same companion command.
- **Default change (STA-1464):** the default companion tool changed from `lazygit` to `gitui`. Restore the old behavior with `companion_command: lazygit`.

### Companion splits

`companion_splits` starts panes beside the companion command when a space first shows in the TUI. Each split runs in a tmux session of its own, which the TUI shows in a framed pane of its own in the companion column, with the same rounded, titled border as the rail, agent and companion panes:

```yaml
companion_splits:
  - name: tests
    command: bun test --watch
    split: down # with a size: below the companion; right puts it beside. Default: down
    size: 30% # cells, or a share of the companion column, along the split. None: a grid cell

profiles:
  backend:
    display_name: Backend
    keywords: [backend, api]
    # A profile's list replaces the top-level one.
    companion_splits:
      - name: api
        command: make run
        split: right
        size: 60
```

```typescript
companion_splits?: Array<{
	name: string; // lowercase letters, digits and dashes; not "main"
	command: string; // "" = plain shell
	split?: 'right' | 'down'; // default: down
	size?: number | string; // cells (30) or a share of the companion column ("30%"), frame included
}>; // top-level and per-profile
```

**How it works:**

- **Started once per space.** The TUI starts the splits the first time it shows a space, and marks the space's companion session so they aren't started again. A split you close stays closed.
- **Arranged in the order they're listed.** Each split with a size comes off the companion's main pane on its side, the same as `pappardelle companion run --pane NAME --split right|down --size N`. Under tmux, main and the splits with no size share what is left as a grid of even cells, as near square as the space allows, main first.
- **Sizes follow drags.** Dragging the border of a split with a size keeps its new size for that space. `pappardelle companion resize NAME --size N|N%` sets it too, and takes the split out of the grid. A drag inside the grid lasts until the grid is laid out again.
- **TUI only.** The terminal launchers (`open-*-agent.sh`) attach the companion's main session only, so splits show only in the TUI. A space opened with `idow` and never shown in the TUI has none yet. `pappardelle companion list`, `read` and `keys` reach splits from anywhere.

Run splits through `companion_splits` rather than a `tmux split-window` inside `companion_command`: a split made inside the companion's session draws tmux's own divider inside the companion's frame.

## IDE Command

The `d` key opens an editor on the selected workspace's worktree. It defaults to Cursor; set `ide_command` to launch anything else.

```yaml
ide_command: code "${WORKTREE_PATH}" # default: cursor "${WORKTREE_PATH}"

profiles:
  android:
    display_name: Android
    ide_command: studio "${WORKTREE_PATH}" # per-profile override
```

- **Empty string disables the key.** `ide_command: ""` (top-level or per-profile) makes `d` do nothing and show `No ide_command configured`.

## Built-in File Copies

When creating a new worktree, `idow` automatically copies these gitignored files from the main repo root to the new worktree (if they exist). This happens before any `post_workspace_init` commands run.

| File                          | Purpose                                                        |
| ----------------------------- | -------------------------------------------------------------- |
| `.pappardelle.local.yml`      | Personal pappardelle overrides (keybindings, etc.)             |
| `.claude/settings.local.json` | Personal Claude Code settings (permissions, MCP servers, etc.) |

Both use `cp -n` (no-clobber), so existing files in the worktree are never overwritten. If the source file doesn't exist, it's silently skipped.

`CLAUDE.local.md` is linked rather than copied: the new worktree gets a symlink to the main checkout's file, so notes an agent adds from any worktree land in that one file. An existing `CLAUDE.local.md` in the worktree is left alone, and if git doesn't already ignore the name, idow adds it to the repository's `info/exclude` so the link is never committed.

These copies and the link are built into the `idow` script itself — you don't need to configure them in `post_workspace_init`.

## Post-Workspace-Init Commands

The `post_workspace_init` section defines commands to run after a git worktree is created (and after the built-in file copies above). Without this section, `create-worktree.sh` only creates the branch — no env setup or dependency installation beyond the built-in copies.

> **Backwards compatibility:** `post_worktree_init` is still accepted as an alias. If both are present at the same level, validation will report an error.

Commands use the same `CommandConfig` format as profile commands, with full template variable support.

### Global Post-Workspace-Init

```yaml
post_workspace_init:
  - name: 'Copy .env'
    run: 'cp -n ${REPO_ROOT}/.env ${WORKTREE_PATH}/.env 2>/dev/null || true'
  - name: 'Set PORT'
    run: "sed -i '' 's/^PORT=.*/PORT=5${ISSUE_NUMBER}/' ${WORKTREE_PATH}/.env"
  - name: 'Install dependencies'
    run: 'cd ${WORKTREE_PATH} && uv sync --quiet'
    continue_on_error: true
```

### Per-Profile Post-Workspace-Init

Profiles can also define `post_workspace_init` commands that run _after_ the global ones. This is useful for profile-specific setup like generating project files, fetching iOS provisioning profiles, or any one-time worktree bootstrapping that the skill itself shouldn't own.

```yaml
profiles:
  stardust-jams:
    post_workspace_init:
      - name: 'Generate Xcode project'
        run: 'cd ${WORKTREE_PATH}/_ios/stardust-jams && xcodegen generate'
```

Global commands always run first, then profile-specific commands. Both use the same `CommandConfig` format.

> **Note:** TODO checklist seeding (e.g. `/do-*` skills copying `TODO-TEMPLATE.md` → `TODO.md`) is now owned by the skill itself via a `## Setup` section in its `SKILL.md` — no `post_workspace_init` entry required. See `examples/skills/do/SKILL.md` for the canonical pattern.

Each command entry uses the `CommandConfig` structure:

| Field               | Type      | Default  | Description                                               |
| ------------------- | --------- | -------- | --------------------------------------------------------- |
| `name`              | `string`  | Required | Human-readable name for logging                           |
| `run`               | `string`  | Required | Command to execute (supports template variables)          |
| `continue_on_error` | `boolean` | `false`  | If true, subsequent commands still run even if this fails |
| `background`        | `boolean` | `false`  | If true, run command in background without waiting        |

### Example: Python project

```yaml
post_workspace_init:
  - name: 'Copy .env'
    run: 'cp -n ${REPO_ROOT}/.env ${WORKTREE_PATH}/.env 2>/dev/null || true'
  - name: 'Set PORT'
    run: "sed -i '' 's/^PORT=.*/PORT=5${ISSUE_NUMBER}/' ${WORKTREE_PATH}/.env"
  - name: 'Install dependencies'
    run: 'cd ${WORKTREE_PATH} && uv sync --quiet'
    continue_on_error: true
```

### Example: Node.js project

```yaml
post_workspace_init:
  - name: 'Copy env files'
    run: 'cp -n ${REPO_ROOT}/.env ${WORKTREE_PATH}/.env 2>/dev/null; cp -n ${REPO_ROOT}/.env.local ${WORKTREE_PATH}/.env.local 2>/dev/null || true'
  - name: 'Install dependencies'
    run: 'cd ${WORKTREE_PATH} && npm install'
    continue_on_error: true
```

### Example: Minimal (no setup)

```yaml
# Omit the post_workspace_init section entirely — just creates the branch
```

## Pre-Workspace-Deinit Commands

The `pre_workspace_deinit` section defines commands to run **before** a workspace is deleted from the Pappardelle TUI or closed with `pappardelle close`. If any command fails (without `continue_on_error: true`), the deletion is aborted and the space stays open: the TUI shows an error message, and `pappardelle close` names the failed command and exits 1.

This is useful for cleanup tasks like closing tracker issues, removing git worktrees from disk, or any other teardown that should happen before the space disappears from the TUI.

### Global Pre-Workspace-Deinit

```yaml
pre_workspace_deinit:
  - name: 'Close issue'
    run: 'linctl issue update ${ISSUE_KEY} --state Done'
    continue_on_error: true
  - name: 'Remove worktree'
    run: 'git worktree remove ${WORKTREE_PATH} --force'
    continue_on_error: true
```

### Per-Profile Pre-Workspace-Deinit

Profiles can also define `pre_workspace_deinit` commands that run _after_ the global ones.

```yaml
profiles:
  ios-app:
    pre_workspace_deinit:
      - name: 'Delete QA simulator'
        run: 'xcrun simctl delete QA-${ISSUE_KEY}'
        continue_on_error: true
```

Uses the same `CommandConfig` format and template variables as `post_workspace_init`.

## Terminal Configuration

The `terminal` section configures which terminal application opens a workspace.

```yaml
terminal:
  app: 'auto' # auto | iTerm | Ghostty | <any app name>
```

## Lifecycle Hooks

The `hooks` section defines commands that run at specific points during workspace setup.

```yaml
hooks:
  post_workspace_create:
    - name: 'Run setup script'
      run: 'cd ${WORKTREE_PATH} && ./setup.sh'
      continue_on_error: true
      background: false
```

### Hook Points

| Hook                    | When it Runs                                                                                        |
| ----------------------- | --------------------------------------------------------------------------------------------------- |
| `post_workspace_create` | After workspace setup is complete (worktree created, PR created, apps opened), before final summary |

### Hook Command Fields

Each hook entry uses the same `CommandConfig` structure as profile commands:

| Field               | Type      | Default  | Description                                                |
| ------------------- | --------- | -------- | ---------------------------------------------------------- |
| `name`              | `string`  | Required | Human-readable name for logging                            |
| `run`               | `string`  | Required | Command to execute (supports template variables)           |
| `continue_on_error` | `boolean` | `false`  | If true, workspace setup continues even if this hook fails |
| `background`        | `boolean` | `false`  | If true, run command in background without waiting         |

### Available Template Variables in Hooks

All standard template variables are available: `${SCRIPT_DIR}`, `${WORKTREE_PATH}`, `${ISSUE_KEY}`, `${REPO_ROOT}`, `${REPO_NAME}`, `${PR_URL}`, plus any profile `vars`.

## Local Overrides (`.pappardelle.local.yml`)

You can create a `.pappardelle.local.yml` file in the same directory as `.pappardelle.yml` for personal keybinding overrides. This file is gitignored so it won't create noise in version control.

The local file uses the same schema and is merged key by key over `.pappardelle.yml`, so any setting (such as `sous_chef.key`) can be overridden there. The `keybindings` section is merged by key, with three operations:

- **Add**: Keybindings with keys not in the base config are added
- **Override**: Keybindings whose key matches a base keybinding replace it entirely
- **Disable**: Keybindings with `disabled: true` remove that key from the active set

```yaml
# .pappardelle.local.yml — personal overrides (gitignored)
keybindings:
  # Add a personal binding
  - key: 'V'
    name: 'Open in VS Code'
    run: 'code ${WORKTREE_PATH}'
  # Override the repo-wide X binding
  - key: 'X'
    name: 'Open in Nova'
    run: 'nova ${WORKTREE_PATH}'
  # Disable a binding I don't use
  - key: 'r'
    disabled: true
```

Reserved keys (`j`, `k`, `n`, `q`, `?`) remain blocked in both files. Duplicate detection applies across the merged result.

If the local file has syntax errors, config loading fails with an error message mentioning the local file.

## Custom Keybindings

The `keybindings` section defines custom keyboard shortcuts that execute bash commands in the context of the currently selected workspace's worktree directory.

```yaml
keybindings:
  - key: 'b'
    name: 'Build iOS app'
    run: 'cd ${WORKTREE_PATH}/${IOS_APP_DIR} && xcodebuild build'
  - key: 't'
    name: 'Run tests'
    run: 'cd ${WORKTREE_PATH} && uv run pytest'
  - key: 'a'
    name: 'Address PR feedback'
    send_skill: address-pr-feedback
  - key: 'c'
    name: 'Compact'
    send_to_claude: '/compact'
```

### Keybinding Fields

| Field            | Type     | Description                                                                                                         |
| ---------------- | -------- | ------------------------------------------------------------------------------------------------------------------- |
| `key`            | `string` | Single character key to bind (must not conflict with built-in shortcuts)                                            |
| `name`           | `string` | Human-readable name shown in help overlay and status messages                                                       |
| `run`            | `string` | Command to execute (supports template variables).                                                                   |
| `send_to_claude` | `string` | Text to send to the agent pane as-is (sent with Enter).                                                             |
| `send_skill`     | `string` | Skill to run in the agent pane, named without its prefix. The space's agent profile's `skill_prefix` goes in front. |

Each keybinding sets exactly one of `run`, `send_to_claude` and `send_skill`.

### Reserved Keys

The following keys are reserved for built-in shortcuts and cannot be used for custom keybindings:

`j`, `k`, `n`, `q`, `?`

These keys have built-in defaults that a custom keybinding **may** override (the custom binding replaces the default action entirely, and `disabled: true` suppresses the default without adding a replacement):

`g`, `i`, `d`, `o`, `e`, `p`, `K`, `s`, `x`

Additionally, `Enter` and `Delete` are reserved but use special key codes (not single characters).

### Behavior

- **`run` keybindings**: Commands run with `cwd` set to the selected workspace's worktree path. Status is shown in the header: "Running: {name}..." then "✓ {name} ({time})" or "✗ {name} failed". Only one custom command can run at a time. Template variables are expanded using the selected workspace's context.
- **`send_to_claude` keybindings**: Text is sent directly to the agent pane (with Enter). Any partial input in the agent prompt is cleared first. Useful for an agent's own commands like `/compact`.
- **`send_skill` keybindings**: Like `send_to_claude`, with the skill prefix of the agent running in the space, so `address-pr-feedback` reaches claude as `/address-pr-feedback` and codex as `$address-pr-feedback`. The running agent is the space's last-run agent profile (see [Session resume](#session-resume)), which covers an override from the picker; with none recorded, the space's profile decides.
- Custom keybindings appear in the help overlay (`?`) under a "Custom Commands" section. `send_to_claude` and `send_skill` keybindings show "→ agent" to indicate they target the agent pane.

### Template Variables in Keybindings

All standard template variables are available: `${WORKTREE_PATH}`, `${ISSUE_KEY}`, `${REPO_ROOT}`, `${REPO_NAME}`, `${SCRIPT_DIR}`, `${VCS_LABEL}`, plus any profile `vars`.

Profile-specific variables (like `IOS_APP_DIR`) are resolved by matching the issue's tracker project against `tracker_projects`, then falling back to keyword matching against the issue title. If no match is found, the default profile is used.

# Linking published branches

After creating or reusing a PR/MR, run `pappardelle link-pr <url>` from its source repository. For a nested repository, add `--workspace <outer-workspace-root>`. GitHub URLs are verified with `gh`; GitLab URLs with `glab`. The PR/MR must be open and its source repository must match the checkout's origin.

The command saves a PR link in the [state database](#state-database) for the open space whose worktree the workspace is, whatever its branch is called, including host, source project, local branch, published branch, URL and number. Rail polling uses the published branch for the matching host, source project and local branch; other repositories keep their discovered branches. Running the command again updates the existing mapping. Switching local branches stops applying the old mapping. Existing status and profile fields are preserved.

Agent workflow rule: after a successful PR/MR creation or reuse, run `link-pr` before reporting completion. For multi-repository workspaces, link each repository separately. Report a linking failure explicitly; the PR/MR itself remains intact.
