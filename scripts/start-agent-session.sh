#!/bin/bash

# start-agent-session.sh - Ensure agent and companion tmux sessions exist for an issue
#
# Usage: start-agent-session.sh --issue-key <KEY> --repo-name <NAME> --worktree <PATH> [--backend <NAME>] [--agent-session <NAME> --companion-session <NAME> --legacy-agent-session <NAME>] [--init-cmd <CMD>] [--no-prompt] [--companion-command <CMD>] [--no-agent] [--relaunch-agent <ID>] [--skip-permissions] [--agent-command <CMD>] [--agent-args <ARGS>] [--agent-resume-args <ARGS>] [--agent-prompt-args <TEMPLATE>] [--agent-is-claude <true|false>] [--agent-launch-flags <FLAGS>] [--agent-env <NAME=VALUE>]...
#
# Creates detached tmux sessions with the names `pappardelle space get` reports
# for the space:
#   --agent-session      — runs the configured agent (default: Claude Code)
#   --companion-session  — runs the companion command (default: gitui; see --companion-command)
#
# --backend: the backend idow resolved (tmux when omitted). Off tmux the
#            script builds the same agent command, then hands it to
#            `pappardelle --internal-runtime start-space`, and the session
#            names and PAPPARDELLE_TMUX_SOCKET are not needed.
#
# Idempotent: if sessions already exist, does nothing. A live
# --legacy-agent-session, the agent's name before it was renamed to agent-, is
# renamed to the agent name instead of being duplicated, preserving its
# running conversation.
# --companion-command: command for the companion pane (default "GIT_OPTIONAL_LOCKS=0 gitui").
#                      An empty string leaves a plain shell. Resolved per-profile by idow.
# --agent-env: NAME=VALUE set in the agent session's environment, from the agent
#              profile's env. Repeat for each variable.
# --no-agent: create sessions but don't launch the agent/companion command (for testing)
# --relaunch-agent <session id>: the agent session (tmux's #{session_id}) idow
#              found with its agent back at its shell. It is ended and made
#              again, unless it is no longer that session.
# --no-prompt: launch the agent without a prompt (idow's resume mode), so a
#              fresh launch after a failed or skipped resume starts idle.
#              Without it the prompt is "<init-cmd> <KEY>", or the key alone.
# --agent-prompt-args: how the prompt reaches the agent, with {prompt} standing
#                     in for it once (agy's "-i {prompt}"). Empty means the
#                     prompt is the last bare argument.
# --skip-permissions: pass --dangerously-skip-permissions to claude (claude agents only)
# --agent-launch-flags: the agent profile's model/effort flags, then (claude
#                     only) the deprecated claude.extra_args, already
#                     rendered and shell-quoted by resolve-agent-config.sh
#                     (e.g. "-m gpt-5.5 -c model_reasoning_effort=high").
#                     Empty or omitted means no flag at all (the agent's
#                     own default wins).
# --agent-command / --agent-args / --agent-resume-args / --agent-is-claude:
#                     the agent profile resolved by resolve-agent-config.sh
#                     (agent_profiles.<name> in .pappardelle.yml). --agent-is-claude
#                     (pre-trust, --name/model/effort/dsp injection) is
#                     required with --agent-command. Without --agent-command
#                     the built-in claude agent profile runs, resuming with
#                     --continue unless --agent-resume-args says otherwise.
#                     idow passes resume args with {session_id} already
#                     filled in, or empty when no session is recorded.

set -e
# Each pane gets a token of its own; one from the terminal this runs in is never passed on.
unset OSC7577_TOKEN

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STATUS_MONITOR=()
STATUS_GATE=""
RESUME_MONITOR_TOKEN=""
if [[ -x "${PAPPARDELLE_EXECUTABLE:-}" ]]; then
    STATUS_MONITOR=("$PAPPARDELLE_EXECUTABLE" --internal-status-monitor)
elif [[ -x "$SCRIPT_DIR/../dist/pappardelle" ]]; then
    # Direct idow launches use the compiled monitor, which never loads the
    # workspace's .env or bunfig.toml and needs no Bun on PATH.
    STATUS_MONITOR=("$SCRIPT_DIR/../dist/pappardelle" --internal-status-monitor)
fi

