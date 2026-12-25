#!/bin/bash

# Test: create-worktree.sh outputs valid JSON and never mutates the main repo.
#
# `git worktree add <path> -b <branch> origin/<default>` does not require the
# main repo to be on the default branch or to have a clean working tree.
# These tests pin that property: after worktree creation the main repo's
# HEAD, branch, working tree, and stash list must be identical to before.
#
# Usage: ./test-create-worktree.sh

set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=SCRIPTDIR/../test/helpers/shell-asserts.sh
source "$SCRIPT_DIR/../test/helpers/shell-asserts.sh"
# shellcheck source=SCRIPTDIR/../test/helpers/shell-fixtures.sh
source "$SCRIPT_DIR/../test/helpers/shell-fixtures.sh"

# The fixture repos commit, and a runner has no git identity of its own.
export GIT_AUTHOR_NAME=Test GIT_AUTHOR_EMAIL=test@example.com
export GIT_COMMITTER_NAME=Test GIT_COMMITTER_EMAIL=test@example.com

assert_valid_json() {
    local test_name="$1"
    local output="$2"

    if [[ -n "$output" ]] && echo "$output" | jq empty 2>/dev/null; then
        pass "$test_name"
    else
        fail "$test_name" "Output was not valid JSON:" "---" "$output" "---"
    fi
}

assert_json_field() {
    local test_name="$1"
    local output="$2"
    local field="$3"
    local expected="$4"

    local actual
    actual=$(echo "$output" | jq -r ".$field" 2>/dev/null)
    if [[ "$actual" == "$expected" ]]; then
        pass "$test_name"
    else
        fail "$test_name" "Expected .$field = \"$expected\", got \"$actual\""
    fi
}

assert_single_line() {
    local test_name="$1"
    local output="$2"

    local line_count
    line_count=$(echo "$output" | wc -l | tr -d ' ')
    if [[ "$line_count" -eq 1 ]]; then
        pass "$test_name"
    else
        fail "$test_name" "Expected 1 line, got $line_count:" "---" "$output" "---"
    fi
}

# Snapshot the main repo's state so we can prove it wasn't mutated.
snapshot_main_repo() {
    cd "$MAIN_REPO"
    SNAPSHOT_HEAD=$(git rev-parse HEAD 2>/dev/null || echo "")
    SNAPSHOT_BRANCH=$(git symbolic-ref --short HEAD 2>/dev/null || echo "DETACHED")
    SNAPSHOT_DIFF=$(git diff 2>/dev/null)
    SNAPSHOT_DIFF_CACHED=$(git diff --cached 2>/dev/null)
    SNAPSHOT_STATUS=$(git status --porcelain 2>/dev/null)
    SNAPSHOT_STASH_COUNT=$(git stash list 2>/dev/null | wc -l | tr -d ' ')
}

# Verify the main repo matches the prior snapshot — create-worktree.sh
# must not checkout, pull, or stash.
assert_main_repo_unchanged() {
    local prefix="$1"
    cd "$MAIN_REPO"

    assert_eq "$prefix: HEAD unchanged" "$SNAPSHOT_HEAD" "$(git rev-parse HEAD 2>/dev/null || echo "")"
    assert_eq "$prefix: branch unchanged" "$SNAPSHOT_BRANCH" "$(git symbolic-ref --short HEAD 2>/dev/null || echo "DETACHED")"
    assert_eq "$prefix: unstaged diff unchanged" "$SNAPSHOT_DIFF" "$(git diff 2>/dev/null)"
    assert_eq "$prefix: staged diff unchanged" "$SNAPSHOT_DIFF_CACHED" "$(git diff --cached 2>/dev/null)"
    assert_eq "$prefix: status unchanged" "$SNAPSHOT_STATUS" "$(git status --porcelain 2>/dev/null)"
    assert_eq "$prefix: stash count unchanged" "$SNAPSHOT_STASH_COUNT" "$(git stash list 2>/dev/null | wc -l | tr -d ' ')"
}

