#!/usr/bin/env bash
# Agy takes no per-space system-prompt launch flag like claude or codex, and it
# reads .agents/rules/ from the directory where it starts. Writing the rule in
# the worktree isolates per-space identity and messaging rules to this space
# rather than sharing one global rule across every agy session on the machine.
# Codex takes its rules as a launch flag, which its app-server daemon drops for
# a TUI attached with --remote (source/codex-daemon.ts), so they also go in the
# worktree's project config, which the daemon reads for the thread's cwd.
# Other agents get their rules from agentRulesFlags() in source/companion-rules.ts
# or from the MCP server instructions.
#
# Usage: install-agent-rules.sh <agent command> <worktree> [--space KEY] [--repo NAME] [--role sous-chef|station-chef|child|worker] [--parent KEY]

set -euo pipefail

rules_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/agent-helpers.sh
source "$rules_dir/agent-helpers.sh"

[[ $# -ge 1 ]] || {
    echo "Usage: install-agent-rules.sh <agent command> <worktree> [--space KEY] [--repo NAME] [--role sous-chef|station-chef|child|worker] [--parent KEY]" >&2
    exit 2
}

agent="$1"
is_agy_command "$agent" || is_codex_command "$agent" || exit 0

[[ $# -ge 2 ]] || {
    echo "install-agent-rules.sh: missing <worktree> argument" >&2
    exit 2
}

worktree="$2"
shift 2

space=""
repo=""
role="worker"
parent=""
while [[ $# -gt 0 ]]; do
    case "$1" in
        --space|--repo|--role|--parent)
            [[ $# -ge 2 ]] || {
                echo "install-agent-rules.sh: $1 requires a value" >&2
                exit 2
            }
            case "$1" in
                --space) space="$2" ;;
                --repo) repo="$2" ;;
                --role)
                    case "$2" in
                        sous-chef|station-chef|child|worker) role="$2" ;;
                        *)
                            echo "install-agent-rules.sh: invalid --role: $2" >&2
                            exit 2
                            ;;
                    esac
                    ;;
                --parent) parent="$2" ;;
            esac
            shift 2
            ;;
        *)
            echo "install-agent-rules.sh: unknown option: $1" >&2
            exit 2
            ;;
    esac
done

# Excluded rather than ignored in the worktree, so the rule never shows up as
# a change of the space's own.
exclude_from_git() {
    local exclude
    exclude="$(git -C "$worktree" rev-parse --path-format=absolute --git-path info/exclude)"
    if ! grep -qxF "$1" "$exclude" 2>/dev/null; then
        mkdir -p "$(dirname "$exclude")"
        printf '%s\n' "$1" >> "$exclude"
    fi
}

if is_codex_command "$agent"; then
    config=".codex/config.toml"
    # Mirrors CODEX_RULES_MARKER in source/codex-daemon.ts, which launches
    # Codex in-process when a project config of the repo's own is in the way.
    marker="# Pappardelle's companion rules for this space's Codex, rewritten at each launch."
    if [[ -e "$worktree/$config" && "$(head -n 1 "$worktree/$config")" != "$marker" ]]; then
        exit 0
    fi
    mkdir -p "$worktree/.codex"
    {
        printf '%s\n' "$marker"
        printf "developer_instructions = '''\n"
        cat "$rules_dir/companion-rules.txt"
        printf "'''\n"
    } > "$worktree/$config"
    exclude_from_git "$config"
    exit 0
fi

rule=".agents/rules/pappardelle.md"
repo_note=""
if [[ -n "$repo" ]]; then
    repo_note=" (repo $repo)"
fi
skill_note="The pappardelle-agent skill covers updating and restarting Pappardelle."
send_rule="$(cat "$rules_dir/messaging-rules.txt")"

# agy has no SendMessage, so it reaches every space with space_message.
# shellcheck disable=SC2016 # markdown backticks, not command substitution
channel='`space_message`'