ISSUE_KEY=""
REPO_NAME=""
WORKTREE_PATH=""
BACKEND="tmux"
AGENT_SESSION=""
COMPANION_SESSION=""
LEGACY_AGENT_SESSION=""
INIT_CMD=""
NO_AGENT=false
RELAUNCH_AGENT_SESSION_ID=""
SKIP_PERMISSIONS=false
AGENT_COMMAND=""
AGENT_ARGS=""
AGENT_RESUME_ARGS=""
AGENT_RESUME_ARGS_SET=false
AGENT_PROMPT_ARGS=""
NO_PROMPT=false
AGENT_IS_CLAUDE=""
PROFILE_LAUNCH_FLAGS=""
AGENT_PROFILE_ENV=()
RUNTIME_ENV_ARGS=()
# Default mirrors DEFAULT_COMPANION_COMMAND in pappardelle/source/config.ts.
# An empty value (passed explicitly via --companion-command "") leaves a plain
# shell; the non-empty default means the companion command is sent.
COMPANION_COMMAND="GIT_OPTIONAL_LOCKS=0 gitui"

while [[ $# -gt 0 ]]; do
    case $1 in
        --issue-key)
            ISSUE_KEY="$2"
            shift 2
            ;;
        --repo-name)
            REPO_NAME="$2"
            shift 2
            ;;
        --worktree)
            WORKTREE_PATH="$2"
            shift 2
            ;;
        --backend)
            BACKEND="$2"
            shift 2
            ;;
        --agent-session)
            AGENT_SESSION="$2"
            shift 2
            ;;
        --companion-session)
            COMPANION_SESSION="$2"
            shift 2
            ;;
        --legacy-agent-session)
            LEGACY_AGENT_SESSION="$2"
            shift 2
            ;;
        --init-cmd)
            INIT_CMD="$2"
            shift 2
            ;;
        --companion-command)
            COMPANION_COMMAND="$2"
            shift 2
            ;;
        --no-agent)
            NO_AGENT=true
            shift
            ;;
        --relaunch-agent)
            RELAUNCH_AGENT_SESSION_ID="$2"
            shift 2
            ;;
        --skip-permissions)
            SKIP_PERMISSIONS=true
            shift
            ;;
        --agent-command)
            AGENT_COMMAND="$2"
            shift 2
            ;;
        --agent-args)
            AGENT_ARGS="$2"
            shift 2
            ;;
        --agent-resume-args)
            AGENT_RESUME_ARGS="$2"
            AGENT_RESUME_ARGS_SET=true
            shift 2
            ;;
        --agent-prompt-args)
            AGENT_PROMPT_ARGS="$2"
            shift 2
            ;;
        --no-prompt)
            NO_PROMPT=true
            shift
            ;;
        --agent-launch-flags)
            PROFILE_LAUNCH_FLAGS="$2"
            shift 2
            ;;
        --agent-is-claude)
            AGENT_IS_CLAUDE="$2"
            shift 2
            ;;
        --agent-env)
            AGENT_PROFILE_ENV+=(-e "$2")
            RUNTIME_ENV_ARGS+=(--env "$2")
            shift 2
            ;;
        *)
            echo "Error: Unknown option: $1" >&2
            exit 1
            ;;
    esac
done

if [[ -z "$ISSUE_KEY" ]]; then
    echo "Error: --issue-key is required" >&2
    exit 1
fi

if [[ -z "$REPO_NAME" ]]; then
    echo "Error: --repo-name is required" >&2
    exit 1
fi

if [[ -z "$WORKTREE_PATH" ]]; then
    echo "Error: --worktree is required" >&2
    exit 1
fi

if [[ -z "$AGENT_COMMAND" ]]; then
    AGENT_COMMAND="claude"
    AGENT_IS_CLAUDE="true"
    [[ "$AGENT_RESUME_ARGS_SET" == true ]] || AGENT_RESUME_ARGS="--continue"
elif [[ "$AGENT_IS_CLAUDE" != "true" && "$AGENT_IS_CLAUDE" != "false" ]]; then
    echo "Error: --agent-command requires --agent-is-claude true|false" >&2
    exit 1
fi

# Pre-trust the worktree directory for Claude Code (skipped for other agents:
# the trust dialog is a Claude Code behavior). A config that can't be parsed
# is left alone: the rest of it is the user's own settings.
# Claude Code stores workspace trust in ~/.claude.json under projects.<path>.hasTrustDialogAccepted
# Without this, every new worktree triggers a "do you trust this folder?" prompt
# This trust dialog was introduced in Claude Code v2.1.53 for directories with risky project settings
# (e.g. .claude/commands/ with Bash tool access, hooks, etc.)
if [[ "$AGENT_IS_CLAUDE" == "true" ]]; then
    python3 -c "
