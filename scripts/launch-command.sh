#!/usr/bin/env bash
# shellcheck disable=SC2034 # the scripts that source this read what it sets
#
# What start-agent-session.sh and the three terminal launchers
# (open-iterm-agent.sh, open-ghostty-agent.sh, open-default-terminal-agent.sh)
# share: the options that say what to launch, and the commands built from them.

ISSUE_KEY=""
REPO_NAME=""
WORKTREE_PATH=""
AGENT_SESSION=""
COMPANION_SESSION=""
# Default mirrors DEFAULT_COMPANION_COMMAND in source/config.ts. An empty value
# leaves a plain shell.
COMPANION_COMMAND="GIT_OPTIONAL_LOCKS=0 gitui"
SKIP_PERMISSIONS=false
# start-agent-session.sh's header says what these options mean.
AGENT_COMMAND=""
AGENT_ARGS=""
AGENT_RESUME_ARGS=""
AGENT_RESUME_ARGS_SET=false
AGENT_PROMPT_ARGS=""
AGENT_IS_CLAUDE=""
PROFILE_LAUNCH_FLAGS=""
INIT_CMD=""
NO_PROMPT=false

# Only the terminal launchers take these.
PRINT_LAUNCH_FLAGS=false
PRINT_COMMAND=false

launch_error() {
    echo "Error: $1" >&2
    exit 1
}

# parse_launch_option "$@": reads the option the arguments start with and sets
# OPTION_WORDS to how many of them it took.
parse_launch_option() {
    OPTION_WORDS=2
    case $1 in
        --issue-key) ISSUE_KEY="$2" ;;
        --repo-name) REPO_NAME="$2" ;;
        --worktree) WORKTREE_PATH="$2" ;;
        --agent-session) AGENT_SESSION="$2" ;;
        --companion-session) COMPANION_SESSION="$2" ;;
        --companion-command) COMPANION_COMMAND="$2" ;;
        --skip-permissions) SKIP_PERMISSIONS=true; OPTION_WORDS=1 ;;
        --agent-command) AGENT_COMMAND="$2" ;;
        --agent-args) AGENT_ARGS="$2" ;;
        --agent-resume-args) AGENT_RESUME_ARGS="$2"; AGENT_RESUME_ARGS_SET=true ;;
        --agent-prompt-args) AGENT_PROMPT_ARGS="$2" ;;
        --agent-is-claude) AGENT_IS_CLAUDE="$2" ;;
        --agent-launch-flags) PROFILE_LAUNCH_FLAGS="$2" ;;
        --init-cmd) INIT_CMD="$2" ;;
        --no-prompt) NO_PROMPT=true; OPTION_WORDS=1 ;;
        *) launch_error "Unknown option: $1" ;;
    esac
}

# The same for a terminal launcher, which also takes the two options that print
# what it would launch.
parse_terminal_option() {
    case $1 in
        --print-launch-flags) PRINT_LAUNCH_FLAGS=true; OPTION_WORDS=1 ;;
        --print-command) PRINT_COMMAND=true; OPTION_WORDS=1 ;;
        *) parse_launch_option "$@" ;;
    esac
}

# Without --agent-command the built-in claude agent profile runs.
check_launch_options() {
    [[ -n "$ISSUE_KEY" ]] || launch_error "--issue-key is required"
    [[ -n "$REPO_NAME" ]] || launch_error "--repo-name is required"
    [[ -n "$WORKTREE_PATH" ]] || launch_error "--worktree is required"
    if [[ -z "$AGENT_COMMAND" ]]; then
        AGENT_COMMAND="claude"
        AGENT_IS_CLAUDE="true"
        [[ "$AGENT_RESUME_ARGS_SET" == true ]] || AGENT_RESUME_ARGS="--continue"
    elif [[ "$AGENT_IS_CLAUDE" != "true" && "$AGENT_IS_CLAUDE" != "false" ]]; then
        launch_error "--agent-command requires --agent-is-claude true|false"
    fi
}

