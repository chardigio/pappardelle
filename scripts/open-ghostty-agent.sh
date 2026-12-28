#!/bin/bash

# open-ghostty-agent.sh - Open a Ghostty tab with tmux, the configured agent, and the companion pane
#
# Usage: open-ghostty-agent.sh --worktree <path> --issue-key <STA-XXX> --repo-name <name> --agent-session <name> --companion-session <name> [--init-cmd <CMD>] [--no-prompt] [--window-id <id>] [--companion-command <CMD>] [--skip-permissions] [--agent-command <CMD>] [--agent-args <ARGS>] [--agent-resume-args <ARGS>] [--agent-prompt-args <ARGS>] [--agent-is-claude <true|false>] [--agent-launch-flags <FLAGS>]
#
# The Ghostty counterpart to open-iterm-agent.sh. Instead of a new window it
# opens a new tab in the window the Pappardelle TUI is running in, split into:
#   1. A tmux session running the configured agent (default: Claude Code, with
#      --dangerously-skip-permissions if --skip-permissions is set)
#   2. A split pane running the companion command (default: gitui; see --companion-command)
#
# Requires Ghostty 1.3 or later for the AppleScript interface, which is macOS
# only. Ghostty has no +new-tab CLI action on any platform, so AppleScript is
# the only way to place a tab in a specific window.
#
# The AppleScript interface is a declared preview and is expected to change in
# Ghostty 1.4. When it breaks, this script exits non-zero and idow falls back to
# the iTerm launcher.
#
# Exit code: 0 on success, 1 on failure

set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/launch-command.sh
source "$SCRIPT_DIR/launch-command.sh"

WINDOW_ID=""

while [[ $# -gt 0 ]]; do
    case $1 in
        --window-id)
            WINDOW_ID="$2"
            shift 2
            ;;
        --help|-h)
            echo "Usage: open-ghostty-agent.sh --worktree <path> --issue-key <STA-XXX> --repo-name <name> --agent-session <name> --companion-session <name> [--init-cmd <CMD>] [--no-prompt] [--window-id <id>] [--companion-command <CMD>] [--skip-permissions] [--agent-command <CMD>] [--agent-args <ARGS>] [--agent-resume-args <ARGS>] [--agent-prompt-args <ARGS>] [--agent-is-claude true|false] [--agent-launch-flags FLAGS]"
            echo ""
            echo "Debug: --print-launch-flags prints the claude flag string; --print-command"
            echo "prints the two shell lines the panes would run. Neither opens Ghostty."
            echo ""
            echo "Opens a Ghostty tab with the tmux agent session and the companion pane (default gitui) in split panes."
            exit 0
            ;;
        *)
            parse_terminal_option "$@"
            shift "$OPTION_WORDS"
            ;;
    esac
done
prepare_terminal_launch

# Write the AppleScript to a temp file to avoid heredoc escaping issues.
# Removed via trap because set -e aborts here whenever Ghostty cannot be
# driven, which is the fallback path idow is built around.
APPLESCRIPT=$(mktemp)
trap 'rm -f "$APPLESCRIPT"' EXIT
cat > "$APPLESCRIPT" << 'APPLESCRIPT_END'
on run argv
    set worktreePath to item 1 of argv
    -- Empty => no window was captured, go straight to the front-window rung.
    set windowID to item 2 of argv
    set agentPaneCommand to item 3 of argv
    set companionPaneCommand to item 4 of argv

    tell application "Ghostty"
        activate

        set cfg to (new surface configuration)
        set initial working directory of cfg to worktreePath
        set command of cfg to agentPaneCommand

        -- Three rungs: the window idow captured, whatever window is frontmost
        -- now, and finally a brand new window when Ghostty has none open.
        set theTab to missing value
        if windowID is not equal to "" then
            try
                set theTab to (new tab in (first window whose id is windowID) with configuration cfg)
            end try
        end if
        if theTab is missing value then
            try
                set theTab to (new tab in front window with configuration cfg)
            on error
                set theTab to selected tab of (new window with configuration cfg)
            end try
        end if

        -- The tab is the open. Anything failing after it exists must not be
        -- reported as failure, or idow retries with the iTerm launcher and the
        -- user ends up with two terminals attached to the same tmux sessions.
        try
            set agentTerm to focused terminal of theTab

            -- Wait for the agent to start, matching the iTerm launcher.
            delay 2

            set cfg2 to (new surface configuration)
            set initial working directory of cfg2 to worktreePath
            set command of cfg2 to companionPaneCommand
            split agentTerm direction right with configuration cfg2
        on error errMsg
            return "warning: companion pane not opened: " & errMsg
        end try
    end tell
    return ""
end run
APPLESCRIPT_END

OSA_OUTPUT=$(osascript "$APPLESCRIPT" "$WORKTREE_PATH" "$WINDOW_ID" "$(pane_command "$AGENT_LINE")" "$(pane_command "$COMPANION_LINE")")

case "$OSA_OUTPUT" in
    warning:*)
        echo "$OSA_OUTPUT" >&2
        ;;
esac

echo "Ghostty tab opened with the agent and companion pane for $ISSUE_KEY"