import json, os, sys
config_path = os.environ.get('PAPPARDELLE_CLAUDE_CONFIG_PATH', os.path.expanduser('~/.claude.json'))
try:
    with open(config_path, encoding='utf-8-sig') as f:
        config = json.load(f)
except FileNotFoundError:
    config = {}
except (OSError, UnicodeDecodeError, json.JSONDecodeError):
    sys.exit(0)
if not isinstance(config, dict):
    sys.exit(0)
projects = config.setdefault('projects', {})
path = sys.argv[1]
if path not in projects:
    projects[path] = {}
if not projects[path].get('hasTrustDialogAccepted'):
    projects[path]['hasTrustDialogAccepted'] = True
    with open(config_path, 'w') as f:
        json.dump(config, f, indent=2)
" "$WORKTREE_PATH" 2>/dev/null || true
fi

# shellcheck source=scripts/agent-helpers.sh
source "$SCRIPT_DIR/agent-helpers.sh"

# Pre-trust the worktree directory for Antigravity CLI (agy).
# agy stores workspace trust in ~/.gemini/antigravity-cli/settings.json under trustedWorkspaces.
if is_agy_command "$AGENT_COMMAND"; then
    python3 -c '
import json, os, stat, sys, tempfile

settings_path = os.environ.get(
    "PAPPARDELLE_AGY_SETTINGS_PATH",
    os.path.expanduser("~/.gemini/antigravity-cli/settings.json"),
)
worktree = sys.argv[1]
target_path = settings_path
file_mode = 0o600
settings = {}
if os.path.exists(settings_path) or os.path.islink(settings_path):
    target_path = os.path.realpath(settings_path)
if os.path.exists(target_path):
    try:
        file_mode = stat.S_IMODE(os.stat(target_path).st_mode)
        with open(target_path, "r", encoding="utf-8-sig") as f:
            loaded = json.load(f)
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        sys.exit(0)
    if not isinstance(loaded, dict):
        sys.exit(0)
    settings = loaded

trusted = settings.get("trustedWorkspaces")
if trusted is None:
    trusted = []
elif not isinstance(trusted, list):
    sys.exit(0)
if worktree in trusted:
    sys.exit(0)
trusted.append(worktree)
settings["trustedWorkspaces"] = trusted

parent = os.path.dirname(os.path.abspath(target_path))
os.makedirs(parent, exist_ok=True)
fd, tmp_path = tempfile.mkstemp(prefix=".settings.", suffix=".tmp", dir=parent)
try:
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(settings, f, indent=2)
        f.write("\n")
    os.chmod(tmp_path, file_mode)
    os.replace(tmp_path, target_path)
except Exception:
    try:
        os.unlink(tmp_path)
    except OSError:
        pass
    raise
' "$WORKTREE_PATH" 2>/dev/null || true
fi

# Codex is attached to its app-server daemon, so its prompts are read and
# answered there (source/codex-daemon.ts). Without the daemon it launches
# in-process as before.
if [[ "$NO_AGENT" != true ]] && is_codex_command "$AGENT_COMMAND"; then
    # shellcheck source=scripts/state-cli.sh
    source "$SCRIPT_DIR/state-cli.sh"
    CODEX_REMOTE_ARGS="$(_pappardelle_internal --internal-codex-daemon codex-daemon-cli.ts \
        "$WORKTREE_PATH" "$AGENT_COMMAND" "${RUNTIME_ENV_ARGS[@]}" 2>/dev/null)" || CODEX_REMOTE_ARGS=""
    if [[ -n "$CODEX_REMOTE_ARGS" ]]; then
        AGENT_ARGS="${CODEX_REMOTE_ARGS}${AGENT_ARGS:+ $AGENT_ARGS}"
    fi
fi

# Claude agents get --dangerously-skip-permissions and --name set to the issue key so the session is findable via /resume
# and shows up in the terminal title. Other agents run `{command} {args}`
# plus their rendered launch flags. Flag order matches
# buildAgentResumeCommand() in source/agent-launch.ts and open-iterm-agent.sh:
#   command → --dangerously-skip-permissions → args → model/effort → extra args → --name
# Model/effort flags precede the resume args so a resume subcommand
# (codex's `resume`) still follows every flag.
# Agent args and launch flags arrive as ready-made shell words, so
# they're not quoted again.
AGENT_CMD="$AGENT_COMMAND"
if [[ "$AGENT_IS_CLAUDE" == "true" && "$SKIP_PERMISSIONS" == true ]]; then
    AGENT_CMD="${AGENT_CMD} --dangerously-skip-permissions"