# Sets TMUX_SOCKET_ARGS to the flag and socket of the space's tmux server, by
# statusSocketFlag's rule (source/program-status-monitor.ts): a path takes -S.
resolve_tmux_socket() {
    [[ -n "${PAPPARDELLE_TMUX_SOCKET:-}" ]] ||
        launch_error "PAPPARDELLE_TMUX_SOCKET is required: idow exports the space's socket from pappardelle space get"
    TMUX_SOCKET_ARGS=(-L "$PAPPARDELLE_TMUX_SOCKET")
    if [[ "$PAPPARDELLE_TMUX_SOCKET" == /* ]]; then
        TMUX_SOCKET_ARGS=(-S "$PAPPARDELLE_TMUX_SOCKET")
    fi
}

# For a word that goes inside a line quoted once more: '...' reads the same in
# every shell, where %q can write bash's own $'...'.
single_quoted() {
    local escaped="'\\''"
    printf "'%s'" "${1//\'/$escaped}"
}

# For the command tmux is given as it is: a word that needs no quotes stays
# bare, so the command reads as it would be typed.
bash_quoted() {
    printf '%q' "$1"
}

# build_agent_words <quoting function>: sets the words that follow the agent
# command, for the shell that runs it. LAUNCH_FLAGS and NAME_FLAG start with a
# space when they are not empty. PROMPT_WORDS, a fresh launch's prompt, and
# RESUME_PROMPT_WORDS, a resume attempt's, don't.
#
# The order matches buildAgentResumeCommand() in source/agent-launch.ts:
# --dangerously-skip-permissions, args, launch flags, --name. Resume args come
# after all of them, so a resume subcommand (codex's resume) follows every
# flag. Only claude agents get the first and the last; --name makes the session
# findable via /resume and shows in the terminal title. Args and launch flags
# arrive as ready-made shell words, so they are not quoted again.
build_agent_words() {
    local quote="$1" template="$AGENT_PROMPT_ARGS"
    LAUNCH_FLAGS=""
    NAME_FLAG=""
    PROMPT_WORDS=""
    if [[ "$AGENT_IS_CLAUDE" == "true" ]]; then
        if [[ "$SKIP_PERMISSIONS" == true ]]; then
            LAUNCH_FLAGS=" --dangerously-skip-permissions"
        fi
        NAME_FLAG=" --name $("$quote" "$ISSUE_KEY")"
    fi
    LAUNCH_FLAGS="${LAUNCH_FLAGS}${AGENT_ARGS:+ $AGENT_ARGS}${PROFILE_LAUNCH_FLAGS:+ $PROFILE_LAUNCH_FLAGS}"
    if [[ "$NO_PROMPT" != true ]]; then
        [[ -n "$template" ]] || template='{prompt}'
        # Split around {prompt} rather than substituted with ${//}: bash 5.2
        # expands & in a replacement, and quoting the replacement behaves
        # differently in bash 3.2.
        PROMPT_WORDS="${template%%\{prompt\}*}$("$quote" "${INIT_CMD:+$INIT_CMD }$ISSUE_KEY")${template#*\{prompt\}}"
    fi
    # The key alone says nothing new to a resumed conversation.
    RESUME_PROMPT_WORDS="${INIT_CMD:+$PROMPT_WORDS}"
}

# Between a resume attempt and the fresh launch that follows when it fails, as
# resumeOrLaunch() in source/config-launch-flags.ts writes it.
RESUME_FALLBACK=" || { printf '\\033[A\\033[2K'; [ ! -t 0 ]; } || "

# The script that runs a pane's command, for `sh -c` with the user's shell and
# the command as arguments: that shell runs it, then a login shell takes over.
# The trailing `:` stops the interactive shell from exec'ing its last command
# in place, so it hands the terminal back when it exits. Without it, bash 3.2
# (macOS /bin/sh and /bin/bash) starts the login shell outside the terminal's
# foreground process group, where it spins at 100% CPU and never reads input.
# shellcheck disable=SC2016 # expanded by the pane's sh, not here
PANE_HANDOFF='"$1" -ic "$2$(printf "\n:")"; exec "$1" -l'

# Checks a terminal launcher's options and sets AGENT_LINE and COMPANION_LINE,
# the lines its two panes run. With a --print option it prints what was asked
# for and exits instead.
prepare_terminal_launch() {
    check_launch_options
    [[ -n "$AGENT_SESSION" && -n "$COMPANION_SESSION" ]] ||
        launch_error "--agent-session and --companion-session are required"
    resolve_tmux_socket
    build_agent_words single_quoted
    if [[ "$PRINT_LAUNCH_FLAGS" == true ]]; then
        printf '%s\n' "$LAUNCH_FLAGS"
        exit 0
    fi
    build_terminal_lines
    if [[ "$PRINT_COMMAND" == true ]]; then
        printf '%s\n%s\n' "$AGENT_LINE" "$COMPANION_LINE"
        exit 0
    fi
}

# attach_line <session>: creates the session or attaches to it, in the worktree
# and with the pane titled. The sessions live on a tmux server of their own, so
# a pane inside the user's tmux can attach without TMUX= (STA-860).
attach_line() {
    local tmux_command
    printf -v tmux_command 'tmux %s %q' "${TMUX_SOCKET_ARGS[@]}"
    printf '%s' "cd $(single_quoted "$WORKTREE_PATH") && printf '\\033]0;%s\\007' $(single_quoted "$ISSUE_KEY") && $tmux_command new-session -A -s $(single_quoted "$1")"
}

# Each line crosses two shells: the pane's, then the one tmux runs the session's
# command in. The agent's words go through the first in single-quoted variables
# that it expands after it has read its quotes, so a quote or $() in a config
# value or the prompt is only ever read by the second.
build_terminal_lines() {
    # shellcheck disable=SC2016 # expanded by the pane's shell, not here
    local agent='$AGENT_CMD$AGENT_FLAGS$AGENT_NAME' prompt="" resume_prompt="" resume=""
    local assignments
    assignments="AGENT_CMD=$(single_quoted "$AGENT_COMMAND"); AGENT_FLAGS=$(single_quoted "$LAUNCH_FLAGS"); AGENT_RESUME=$(single_quoted "${AGENT_RESUME_ARGS:+ $AGENT_RESUME_ARGS}"); AGENT_NAME=$(single_quoted "$NAME_FLAG"); "
    if [[ -n "$PROMPT_WORDS" ]]; then
        assignments="${assignments}AGENT_PROMPT_WORDS=$(single_quoted "$PROMPT_WORDS"); "
        # shellcheck disable=SC2016 # expanded by the pane's shell, not here
        prompt=' $AGENT_PROMPT_WORDS'
    fi
    if [[ -n "$RESUME_PROMPT_WORDS" ]]; then
        resume_prompt="$prompt"
    fi
    if [[ -n "$AGENT_RESUME_ARGS" ]]; then
        resume="${agent}\$AGENT_RESUME${resume_prompt}${RESUME_FALLBACK}"
    fi
    AGENT_LINE="${assignments}$(attach_line "$AGENT_SESSION") \"${resume}${agent}${prompt}\""

    COMPANION_LINE="$(attach_line "$COMPANION_SESSION")"
    if [[ -n "$COMPANION_COMMAND" ]]; then
        # shellcheck disable=SC2016 # expanded by the pane's shell, not here
        COMPANION_LINE="COMPANION_CMD=$(single_quoted "$COMPANION_COMMAND"); ${COMPANION_LINE} /bin/sh -c $(single_quoted "$PANE_HANDOFF")"' sh "${SHELL:-/bin/sh}" "$COMPANION_CMD"'
    fi
}

# pane_command <line>: the command iTerm and Ghostty start a pane with. The
# user's shell runs the line rather than have it typed at a prompt, so it never
# lands in their shell history (pappardelle-2i0). The line travels
# base64-encoded: iTerm splits the command into words itself and mangles the
# '\'' that a quoted single quote needs.
pane_command() {
    local user_shell encoded
    user_shell=$(command -v "${SHELL:-zsh}" || echo /bin/zsh)
    encoded=$(printf %s "$1" | base64 | tr -d '\n')
    printf '%s' "$user_shell -ilc 'eval \"\$(printf %s $encoded | base64 --decode)\"; exec \"\$SHELL\" -l'"
}
