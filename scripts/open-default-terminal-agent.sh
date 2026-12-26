#!/bin/bash

# open-default-terminal-agent.sh - Open a workspace in the default terminal
#
# Usage: open-default-terminal-agent.sh --worktree <path> --issue-key <key> --repo-name <name> --agent-session <name> --companion-session <name> [options]
#
# The session names and PAPPARDELLE_TMUX_SOCKET are the ones `pappardelle space
# get` reports for the space.
#
# The last rung of idow's step 9, reached when the terminal is one Pappardelle
# cannot drive directly (no AppleScript dictionary, or terminal.app naming
# something other than iTerm/Ghostty) and when the iTerm and Ghostty launchers
# both fail.
#
# The two panes come from tmux rather than the terminal, which is what makes
# this work anywhere: macOS has no system-wide default terminal setting, only a
# handler for .command files, so the launch is a generated .command that `open`
# hands to whichever app the user has bound to it.

set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/launch-command.sh
source "$SCRIPT_DIR/launch-command.sh"

while [[ $# -gt 0 ]]; do
    parse_terminal_option "$@"
    shift "$OPTION_WORDS"
done
prepare_terminal_launch

# The viewer session sits on the default socket, so its panes can attach to the
# inner socket without tmux's nesting check rejecting them.
VIEW_SESSION="pappardelle-view-${AGENT_SESSION#agent-}"

# Kept under $HOME rather than mktemp: `open` returns as soon as the terminal is
# handed the file, so deleting it here would race the shell that has to read it.
# One stable name per workspace, overwritten on each open, so it never piles up.
LAUNCH_DIR="${HOME}/.pappardelle/launch"
mkdir -p "$LAUNCH_DIR"
CMD_FILE="${LAUNCH_DIR}/${AGENT_SESSION#agent-}.command"

{
    printf '%s\n' '#!/bin/bash'
    printf 'VIEW_SESSION=%q\n' "$VIEW_SESSION"
    printf 'WORKTREE=%q\n' "$WORKTREE_PATH"
    printf 'AGENT_PANE=%q\n' "$AGENT_LINE"
    printf 'COMPANION_PANE=%q\n' "$COMPANION_LINE"
    cat <<'LAUNCHER_END'

# tmux expands formats in -c, so a # in the worktree path is doubled.
START_DIR="${WORKTREE//#/##}"

# Reopening attaches to the viewer already there; splitting again would stack
# a duplicate pane pair on every press of `o`. A viewer down to one pane lost
# the session behind the other (the TUI's kill deletes the inner agent
# session), and reattaching it would never bring that pane back.
if tmux has-session -t "=$VIEW_SESSION:" 2>/dev/null; then
    if [[ "$(tmux list-panes -t "=$VIEW_SESSION:^" 2>/dev/null | wc -l)" -eq 2 ]]; then
        exec tmux attach -t "=$VIEW_SESSION:"
    fi
    # Rebuilt inside the viewer rather than killed and created again: when the
    # viewer is the default server's last session, killing it makes the server
    # exit, and a new-session that reaches the server on its way out fails with
    # it. One invocation, so nothing else reaches the window in between.
    tmux kill-pane -a -t "=$VIEW_SESSION:^" \; \
        respawn-pane -k -t "=$VIEW_SESSION:^" -c "$START_DIR" "$AGENT_PANE" \; \
        split-window -d -h -t "=$VIEW_SESSION:^" -c "$START_DIR" "$COMPANION_PANE"
    exec tmux attach -t "=$VIEW_SESSION:"
fi

# Created attached: with destroy-unattached on in the user's tmux.conf, a
# viewer made detached is gone before the split and the attach reach it.
exec tmux new-session -s "$VIEW_SESSION" -c "$START_DIR" "$AGENT_PANE" \; \
    split-window -d -h -t "=$VIEW_SESSION:^" -c "$START_DIR" "$COMPANION_PANE"
LAUNCHER_END
} > "$CMD_FILE"
chmod +x "$CMD_FILE"

if ! open "$CMD_FILE"; then
    launch_error "could not open $CMD_FILE in a terminal"
fi

echo "Default terminal opened with the agent and companion pane for $ISSUE_KEY"