fi
if [[ -n "$AGENT_ARGS" ]]; then
    AGENT_CMD="${AGENT_CMD} ${AGENT_ARGS}"
fi
if [[ -n "$PROFILE_LAUNCH_FLAGS" ]]; then
    AGENT_CMD="${AGENT_CMD} ${PROFILE_LAUNCH_FLAGS}"
fi
if [[ "$AGENT_IS_CLAUDE" == "true" ]]; then
    AGENT_CMD="${AGENT_CMD} --name $(printf '%q' "$ISSUE_KEY")"
fi

# The prompt template is split around {prompt} rather than
# substituted with ${//}: bash 5.2 expands & in a replacement, and
# quoting the replacement behaves differently in bash 3.2.
PROMPT_WORDS=""
if [[ "$NO_PROMPT" != true ]]; then
    if [[ -n "$INIT_CMD" ]]; then
        AGENT_ARG="${INIT_CMD} ${ISSUE_KEY}"
    else
        AGENT_ARG="${ISSUE_KEY}"
    fi
    PROMPT_WORDS=$(printf '%q' "$AGENT_ARG")
    if [[ -n "$AGENT_PROMPT_ARGS" ]]; then
        PROMPT_WORDS="${AGENT_PROMPT_ARGS%%\{prompt\}*}${PROMPT_WORDS}${AGENT_PROMPT_ARGS#*\{prompt\}}"
    fi
fi
LAUNCH_CMD="${AGENT_CMD}${PROMPT_WORDS:+ $PROMPT_WORDS}"
if [[ -n "$AGENT_RESUME_ARGS" ]]; then
    RESUME_CMD="${AGENT_CMD} ${AGENT_RESUME_ARGS}"
    if [[ -n "$INIT_CMD" ]]; then
        RESUME_CMD="${RESUME_CMD}${PROMPT_WORDS:+ $PROMPT_WORDS}"
    fi
    FINAL_CMD="${RESUME_CMD} || { printf '\\033[A\\033[2K'; [ ! -t 0 ]; } || ${LAUNCH_CMD}"
else
    FINAL_CMD="${LAUNCH_CMD}"
fi

# Every other backend starts the space through the binary, with the command
# tmux would have run, so a first prompt or resume reaches it the same way.
if [[ "$BACKEND" != tmux ]]; then
    # shellcheck source=scripts/state-cli.sh
    source "$SCRIPT_DIR/state-cli.sh"
    RUNTIME_ARGS=(start-space --repo "$REPO_NAME" --key "$ISSUE_KEY" --worktree "$WORKTREE_PATH"
        --companion-command "$COMPANION_COMMAND" "${RUNTIME_ENV_ARGS[@]}")
    if [[ "$NO_AGENT" == true ]]; then
        RUNTIME_ARGS+=(--no-agent)
    else
        RUNTIME_ARGS+=(-- "$FINAL_CMD")
    fi
    pappardelle_runtime "${RUNTIME_ARGS[@]}"
    exit 0
fi

if [[ -z "$AGENT_SESSION" || -z "$COMPANION_SESSION" || -z "$LEGACY_AGENT_SESSION" ]]; then
    echo "Error: --agent-session, --companion-session and --legacy-agent-session are required" >&2
    exit 1
fi

# Session lookups use `=NAME` targets: a bare name falls back to prefix
# matching when no session has it exactly, so STA-1's checks would find (and
# the legacy rename would take) STA-12's sessions.

# Per-issue agent/companion sessions live on a dedicated tmux socket so the
# nested viewer pane in Pappardelle can attach without `TMUX=` (which would
# otherwise defeat $TMUX propagation to subprocesses like Claude Code's
# Agent Teams feature). See STA-860. idow exports the space's socket from
# `pappardelle space get`.
if [[ -z "${PAPPARDELLE_TMUX_SOCKET:-}" ]]; then
    echo "Error: PAPPARDELLE_TMUX_SOCKET is required: idow exports the space's socket from pappardelle space get" >&2
    exit 1
