#!/usr/bin/env bash
# Sourced by scripts that record workspace state, check the config or start a
# space's programs. They ask the pappardelle binary to do it, so the database
# has one writer, the config has one validator and only the binary knows which
# backend runs a space.

_STATE_CLI_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# _pappardelle_internal <entry flag> <source file> [args...]
# Looks for the binary the way start-agent-session.sh finds the status
# monitor, then falls back to the sources for a checkout with no build.
_pappardelle_internal() {
    local entry="$1" source_file="$2"
    shift 2
    local bun="${PAPPARDELLE_BUN:-$(command -v bun || true)}"
    if [[ -x "${PAPPARDELLE_EXECUTABLE:-}" ]]; then
        "$PAPPARDELLE_EXECUTABLE" "$entry" "$@"
    elif [[ -x "$_STATE_CLI_DIR/../dist/pappardelle" ]]; then
        "$_STATE_CLI_DIR/../dist/pappardelle" "$entry" "$@"
    elif [[ -x "$bun" && -f "$_STATE_CLI_DIR/../source/$source_file" ]]; then
        "$bun" --no-env-file --config=/dev/null "$_STATE_CLI_DIR/../source/$source_file" "$@"
    else
        echo "pappardelle: no binary or Bun found to run pappardelle $entry $1" >&2
        return 127
    fi
}

# pappardelle_state <verb> [args...]
pappardelle_state() {
    _pappardelle_internal --internal-state state-cli.ts "$@"
}

# pappardelle_runtime <verb> [args...]: asks the backend that runs a space's
# programs, whichever it is.
pappardelle_runtime() {
    _pappardelle_internal --internal-runtime runtime-cli.ts "$@"
}
