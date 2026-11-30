#!/bin/bash

# Test: .github/scripts/sync-back-apply.sh, which the Sync Back workflow uses
# to apply a merged PR's diff to a clone of the monorepo
#
# Usage: ./test-sync-back-apply.sh

set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=SCRIPTDIR/../test/helpers/shell-asserts.sh
source "$SCRIPT_DIR/../test/helpers/shell-asserts.sh"
APPLY="$SCRIPT_DIR/../.github/scripts/sync-back-apply.sh"

WORK=$(mktemp -d "${TMPDIR:-/tmp}/pappardelle-sync-back-apply.XXXXXX")
trap 'rm -rf "$WORK"' EXIT
export GIT_CONFIG_GLOBAL="$WORK/gitconfig"
git config --global user.name test
git config --global user.email test@example.com
git config --global init.defaultBranch master

SUB=_dev/scripts/pappardelle

# A "monorepo" remote whose pappardelle folder holds one file, and a clone of it.
setup() {
	rm -rf "$WORK/remote.git" "$WORK/seed" "$WORK/clone"
	git init -q --bare "$WORK/remote.git"
	git clone -q "$WORK/remote.git" "$WORK/seed" 2>/dev/null
	mkdir -p "$WORK/seed/$SUB"
	printf 'one\ntwo\nthree\n' >"$WORK/seed/$SUB/notes.txt"
	git -C "$WORK/seed" add -A
	git -C "$WORK/seed" commit -qm base
	git -C "$WORK/seed" push -q origin master
	git clone -q --depth=1 "file://$WORK/remote.git" "$WORK/clone" 2>/dev/null
}

# Push one more commit to the remote, as a second Sync Back job would.
push_to_remote() {
	printf '%s' "$1" >"$WORK/seed/$SUB/notes.txt"
	git -C "$WORK/seed" commit -qam "$2"
	git -C "$WORK/seed" push -q origin master
}

# A patch (paths relative to the pappardelle folder) from $1 to $2.
make_patch() {
	rm -rf "$WORK/p"
	mkdir -p "$WORK/p/a" "$WORK/p/b"
	printf '%s' "$1" >"$WORK/p/a/notes.txt"
	printf '%s' "$2" >"$WORK/p/b/notes.txt"
	(cd "$WORK/p" && git diff --no-index a/notes.txt b/notes.txt >"$WORK/pr.diff" || true)
	sed -i.bak 's#a/a/notes.txt#a/notes.txt#; s#b/b/notes.txt#b/notes.txt#' "$WORK/pr.diff"
}

notes() { cat "$WORK/clone/$SUB/notes.txt"; }

# A wait command that only counts how often the script waited.
printf '#!/bin/bash\necho waited >>"%s/waits"\n' "$WORK" >"$WORK/count-wait.sh"
chmod +x "$WORK/count-wait.sh"

section "sync-back-apply.sh"

# 1. The patch fits the clone: it applies at once, with no wait.
setup
make_patch $'one\ntwo\nthree\n' $'one\nTWO\nthree\n'
SYNC_BACK_APPLY_WAIT="$WORK/count-wait.sh" \
	"$APPLY" "$WORK/pr.diff" "$WORK/clone" 3 && rc=0 || rc=$?
assert_eq "a patch that fits applies (exit 0)" "0" "$rc"
assert_eq "a patch that fits changes the file" $'one\nTWO\nthree' "$(notes)"
assert_file_not_exists "a patch that fits does not wait" "$WORK/waits"

# 2. The race from chardigio/pappardelle#112: the patch starts from a tree that
# holds a PR whose own Sync Back push has not landed yet. The script waits,
# fetches master again, and applies once the other push is there.
setup
make_patch $'one\nTWO\nthree\n' $'one\nTWO\nTHREE\n'
cat >"$WORK/wait.sh" <<EOF
#!/bin/bash
cd "$WORK/seed" && printf 'one\nTWO\nthree\n' >$SUB/notes.txt && git commit -qam other && git push -q origin master
EOF
chmod +x "$WORK/wait.sh"
SYNC_BACK_APPLY_WAIT="$WORK/wait.sh" \
	"$APPLY" "$WORK/pr.diff" "$WORK/clone" 3 >"$WORK/out" 2>&1 && rc=0 || rc=$?
assert_eq "a patch that waits for another push applies (exit 0)" "0" "$rc"
assert_eq "the clone holds the other push and the patch" $'one\nTWO\nTHREE' "$(notes)"
assert_eq "the clone is on the remote master plus the patch" \
	"$(git -C "$WORK/seed" rev-parse HEAD)" "$(git -C "$WORK/clone" rev-parse HEAD)"

# 3. The monorepo really diverged: the script gives up after the attempts and
# leaves the clone without a half-applied patch.
setup
make_patch $'one\nother\nthree\n' $'one\nchanged\nthree\n'
: >"$WORK/waits"
SYNC_BACK_APPLY_WAIT="$WORK/count-wait.sh" \
	"$APPLY" "$WORK/pr.diff" "$WORK/clone" 3 >"$WORK/out" 2>&1 && rc=0 || rc=$?
assert_eq "a patch that never fits fails (exit 1)" "1" "$rc"
assert_eq "it waits between attempts, not after the last one" "2" "$(wc -l <"$WORK/waits" | tr -d ' ')"
assert_eq "a patch that never fits leaves the file alone" $'one\ntwo\nthree' "$(notes)"
assert_contains "a patch that never fits names the manual fallback" \
	"pappardelle-bidirectional-sync" "$(cat "$WORK/out")"

# 4. The change is already on master (for example, someone used the manual
# fallback): there is nothing to do, and the script says so with exit 2.
setup
push_to_remote $'one\nTWO\nthree\n' fallback
make_patch $'one\ntwo\nthree\n' $'one\nTWO\nthree\n'
SYNC_BACK_APPLY_WAIT=true "$APPLY" "$WORK/pr.diff" "$WORK/clone" 3 >"$WORK/out" 2>&1 && rc=0 || rc=$?
assert_eq "a patch already on master exits 2" "2" "$rc"
assert_eq "a patch already on master leaves the file as master has it" $'one\nTWO\nthree' "$(notes)"

summarize