fi
TMUX_SOCKET_ARGS=(-L "$PAPPARDELLE_TMUX_SOCKET")
if [[ "$PAPPARDELLE_TMUX_SOCKET" == /* ]]; then
    TMUX_SOCKET_ARGS=(-S "$PAPPARDELLE_TMUX_SOCKET")
fi
STARTUP_GATE_OPTION="@pappardelle_startup_gate"

# Set on the tmux session rather than exported here: these sessions are created
# on a long-lived server that inherited its environment from whatever started
# it, so a plain export would never reach the panes. Claude Code's hooks read
# it to find the main checkout without walking back out of the worktree.
# PAPPARDELLE_SPACE names the space the pane belongs to, so a Claude started
# later in the pane by hand (a restart, `claude --resume` from another
# directory) still reports its status under this space, not under its cwd.
# PAPPARDELLE_REPO qualifies the status key: spaces of two repos can share a
# key, and every repo reports to the same status daemon.
# PAPPARDELLE_BACKEND tells the agent's hooks which backend runs the session,
# as sessionEnv() in source/spawn-env.ts does for the TUI's.
SESSION_ENV=(-e "PAPPARDELLE_REPO=$REPO_NAME" -e "PAPPARDELLE_SPACE=$ISSUE_KEY" -e "PAPPARDELLE_BACKEND=$BACKEND")
if [[ -n "${PAPPARDELLE_MAIN_REPO_ROOT:-}" ]]; then
    SESSION_ENV+=(-e "PAPPARDELLE_MAIN_REPO_ROOT=$PAPPARDELLE_MAIN_REPO_ROOT")
fi
# Only the agent session gets these, mirroring agentSessionEnv() in
# source/spawn-env.ts: Pi and agy report their status to the pane monitor only
# when asked.
AGENT_SESSION_ENV=("${AGENT_PROFILE_ENV[@]}")
# A profile that sets HOME would move the hooks' default database away from
# the one pappardelle reads, and the home pappardelle itself runs with.
for entry in "${AGENT_PROFILE_ENV[@]}"; do
    if [[ "$entry" == HOME=* ]]; then
        AGENT_SESSION_ENV+=(
            -e "PAPPARDELLE_STATE_DB=${PAPPARDELLE_STATE_DB:-$HOME/.pappardelle/state.db}"
            -e "PAPPARDELLE_USER_HOME=$HOME"
        )
        break
    fi
done
AGENT_SESSION_ENV+=(
    -e "PI_PROGRAM_STATUS=1"
    -e "AGY_CLI_OSC7501=on"
)

# Launches are handed to tmux as the pane's command rather than typed at a
# prompt, so they never land in the user's shell history (pappardelle-2i0).
# The trailing `:` stops the interactive shell from exec'ing its last command
# in place, so it hands the terminal back when it exits. Without it, bash 3.2
# (macOS /bin/sh and /bin/bash) starts the login shell outside the terminal's
# foreground process group, where it spins at 100% CPU and never reads input.
new_launch_session() {
    local session="$1" command="$2" pane="$3"
    shift 3
    local report_exit=0
    [[ "$session" == "$AGENT_SESSION" ]] && report_exit=1
    prepare_launch "$pane" "$command" "$report_exit"
    local pipe=()
    if [[ -n "$RESUME_PIPE" ]]; then
        pipe=(';' pipe-pane -o -t "=$session:" "$RESUME_PIPE")
    fi
    if [[ "$session" == "$AGENT_SESSION" && ${#STATUS_MONITOR[@]} -gt 0 ]]; then
        STATUS_GATE="pappardelle-status-$$"
        # Waits only while the session names the gate, so respawn-pane, which
        # runs the same command again, doesn't wait for a signal long sent.
        # shellcheck disable=SC2016 # expanded by the inner sh, not here
        new_inner_session "$session" "$@" \
            /bin/sh -c 'tmux "$1" "$2" if-shell -F -t "$TMUX_PANE" "$3" "wait-for $4"; shift 4; exec "$@"' sh "${TMUX_SOCKET_ARGS[@]}" \
            "#{==:#{${STARTUP_GATE_OPTION}},${STATUS_GATE}}" "$STATUS_GATE" \
            "${PANE_ARGV[@]}" \
            ';' set-option -t "=$session:" "$STARTUP_GATE_OPTION" "$STATUS_GATE" ||
            { discard_launch; return 1; }
    else
        new_inner_session "$session" "$@" "${PANE_ARGV[@]}" "${pipe[@]}" ||
            { discard_launch; return 1; }
    fi
    # Before the monitor can save: a launch's token is the pane's once it runs.
    if [[ -n "$RESUME_TOKEN_HASH" ]]; then
        "${STATUS_MONITOR[@]}" commit "$REPO_NAME" "$ISSUE_KEY" "$pane" "$RESUME_TOKEN_HASH" || true
    fi
}

# A launch whose pane was never made leaves its records for the next one, and
# none of its one-shot files. They share the monitor token file's name
# (preparePaneLaunch in resume-launch.ts).
discard_launch() {
    [[ -n "$RESUME_MONITOR_TOKEN" ]] || return 0
    local launch="${RESUME_MONITOR_TOKEN%.monitor-token}"
    rm -f "$launch.token" "$launch.monitor-token" "$launch.restore"
}

# A resumable pane's argv, from the binary, which also gives it a fresh
# OSC 7577 token and the record it restores (see resume-launch-cli.ts). Sets
# PANE_ARGV, RESUME_MONITOR_TOKEN, RESUME_TOKEN_HASH and RESUME_PIPE. Without the binary the
# pane gets the plain handoff and no token.
prepare_launch() {
    local pane="$1" command="$2" report_exit="$3" word index=0
    PANE_ARGV=()
    RESUME_MONITOR_TOKEN=""
    RESUME_TOKEN_HASH=""
    RESUME_PIPE=""
    if [[ ${#STATUS_MONITOR[@]} -gt 0 ]]; then
        while IFS= read -r -d '' word; do
            case $index in
                0) RESUME_MONITOR_TOKEN="$word" ;;
                1) RESUME_TOKEN_HASH="$word" ;;
                2) RESUME_PIPE="$word" ;;
                *) PANE_ARGV+=("$word") ;;
            esac
            index=$((index + 1))
        done < <("${STATUS_MONITOR[@]}" prepare "$REPO_NAME" "$ISSUE_KEY" "$pane" "$WORKTREE_PATH" "$report_exit" "$command" 2>/dev/null)
    fi
    if [[ ${#PANE_ARGV[@]} -eq 0 ]]; then
        RESUME_MONITOR_TOKEN=""
        RESUME_TOKEN_HASH=""
        RESUME_PIPE=""
        # An empty command leaves a plain shell, as without the binary.
        [[ -n "$command" ]] || return 0
        # shellcheck disable=SC2016 # expanded by the inner sh, not here
        local handoff='"$1" -ic "$2$(printf "\n:")"; exec "$1" -l'
        if [[ "$report_exit" == 1 ]]; then
            # shellcheck disable=SC2016 # expanded by the inner sh, not here
            handoff='"$1" -ic "$2$(printf "\n:")"; printf "\033]133;A\007"; exec "$1" -l'
        fi
        PANE_ARGV=(/bin/sh -c "$handoff" sh "${SHELL:-/bin/sh}" "$command")
    fi
}

# Sizes a session made detached. Below tmux 3.6 it starts at the size of some
# attached client, whatever default-size or -x and -y say; see defaultSizeArgs
# and BEFORE_TMUX_3_6 in source.
BEFORE_TMUX_3_6='#{m/r:^(3\.[45]|next-3\.[456]),#{version}}'
RESIZE_TO_DEFAULT='resize-window -t #{window_id} -x #{s/x.*//:default-size} -y #{s/.*x//:default-size} ; set-option -wu -t #{window_id} window-size'

# The command that starts the inner server sets the server's working
# directory. Started from a worktree that is later removed, tmux next-3.9
# starts every later session in that deleted directory, even with -c.
new_inner_session() {
    local session="$1"
    shift
    # Viewer panes nest the session under the rail, so its status bar is hidden.
    # tmux expands formats in -c, so a # in the worktree path is doubled.
    # The user's tmux.conf may turn on destroy-unattached or exit-unattached,
    # which kill agents no client is viewing, and exit-empty (on by default)
    # makes a space started as the last one closes race the server's exit;
    # see INNER_SERVER_KEEP_ALIVE_ARGS in source/tmux.ts.
    local resize
    printf -v resize 'run-shell -C -t %q %q' "=$session:" "$RESIZE_TO_DEFAULT"
    (cd "$HOME" && tmux "${TMUX_SOCKET_ARGS[@]}" new-session -d -s "$session" -c "${WORKTREE_PATH//#/##}" "${SESSION_ENV[@]}" "$@" \; \
        set-option -t "=$session:" status off \; \
        set-option -g destroy-unattached off \; \
        set-option -s exit-unattached off \; \
        set-option -s exit-empty off \; \
        if-shell -F "$BEFORE_TMUX_3_6" "$resize")
}

# A live legacy claude-<REPO>-<KEY> session is the same space mid-upgrade:
# idow can run before the TUI restarts and migrates it. Rename it in place
# (panes and running processes survive a rename) rather than spawning a
# duplicate agent beside it. When both names exist, the legacy one is killed,
# as migrateLegacyAgentSessions() in source/tmux.ts does: pappardelle only
# attaches the agent- session.
if tmux "${TMUX_SOCKET_ARGS[@]}" has-session -t "=$LEGACY_AGENT_SESSION:" 2>/dev/null; then
    if tmux "${TMUX_SOCKET_ARGS[@]}" has-session -t "=$AGENT_SESSION:" 2>/dev/null; then
        tmux "${TMUX_SOCKET_ARGS[@]}" kill-session -t "=$LEGACY_AGENT_SESSION:" 2>/dev/null || true
    else
        tmux "${TMUX_SOCKET_ARGS[@]}" rename-session -t "=$LEGACY_AGENT_SESSION:" "$AGENT_SESSION" 2>/dev/null || true
    fi
fi

if [[ -n "$RELAUNCH_AGENT_SESSION_ID" && "$NO_AGENT" != true ]]; then
    printf -v end_agent 'kill-session -t %q' "=$AGENT_SESSION:"
    tmux "${TMUX_SOCKET_ARGS[@]}" if-shell -F -t "=$AGENT_SESSION:" \
        "#{==:#{session_id},${RELAUNCH_AGENT_SESSION_ID}}" "$end_agent" '' 2>/dev/null || true
fi

if ! tmux "${TMUX_SOCKET_ARGS[@]}" has-session -t "=$AGENT_SESSION:" 2>/dev/null; then
    if [[ "$NO_AGENT" == true ]]; then
        new_inner_session "$AGENT_SESSION" "${AGENT_SESSION_ENV[@]}"
    else
        new_launch_session "$AGENT_SESSION" "$FINAL_CMD" agent "${AGENT_SESSION_ENV[@]}"
    fi
fi

if [[ ${#STATUS_MONITOR[@]} -gt 0 ]]; then
    # A new agent pane's monitor also keeps its resume records.
    resume_args=()
    [[ -n "$RESUME_MONITOR_TOKEN" ]] && resume_args=("$RESUME_MONITOR_TOKEN")
    "${STATUS_MONITOR[@]}" attach "$REPO_NAME" "$ISSUE_KEY" "$AGENT_SESSION" "$PAPPARDELLE_TMUX_SOCKET" "${resume_args[@]}" || true
fi
STATUS_GATE="$(tmux "${TMUX_SOCKET_ARGS[@]}" show-option -qv -t "=$AGENT_SESSION:" "$STARTUP_GATE_OPTION")"
if [[ -n "$STATUS_GATE" ]]; then
    printf -v gate_release 'wait-for -S %q ; set-option -u -t %q %q' "$STATUS_GATE" "=$AGENT_SESSION:" "$STARTUP_GATE_OPTION"
    tmux "${TMUX_SOCKET_ARGS[@]}" if-shell -F -t "=$AGENT_SESSION:" \
        "#{==:#{${STARTUP_GATE_OPTION}},${STATUS_GATE}}" "$gate_release" ''
fi

# Ensure companion tmux session (default: gitui; overridable via --companion-command).
# An empty command leaves a plain shell.
if ! tmux "${TMUX_SOCKET_ARGS[@]}" has-session -t "=$COMPANION_SESSION:" 2>/dev/null; then
    if [[ "$NO_AGENT" != true && ( -n "$COMPANION_COMMAND" || ${#STATUS_MONITOR[@]} -gt 0 ) ]]; then
        new_launch_session "$COMPANION_SESSION" "$COMPANION_COMMAND" main
    else
        new_inner_session "$COMPANION_SESSION"
    fi
    # `pappardelle companion` addresses panes by name; the first one is main.
    tmux "${TMUX_SOCKET_ARGS[@]}" set-option -p -t "=$COMPANION_SESSION:" @pappa_pane main 2>/dev/null || true
fi