assert_no_auto_stash() {
    local test_name="$1"
    cd "$MAIN_REPO"
    local count
    count=$(git stash list 2>/dev/null | grep -c "auto-stash for worktree creation" || true)
    if [[ "$count" -eq 0 ]]; then
        pass "$test_name"
    else
        fail "$test_name" "Found $count auto-stash entries — main repo should never be stashed"
    fi
}

# create-worktree.sh with the path idow passes for a new space of this repo.
# A call that names its own path keeps it.
create_worktree() {
    local args=("$@") key="" named=false index
    for ((index = 0; index < ${#args[@]}; index++)); do
        case "${args[index]}" in
            --issue-key) key="${args[index + 1]}" ;;
            --worktree) named=true ;;
        esac
    done
    if [[ "$named" == false ]]; then
        args+=(--worktree "$WORKTREES_ROOT/repo/$key")
    fi
    "$SCRIPT_DIR/create-worktree.sh" "${args[@]}"
}

# Set up a fresh temp git repo with a local "origin" remote whose default
# branch is $1 (master when not given)
setup_repo() {
    local branch="${1:-master}"
    test_tmpdir TMPDIR_ROOT
    export MAIN_REPO="$TMPDIR_ROOT/repo"
    export WORKTREES_ROOT="$TMPDIR_ROOT/worktrees"

    local bare_repo="$TMPDIR_ROOT/origin.git"
    git init --bare --quiet --initial-branch="$branch" "$bare_repo"

    git clone --quiet "$bare_repo" "$MAIN_REPO" 2>/dev/null
    cd "$MAIN_REPO"
    git checkout -b "$branch" --quiet

    echo "initial" > README.md
    git add README.md
    git commit -m "initial commit" --quiet
    git push --quiet -u origin "$branch" 2>/dev/null
}

teardown_repo() {
    cd /
    unset MAIN_REPO WORKTREES_ROOT
}

# The repository a worktree was added to.
common_dir() {
    git -C "$1" rev-parse --path-format=absolute --git-common-dir
}

# ==========================================================================

section "create-worktree with clean repo (main repo untouched)"
setup_repo

snapshot_main_repo
OUTPUT=$(create_worktree --issue-key "STA-100" --project-key "test" 2>/dev/null)

assert_valid_json "stdout is valid JSON" "$OUTPUT"
assert_single_line "stdout is a single line" "$OUTPUT"
assert_json_field "issue_key is correct" "$OUTPUT" "issue_key" "STA-100"
assert_main_repo_unchanged "clean repo"

teardown_repo

# A local branch named origin/master shadows refs/remotes/origin/master when the
# start point is the short name origin/master, so it must be the full ref.
section "local branch names cannot confuse origin's default branch"
setup_repo
git -C "$MAIN_REPO" symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/master
git -C "$MAIN_REPO" branch origin/master
snapshot_main_repo
OUTPUT=$(create_worktree --issue-key STA-125 --project-key test 2>/dev/null)
assert_valid_json "ambiguous short ref still creates a worktree" "$OUTPUT"
assert_eq "worktree uses origin's default branch" "$SNAPSHOT_HEAD" \
    "$(git -C "$WORKTREES_ROOT/repo/STA-125" rev-parse HEAD)"
assert_main_repo_unchanged "ambiguous ref"
teardown_repo

# Respect the repository tag-fetch policy for setup/version commands.
section "new worktrees honor the repository tag-fetch policy"
setup_repo
git -C "$MAIN_REPO" config remote.origin.tagOpt --tags
tag_clone="$TMPDIR_ROOT/tag-clone"
git clone --quiet "$TMPDIR_ROOT/origin.git" "$tag_clone"
printf 'release\n' >> "$tag_clone/README.md"
git -C "$tag_clone" add README.md
git -C "$tag_clone" commit -m release --quiet
git -C "$tag_clone" tag -a v1.2.3 -m release
git -C "$tag_clone" push --quiet origin master v1.2.3
snapshot_main_repo
OUTPUT=$(create_worktree --issue-key STA-130 --project-key test 2>/dev/null)
assert_valid_json "tagged history creates a worktree" "$OUTPUT"
assert_eq "git describe sees the newly fetched tag" "v1.2.3" \
    "$(git -C "$WORKTREES_ROOT/repo/STA-130" describe --tags --exact-match)"
assert_main_repo_unchanged "release tags"
teardown_repo

# Existing issue branches do not depend on origin's default branch. Reopening
# one should work immediately even when the remote is unreachable.
section "reuses an existing branch without fetching"
setup_repo
git -C "$MAIN_REPO" branch STA-150
git -C "$MAIN_REPO" remote set-url origin "$TMPDIR_ROOT/missing-origin.git"
snapshot_main_repo
OUTPUT=$(create_worktree --issue-key STA-150 --project-key test 2>/dev/null)
assert_valid_json "offline branch reuse succeeds" "$OUTPUT"
assert_eq "reused branch preserves its commit" "$SNAPSHOT_HEAD" \
    "$(git -C "$WORKTREES_ROOT/repo/STA-150" rev-parse HEAD)"
assert_main_repo_unchanged "offline branch reuse"
teardown_repo

# A child space carries on from its parent's work, which may never have been
# pushed, so its branch starts from the parent's local branch.
section "--base starts the new branch from a local branch without fetching"
setup_repo
cd "$MAIN_REPO"
git checkout -b sd-epic --quiet
echo "epic work" > epic.txt
git add epic.txt
git commit -m "epic work" --quiet
PARENT_TIP=$(git rev-parse HEAD)
git checkout master --quiet
git remote set-url origin "$TMPDIR_ROOT/missing-origin.git"
snapshot_main_repo
OUTPUT=$(create_worktree --issue-key STA-160 --project-key test --base sd-epic 2>/dev/null)
assert_valid_json "a based worktree is created with origin unreachable" "$OUTPUT"
assert_eq "the new branch's merge-base is the base branch's local tip" "$PARENT_TIP" \
    "$(git -C "$MAIN_REPO" merge-base STA-160 sd-epic)"
assert_eq "the worktree is on the issue's own branch" "STA-160" \
    "$(git -C "$WORKTREES_ROOT/repo/STA-160" rev-parse --abbrev-ref HEAD)"
assert_main_repo_unchanged "based on a local branch"
teardown_repo

# A child opened again after its parent's branch was merged and deleted finds
# that work in the default branch.
section "--base naming a branch that is gone starts from the default branch"
setup_repo
ORIGIN_TIP=$(git -C "$MAIN_REPO" rev-parse refs/remotes/origin/master)
OUTPUT=$(create_worktree --issue-key STA-161 --project-key test --base sd-gone 2>/dev/null)
assert_valid_json "a worktree is created though the base is gone" "$OUTPUT"
assert_eq "the new branch starts from the default branch" "$ORIGIN_TIP" \
    "$(git -C "$WORKTREES_ROOT/repo/STA-161" rev-parse HEAD)"
teardown_repo

# ==========================================================================

section "create-worktree with uncommitted changes (no auto-stash, no checkout)"
setup_repo

# Dirty the working tree — old behavior would stash this and switch to master.
echo "dirty" > "$MAIN_REPO/README.md"

snapshot_main_repo
OUTPUT=$(create_worktree --issue-key "STA-200" --project-key "test" 2>/dev/null)

assert_valid_json "stdout is valid JSON despite dirty repo" "$OUTPUT"
assert_single_line "stdout is a single line" "$OUTPUT"
assert_json_field "issue_key is correct" "$OUTPUT" "issue_key" "STA-200"
assert_no_auto_stash "no auto-stash entry was created"
assert_main_repo_unchanged "dirty repo"

teardown_repo

# ==========================================================================

section "create-worktree with staged changes (staging preserved)"
setup_repo

echo "staged content" > "$MAIN_REPO/newfile.txt"
cd "$MAIN_REPO" && git add newfile.txt

snapshot_main_repo
OUTPUT=$(create_worktree --issue-key "STA-300" --project-key "test" 2>/dev/null)

assert_valid_json "stdout is valid JSON despite staged changes" "$OUTPUT"
assert_single_line "stdout is a single line" "$OUTPUT"
assert_no_auto_stash "staged changes were not auto-stashed"
assert_main_repo_unchanged "staged changes"

teardown_repo

# ==========================================================================

section "main repo on a feature branch is preserved (not switched to master)"
setup_repo

# Previously create-worktree.sh would silently `git checkout master`,
# dragging the user off their feature branch.
cd "$MAIN_REPO"
git checkout -b feature/preexisting --quiet
echo "feature work" > feature.txt
git add feature.txt
git commit -m "feature work" --quiet

snapshot_main_repo
OUTPUT=$(create_worktree --issue-key "STA-350" --project-key "test" 2>/dev/null)

assert_valid_json "stdout is valid JSON" "$OUTPUT"
assert_single_line "stdout is a single line" "$OUTPUT"
assert_main_repo_unchanged "feature branch"

# Explicit check: still on feature/preexisting, never moved to master.
cd "$MAIN_REPO"
ACTUAL_BRANCH=$(git symbolic-ref --short HEAD 2>/dev/null)
assert_eq "main repo is still on feature/preexisting" "feature/preexisting" "$ACTUAL_BRANCH"

teardown_repo

# ==========================================================================

section "dirty local + divergent remote (no implicit pull, no conflict)"
setup_repo

cd "$MAIN_REPO"
echo "original" > conflict.txt
git add conflict.txt
git commit -m "add conflict.txt" --quiet
git push --quiet origin master 2>/dev/null

# Diverge the remote via a second clone.
second_clone="$TMPDIR_ROOT/second-clone"
git clone --quiet "$TMPDIR_ROOT/origin.git" "$second_clone" 2>/dev/null
cd "$second_clone"
echo "remote change" > conflict.txt
git add conflict.txt
git commit -m "remote change" --quiet
git push --quiet origin master 2>/dev/null

# Dirty the local working tree on the same file the remote diverged on.
cd "$MAIN_REPO"
echo "local change" > conflict.txt

snapshot_main_repo
OUTPUT=$(create_worktree --issue-key "STA-400" --project-key "test" 2>/dev/null)

assert_valid_json "stdout is valid JSON" "$OUTPUT"
assert_single_line "stdout is a single line" "$OUTPUT"
assert_json_field "issue_key is correct" "$OUTPUT" "issue_key" "STA-400"
assert_no_auto_stash "no auto-stash created on conflicting state"
assert_main_repo_unchanged "dirty + divergent remote"

# The new worktree should reflect the latest origin/master, not the stale
# main-repo HEAD — proves we still fetch origin even though we don't pull.
WORKTREE_PATH="$WORKTREES_ROOT/repo/STA-400"
ACTUAL_CONTENT=$(cat "$WORKTREE_PATH/conflict.txt")
assert_eq "worktree branches from latest origin/master" "remote change" "$ACTUAL_CONTENT"

teardown_repo

# ==========================================================================

section "create-worktree with multiple dirty files (all preserved untouched)"
setup_repo

for i in $(seq 1 5); do
    echo "file $i" > "$MAIN_REPO/file$i.txt"
    cd "$MAIN_REPO" && git add "file$i.txt"
done
git commit -m "add files" --quiet
for i in $(seq 1 5); do
    echo "modified $i" > "$MAIN_REPO/file$i.txt"
done

snapshot_main_repo
OUTPUT=$(create_worktree --issue-key "STA-500" --project-key "test" 2>/dev/null)

assert_valid_json "stdout is valid JSON with many dirty files" "$OUTPUT"
assert_single_line "stdout is a single line with many dirty files" "$OUTPUT"
assert_no_auto_stash "no auto-stash with many dirty files"
assert_main_repo_unchanged "many dirty files"

teardown_repo

# ==========================================================================

section "create-worktree with main-based repo (not master)"

setup_repo main

snapshot_main_repo
OUTPUT=$(create_worktree --issue-key "CHEX-100" --project-key "test" 2>/dev/null)

assert_valid_json "stdout is valid JSON (main-based repo)" "$OUTPUT"
assert_single_line "stdout is a single line (main-based repo)" "$OUTPUT"
assert_json_field "issue_key is correct (main-based repo)" "$OUTPUT" "issue_key" "CHEX-100"
assert_main_repo_unchanged "main-based repo"

EXPECTED_PATH="$WORKTREES_ROOT/repo/CHEX-100"
if [[ -d "$EXPECTED_PATH" ]]; then
    pass "worktree directory exists"
else
    fail "worktree directory exists" "Expected: $EXPECTED_PATH"
fi

teardown_repo

# ==========================================================================

section "create-worktree when branch already exists (no worktree dir)"
setup_repo

cd "$MAIN_REPO"
git branch "STA-600" master --quiet
if git show-ref --verify --quiet "refs/heads/STA-600"; then
    pass "precondition: branch STA-600 exists"
else
    fail "precondition: branch STA-600 exists"
fi

snapshot_main_repo
OUTPUT=$(create_worktree --issue-key "STA-600" --project-key "test" 2>/dev/null)
EXIT_CODE=$?

if [[ "$EXIT_CODE" -eq 0 ]]; then
    pass "exits 0 when branch already exists"
else
    fail "exits 0 when branch already exists (got exit $EXIT_CODE)"
fi

assert_valid_json "stdout is valid JSON (existing branch)" "$OUTPUT"
assert_single_line "stdout is a single line (existing branch)" "$OUTPUT"
assert_json_field "issue_key is correct (existing branch)" "$OUTPUT" "issue_key" "STA-600"
assert_main_repo_unchanged "existing branch"

EXPECTED_PATH="$WORKTREES_ROOT/repo/STA-600"
if [[ -d "$EXPECTED_PATH" ]]; then
    pass "worktree directory exists (existing branch)"
else
    fail "worktree directory exists (existing branch)" "Expected: $EXPECTED_PATH"
fi

teardown_repo

# ==========================================================================

section "create-worktree with stale index.lock (dirty repo)"
setup_repo

# Stale index.lock + dirty working tree. The lock must be cleared before
# the fetch, even though we no longer stash.
touch "$MAIN_REPO/.git/index.lock"
echo "dirty" > "$MAIN_REPO/README.md"

OUTPUT=$(create_worktree --issue-key "STA-700" --project-key "test" 2>/dev/null)
EXIT_CODE=$?

if [[ "$EXIT_CODE" -eq 0 ]]; then
    pass "succeeds despite stale index.lock"
else
    fail "succeeds despite stale index.lock (got exit $EXIT_CODE)"
fi

assert_valid_json "stdout is valid JSON (stale index.lock)" "$OUTPUT"
assert_json_field "issue_key is correct (stale index.lock)" "$OUTPUT" "issue_key" "STA-700"

assert_file_not_exists "stale index.lock was removed" "$MAIN_REPO/.git/index.lock"

teardown_repo

# ==========================================================================

section "create-worktree with stale index.lock and CLEAN repo"
setup_repo

# Stale index.lock on a clean repo — the lock would still block git fetch
# unless the lock-removal step runs first.
touch "$MAIN_REPO/.git/index.lock"

EXIT_CODE=0
OUTPUT=$(create_worktree --issue-key "STA-800" --project-key "test" 2>/dev/null) || EXIT_CODE=$?

if [[ "$EXIT_CODE" -eq 0 ]]; then
    pass "succeeds despite stale index.lock on clean repo"
else
    fail "succeeds despite stale index.lock on clean repo (got exit $EXIT_CODE)"
fi

assert_valid_json "stdout is valid JSON (index.lock, clean repo)" "$OUTPUT"
assert_json_field "issue_key is correct (index.lock, clean repo)" "$OUTPUT" "issue_key" "STA-800"

assert_file_not_exists "stale index.lock was removed (clean repo)" "$MAIN_REPO/.git/index.lock"

teardown_repo

# ==========================================================================

section "index.lock resolved via git-common-dir when MAIN_REPO is a worktree"
setup_repo

# In a worktree, .git is a file (not a directory), so naively checking
# "$MAIN_REPO/.git/index.lock" misses the real lock under the common dir.
# The fix uses `git rev-parse --git-common-dir`.
WORKTREE_EXTRA="$TMPDIR_ROOT/worktree-extra"
git -C "$MAIN_REPO" worktree add "$WORKTREE_EXTRA" -b extra-branch master --quiet 2>/dev/null

touch "$MAIN_REPO/.git/index.lock"

if [[ -f "$WORKTREE_EXTRA/.git" && ! -d "$WORKTREE_EXTRA/.git" ]]; then
    pass "precondition: .git in worktree is a file"
else
    fail "precondition: .git in worktree is a file"
fi

# Run create-worktree pointing MAIN_REPO at the worktree. The lock removal
# step runs before any git operation that would observe the lock.
MAIN_REPO="$WORKTREE_EXTRA" create_worktree --issue-key "STA-900" --project-key "test" >/dev/null 2>&1 || true

assert_file_not_exists "stale index.lock removed via git-common-dir resolution" "$MAIN_REPO/.git/index.lock"

teardown_repo

# ==========================================================================

section "the worktree goes where it is told"
# The path is decided by the stores (a stored space's own, or the one a new
# space gets), so the script never builds one from the key.
setup_repo
TOLD="$TMPDIR_ROOT/elsewhere/not-the-key"
OUTPUT=$(create_worktree --issue-key "STA-950" --project-key "test" --worktree "$TOLD" 2>/dev/null)
assert_json_field "worktree_path is the path given" "$OUTPUT" "worktree_path" "$TOLD"
assert_eq "worktree is a checkout of the branch" "STA-950" "$(git -C "$TOLD" rev-parse --abbrev-ref HEAD 2>/dev/null)"
OUTPUT=$("$SCRIPT_DIR/create-worktree.sh" --issue-key "STA-951" --project-key "test" 2>&1 || true)
assert_eq "--worktree is required" "Error: --worktree is required" "$OUTPUT"
teardown_repo

# ==========================================================================

section "a key git allows no branch for is refused"
setup_repo
OUTPUT=$(create_worktree --issue-key "-eird-1" --project-key "test" --worktree "$TMPDIR_ROOT/dash-led" 2>&1 >/dev/null || true)
assert_contains "the error names the key" "Error: git allows no branch named -eird-1" "$OUTPUT"
teardown_repo

# ==========================================================================

# idow exports PAPPARDELLE_PROJECT_ROOT and runs the script from wherever it
# was started, which need not be inside the repository.
section "PAPPARDELLE_PROJECT_ROOT names the repository when MAIN_REPO is unset"
setup_repo
PROJECT_REPO="$MAIN_REPO"
(cd / && env -u MAIN_REPO -u PAPPARDELLE_MAIN_REPO_ROOT PAPPARDELLE_PROJECT_ROOT="$PROJECT_REPO" \
    "$SCRIPT_DIR/create-worktree.sh" --issue-key STA-960 --project-key test \
    --worktree "$WORKTREES_ROOT/repo/STA-960" >/dev/null 2>&1) || true
assert_eq "the worktree is added to PAPPARDELLE_PROJECT_ROOT" "$(common_dir "$PROJECT_REPO")" \
    "$(common_dir "$WORKTREES_ROOT/repo/STA-960" 2>/dev/null)"
teardown_repo

section "MAIN_REPO wins over PAPPARDELLE_PROJECT_ROOT"
setup_repo
PROJECT_REPO="$MAIN_REPO"
setup_repo
(cd / && env -u PAPPARDELLE_MAIN_REPO_ROOT PAPPARDELLE_PROJECT_ROOT="$PROJECT_REPO" \
    "$SCRIPT_DIR/create-worktree.sh" --issue-key STA-970 --project-key test \
    --worktree "$WORKTREES_ROOT/repo/STA-970" >/dev/null 2>&1) || true
assert_eq "the worktree is added to MAIN_REPO" "$(common_dir "$MAIN_REPO")" \
    "$(common_dir "$WORKTREES_ROOT/repo/STA-970" 2>/dev/null)"
teardown_repo

# ==========================================================================

summarize