# report_to <target> [channel]: the shared sentence about reporting to
# <target>, over <channel> when one is named.
report_to() {
    local text via=""
    text="$(cat "$rules_dir/report-to-rules.txt")"
    text="${text//\{target\}/$1}"
    if [[ -n "${2:-}" ]]; then
        via=" with $2"
    fi
    printf '%s' "${text//\{channel\}/$via}"
}

# This script isn't told whether sous-chef mode is on, so the sentence about
# the sous-chef says when it applies. A child reports to its parent in either
# mode.
sous_chef_rule="When sous-chef mode is on: $(report_to sous-chef "$channel")"
case "$role" in
    child) report_rule="$(report_to "$parent")" ;;
    station-chef)
        report_rule="$(cat "$rules_dir/station-chef-rules.txt")"
        # The rules are still worth writing where git can't name the main checkout.
        main_root="$(git -C "$worktree" worktree list --porcelain | sed -n '1s/^worktree //p' || true)"
        house_rules="$main_root/STATION-CHEF.md"
        if [[ -n "$main_root" && -f "$house_rules" ]]; then
            file_rule="$(cat "$rules_dir/station-chef-file-rules.txt")"
            # Split rather than replaced: bash 5.2 expands an & in a replacement,
            # and quoting it against that leaves the quotes in on bash 3.2.
            report_rule+=" ${file_rule%%\{file\}*}$house_rules${file_rule#*\{file\}}"
        fi
        report_rule+=" $sous_chef_rule"
        ;;
    *) report_rule="$sous_chef_rule" ;;
esac

mkdir -p "$worktree/.agents/rules"
# shellcheck disable=SC2016 # markdown backticks, not command substitution
{
    # agy silently discards a rule without a trigger.
    printf -- '---\ntrigger: always_on\n---\n\n'
    if [[ "$role" == "sous-chef" ]]; then
        printf 'You are in Pappardelle space %s%s, running in sous-chef mode as the coordinator for the repo'\''s spaces. Use the pappardelle MCP tools rather than tmux. Since the main checkout has no PAPPARDELLE_SPACE env var, pass `space: "main"` (or the target space key) to companion tools. %s\n\n' "${space:-main}" "$repo_note" "$skill_note"
        printf 'Sous-chef routine: keep the other spaces moving with `spaces_list` for the board, `space_watch` with `until: ["blocked", "idle"]` in a loop to catch spaces waiting on a person or stopped, `space_state` and `space_question_tabs` to read what a space asks, `space_relay` with the spaces right before you bring their questions to the user, `space_answer` to answer, `space_holds` and `space_hold_resolve` (only on the user'\''s word), and `space_open` to open or reopen spaces. If `SOUS-CHEF.md` exists in the repo root, read it before anything else and follow it where it differs from this routine. Never do task-level work yourself: investigate and plan with the user, then file an issue and open a space for it with `space_open`.\n\n'
        printf '%s\n\n' "$send_rule"
    elif [[ "$space" == "main" ]]; then
        printf 'You are in Pappardelle space main%s, the main checkout. Use the pappardelle MCP tools rather than tmux, and pass `space: "main"` to companion tools since the main checkout has no PAPPARDELLE_SPACE env var. %s\n\n' "$repo_note" "$skill_note"
        printf '%s\n\n' "$send_rule"
    elif [[ -n "$space" ]]; then
        printf 'You are in Pappardelle space %s%s. Pappardelle gives each issue a git worktree, an agent session and a companion pane next to it, and the user watches both. Use the pappardelle MCP tools rather than tmux; they target your own space unless you pass `space`. %s\n\n' "$space" "$repo_note" "$skill_note"
        printf '%s %s\n\n' "$send_rule" "$report_rule"
    else
        printf 'You are in a Pappardelle-managed repo%s. Use the pappardelle MCP tools rather than tmux. %s %s\n\n' "$repo_note" "$send_rule" "$report_rule"
    fi
    cat "$rules_dir/companion-rules.txt"
} > "$worktree/$rule"

exclude_from_git "$rule"
