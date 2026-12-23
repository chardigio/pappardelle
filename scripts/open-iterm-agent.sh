#!/bin/bash

# open-iterm-agent.sh - Open iTerm with tmux, the configured agent, and the companion pane
#
# Usage: open-iterm-agent.sh --worktree <path> --issue-key <STA-XXX> --repo-name <name> --agent-session <name> --companion-session <name> --prompt "<prompt>" [--companion-command <CMD>] [--skip-permissions] [--agent-command <CMD>] [--agent-args <ARGS>] [--agent-resume-args <ARGS>] [--agent-prompt-args <ARGS>] [--agent-is-claude <true|false>] [--agent-launch-flags <FLAGS>]
#
# Opens a new iTerm window with:
#   1. A tmux session running the configured agent (default: Claude Code, with
#      --dangerously-skip-permissions if --skip-permissions is set)
#   2. The prompt is sent to the agent as-is (caller should include skill prefix like /idow)
#   3. A split pane running the companion command (default: gitui; see --companion-command)
#
# The window title is set to include the issue key.
#
# Exit code: 0 on success, 1 on failure

set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/launch-command.sh
source "$SCRIPT_DIR/launch-command.sh"

while [[ $# -gt 0 ]]; do
    case $1 in
        --help|-h)
            echo "Usage: open-iterm-agent.sh --worktree <path> --issue-key <STA-XXX> --repo-name <name> --agent-session <name> --companion-session <name> --prompt \"<prompt>\" [--companion-command <CMD>] [--skip-permissions] [--agent-command <CMD>] [--agent-args <ARGS>] [--agent-resume-args <ARGS>] [--agent-prompt-args <ARGS>] [--agent-is-claude true|false] [--agent-launch-flags FLAGS]"
            echo ""
            echo "Debug: --print-launch-flags prints the claude flag string; --print-command"
            echo "prints the two shell lines that would be typed. Neither opens iTerm."
            echo ""
            echo "Opens iTerm with the tmux agent session and the companion pane (default gitui) in split panes."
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
# Removed via trap so a failing osascript under set -e doesn't leak it.
APPLESCRIPT=$(mktemp)
trap 'rm -f "$APPLESCRIPT"' EXIT
cat > "$APPLESCRIPT" << 'APPLESCRIPT_END'
on run argv
    set issueKey to item 1 of argv
    set agentPaneCommand to item 2 of argv
    set companionPaneCommand to item 3 of argv

    tell application "iTerm"
        activate

        -- Create a new window
        set newWindow to (create window with default profile command agentPaneCommand)

        tell newWindow
            tell current session
                -- Set the session name/title to include the issue key
                set name to issueKey

                -- Wait for the agent to start
                delay 2
            end tell

            -- Create a vertical split for the companion command (in its own tmux session)
            tell current session
                set newSession to (split vertically with default profile command companionPaneCommand)
                tell newSession
                    set name to issueKey & " - companion"
                end tell
            end tell
        end tell
    end tell
end run
APPLESCRIPT_END

osascript "$APPLESCRIPT" "$ISSUE_KEY" "$(pane_command "$AGENT_LINE")" "$(pane_command "$COMPANION_LINE")"

echo "iTerm window opened with the agent and companion pane for $ISSUE_KEY"
