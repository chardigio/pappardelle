#!/bin/bash

# create-worktree.sh - Create a git worktree for an issue
#
# Usage: create-worktree.sh --issue-key <STA-XXX> --project-key <project-key> --worktree <path> [--base <branch>]
#
# Creates a git worktree at --worktree, the path idow got from
# `pappardelle --internal-state worktree-path`, from the repository root.
# A new branch starts from origin's default branch, or from the local branch
# --base names: a child space carries on from its parent's branch.
#
# Post-creation setup (file copying, env overrides, dependency installation)
# is handled by `post_workspace_init` commands in .pappardelle.yml, executed by idow.
#
# Outputs: JSON with worktree_path and issue_key
# Exit code: 0 on success, 1 on failure

set -e

# Configuration (overridable via env vars for testing)
MAIN_REPO="${MAIN_REPO:-${PAPPARDELLE_MAIN_REPO_ROOT:-${PAPPARDELLE_PROJECT_ROOT:-$(git rev-parse --show-toplevel)}}}"

# Parse arguments
ISSUE_KEY=""
PROJECT_KEY=""
WORKTREE_PATH=""
BASE_BRANCH=""

while [[ $# -gt 0 ]]; do
    case $1 in
        --issue-key)
            ISSUE_KEY="$2"
            shift 2
            ;;
        --project-key)
            PROJECT_KEY="$2"
            shift 2
            ;;
        --worktree)
            WORKTREE_PATH="$2"
            shift 2
            ;;
        --base)
            BASE_BRANCH="$2"
            shift 2
            ;;
        --help|-h)
            echo "Usage: create-worktree.sh --issue-key <STA-XXX> --project-key <project-key> --worktree <path> [--base <branch>]"
            echo ""
            echo "Creates a git worktree at <path>. A new branch starts from origin's default"
            echo "branch, or from the local branch --base names"
            exit 0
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

if [[ -z "$PROJECT_KEY" ]]; then
    echo "Error: --project-key is required" >&2
    exit 1
fi

if [[ -z "$WORKTREE_PATH" ]]; then
    echo "Error: --worktree is required" >&2
    exit 1
fi

# Create parent directory if needed
mkdir -p "$(dirname "$WORKTREE_PATH")"

log() {
    echo "[create-worktree] $*" >&2
}

# Remove stale .git/index.lock left behind by crashed git processes.
# Must run before any git operations (stash, fetch, checkout, pull).
# Uses git rev-parse to resolve the correct .git directory, which works
# both in normal repos (.git is a directory) and worktrees (.git is a file).
remove_stale_index_lock() {
    local git_common_dir
    git_common_dir=$(git -C "$MAIN_REPO" rev-parse --git-common-dir 2>/dev/null) || return
    local lock_file="$git_common_dir/index.lock"
    if [[ -f "$lock_file" ]]; then
        # Only skip removal if a git process is actively holding the lock.
        # Plain `lsof FILE` matches ANY process (including macOS Spotlight/mds),
        # causing false positives. Filter to git commands only.
        if command -v lsof >/dev/null 2>&1 && lsof "$lock_file" 2>/dev/null | awk 'NR>1{print $1}' | grep -qi '^git'; then
            log "WARNING: index.lock is held by a running git process, skipping removal"
            return
        fi
        log "Removing stale index.lock at $lock_file..."
        rm -f "$lock_file"
    fi
}

# Create worktree if it doesn't exist
if [[ ! -d "$WORKTREE_PATH" ]]; then
    log "Creating worktree at $WORKTREE_PATH"
    cd "$MAIN_REPO"

    # Clean up any stale index.lock before running git operations
    remove_stale_index_lock

    # Create worktree — reuse existing branch or create a new one
    if git show-ref --verify --quiet "refs/heads/$ISSUE_KEY"; then
        log "Branch $ISSUE_KEY already exists, reusing it"
        git worktree add "$WORKTREE_PATH" "$ISSUE_KEY" >&2 2>&1
    elif ! git check-ref-format --branch "$ISSUE_KEY" >/dev/null 2>&1; then
        # beads takes an ID such as -eird-1, git no branch that starts with a dash.
        echo "Error: git allows no branch named $ISSUE_KEY, so the issue can't have a space" >&2
        exit 1
    elif [[ -n "$BASE_BRANCH" ]] && git show-ref --verify --quiet "refs/heads/$BASE_BRANCH"; then
        # The parent's work may never have been pushed, so the start point is
        # its local branch and nothing is fetched. A base that is gone was
        # merged and deleted with its parent, so the child starts from the
        # default branch below, where that work now is.
        log "Preparing worktree (new branch '$ISSUE_KEY' from '$BASE_BRANCH')"
        git worktree add "$WORKTREE_PATH" -b "$ISSUE_KEY" "refs/heads/$BASE_BRANCH" >&2 2>&1
    else
        # Detect default branch (main or master)
        DEFAULT_BRANCH=$(git symbolic-ref refs/remotes/origin/HEAD 2>/dev/null || true)
        DEFAULT_BRANCH="${DEFAULT_BRANCH#refs/remotes/origin/}"
        if [[ -z "$DEFAULT_BRANCH" ]]; then
            # Fallback: check which branch exists on remote
            if git show-ref --verify --quiet refs/remotes/origin/main 2>/dev/null; then
                DEFAULT_BRANCH="main"
            else
                DEFAULT_BRANCH="master"
            fi
        fi

        # Fetch latest default branch so the new worktree branches from up-to-date
        # origin/<default>. We deliberately do NOT checkout, pull, or stash the
        # main repo here — `git worktree add ... origin/<default>` works regardless
        # of what's checked out, and silently mutating the main repo can revert
        # merged commits when a stale auto-stash later pops over a newer master.
        log "Fetching latest $DEFAULT_BRANCH..."
        git fetch --no-recurse-submodules origin "$DEFAULT_BRANCH" --quiet >&2 2>&1

        log "Preparing worktree (new branch '$ISSUE_KEY')"
        git worktree add "$WORKTREE_PATH" -b "$ISSUE_KEY" "refs/remotes/origin/$DEFAULT_BRANCH" >&2 2>&1
    fi
    log "Worktree created with branch $ISSUE_KEY"
else
    log "Worktree already exists at $WORKTREE_PATH"
fi

# Output JSON
echo "{\"worktree_path\":\"$WORKTREE_PATH\",\"issue_key\":\"$ISSUE_KEY\"}"
