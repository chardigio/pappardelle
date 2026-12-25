# shellcheck shell=bash
# Temp directories, config layers, polling and the tmux guard for the
# scripts/test-*.sh that need them. Sourced, so it sets no shell options.
# macOS runs these scripts with its /bin/bash 3.2.

SHELL_FIXTURES_HELPERS=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
SHELL_FIXTURES_ROOT=''
SHELL_FIXTURES_AT_EXIT=':'

# test_tmpdir VAR: sets VAR to a new empty directory, removed with every other
# one when the script exits. Call it as a statement: in a command substitution
# the exit trap would be installed in the subshell and lost.
test_tmpdir() {
	if [[ -z "$SHELL_FIXTURES_ROOT" ]]; then
		SHELL_FIXTURES_ROOT=$(mktemp -d)
		trap '"$SHELL_FIXTURES_AT_EXIT" || true; stop_fixture_processes; rm -rf "$SHELL_FIXTURES_ROOT"' EXIT
		# bash skips the EXIT trap when a signal kills it.
		trap 'exit 130' INT
		trap 'exit 143' TERM
	fi
	local dir
	dir=$(mktemp -d "$SHELL_FIXTURES_ROOT/XXXXXX")
	printf -v "$1" '%s' "$dir"
}

# at_exit FUNCTION: runs FUNCTION when a script that called test_tmpdir exits,
# before its directories are removed. The last call wins.
at_exit() {
	SHELL_FIXTURES_AT_EXIT=$1
}

# stop_fixture_processes: ends every process whose command line names the
# fixtures root, such as a status daemon or a pane monitor the binary started
# detached, which outlive tmux and would keep writing while the exit trap
# removes the root. TERM first, KILL after 5 s.
stop_fixture_processes() {
	[[ -n "$SHELL_FIXTURES_ROOT" ]] || return 0
	local listing line pid pids='' alive _
	listing=$(ps -axo pid=,args=)
	while IFS= read -r line; do
		[[ "$line" == *"$SHELL_FIXTURES_ROOT"* ]] || continue
		read -r pid _ <<<"$line"
		[[ "$pid" != "$$" ]] && pids="$pids $pid"
	done <<<"$listing"
	[[ -n "$pids" ]] || return 0
	# shellcheck disable=SC2086 # one pid per word
	kill $pids 2>/dev/null || true
	for _ in $(seq 1 50); do
		alive=''
		for pid in $pids; do
			kill -0 "$pid" 2>/dev/null && alive="$alive $pid"
		done
		[[ -n "$alive" ]] || return 0
		sleep 0.1
	done
	# shellcheck disable=SC2086 # one pid per word
	kill -9 $alive 2>/dev/null || true
}

# write_config_layers <project yaml> [local yaml] [home yaml]: writes the three
# config layers into a new TMPDIR_ROOT and sets CONFIG_LAYER_ARGS to the
# --config, --local-config and --home-config arguments the resolvers take. An
# empty local or home yaml leaves that layer missing.
write_config_layers() {
	test_tmpdir TMPDIR_ROOT
	mkdir -p "$TMPDIR_ROOT/home"
	CONFIG_LAYER_ARGS=(
		--config "$TMPDIR_ROOT/.pappardelle.yml"
		--local-config "$TMPDIR_ROOT/.pappardelle.local.yml"
		--home-config "$TMPDIR_ROOT/home/.pappardelle.yml"
	)
	printf '%s\n' "$1" >"${CONFIG_LAYER_ARGS[1]}"
	if [[ -n "${2:-}" ]]; then
		printf '%s\n' "$2" >"${CONFIG_LAYER_ARGS[3]}"
	fi
	if [[ -n "${3:-}" ]]; then
		printf '%s\n' "$3" >"${CONFIG_LAYER_ARGS[5]}"
	fi
}

# wait_until cmd...: runs cmd every 0.1 s until it succeeds, giving up after
# WAIT_UNTIL_SECS (15). A command typed into a tmux pane runs in an interactive
# shell that sources the user's rc files first, so a fixed sleep is flaky under
# load.
wait_until() {
	local deadline=$((SECONDS + ${WAIT_UNTIL_SECS:-15}))
	until "$@"; do
		((SECONDS < deadline)) || return 1
		sleep 0.1
	done
}

# drop_space_env: unsets the PAPPARDELLE_* a run inside a space inherits, which
# would point what the script starts at that space's repo, and the state ones
# (PAPPARDELLE_STATE_DB, PAPPARDELLE_STATUS_SOCKET) past a throwaway HOME.
drop_space_env() {
	local name
	for name in $(compgen -e | grep '^PAPPARDELLE_' | grep -v '^PAPPARDELLE_TEST_'); do unset "$name"; done
}

# run_under_tmux_guard "$0" "$@": runs the script again under
# test/helpers/tmux-guard-run.sh, unless it already runs under the guard or
# there is no tmux.
run_under_tmux_guard() {
	if [[ -z "${PAPPARDELLE_TEST_TMUX_REFUSALS:-}" ]] && command -v tmux >/dev/null 2>&1; then
		exec "$SHELL_FIXTURES_HELPERS/tmux-guard-run.sh" bash "$@"
	fi
}
