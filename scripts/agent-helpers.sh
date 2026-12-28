#!/usr/bin/env bash
# Shared shell helpers for agent command detection.

# Match commandName in source/config-launch-flags.ts: strip leading VAR=VAL
# assignments and `env` wrappers so profiles such as `env FOO=1 agy` are
# recognized alongside bare `agy`. Prints the command's basename.
agent_command_name() {
    local -a tokens
    local i=0 in_env=0 token base
    read -ra tokens <<< "$1"
    while ((i < ${#tokens[@]})); do
        token="${tokens[$i]}"
        if [[ "$token" =~ ^[A-Za-z_][A-Za-z0-9_]*= ]]; then
            i=$((i + 1))
            continue
        fi
        if ((in_env)) && [[ "$token" == -* ]]; then
            case "$token" in
                -u|--unset|-C|--chdir|-S|--split-string) i=$((i + 2)) ;;
                *) i=$((i + 1)) ;;
            esac
            continue
        fi
        base="$(basename "$token")"
        if [[ "$base" == "env" ]]; then
            in_env=1
            i=$((i + 1))
            continue
        fi
        printf '%s\n' "$base"
        return
    done
}

is_agy_command() {
    [[ "$(agent_command_name "$1")" == "agy" ]]
}

# agy_home <agent command> <worktree> [NAME=VALUE]...: the HOME agy runs with,
# set by the command, else by the profile's env given after it, else this one's.
# A relative one is under the worktree, where agy starts. Fails when it holds a
# variable only the pane's shell can expand. Mirrors unwrapCommand
# (source/config-launch-flags.ts), profileSideCommand and agentHome
# (source/side-command.ts).
agy_home() {
    local home="$HOME" worktree="$2" token
    # A leading ~ or $HOME, which the pane's shell expands.
    # shellcheck disable=SC2016
    local leading_home='^(~|"?\$(HOME|\{HOME\}))(["/].*)?$'
    local -a tokens
    read -ra tokens <<< "$1"
    shift 2
    for token in "$@"; do
        [[ "$token" == HOME=?* ]] && home="${token#HOME=}"
    done
    for token in "${tokens[@]}"; do
        if [[ "$token" == HOME=?* ]]; then
            token="${token#HOME=}"
            if [[ "$token" =~ $leading_home ]]; then
                home="$home${BASH_REMATCH[3]//\"/}"
            else
                token="${token#[\"\']}"
                home="${token%[\"\']}"
            fi
        elif [[ "$token" != *=* && "${token##*/}" == agy ]]; then
            break
        fi
    done
    [[ "$home" != *\$* ]] || return 1
    [[ "$home" == /* ]] || home="$worktree/$home"
    printf '%s\n' "$home"
}

is_codex_command() {
    [[ "$(agent_command_name "$1")" == "codex" ]]
}
