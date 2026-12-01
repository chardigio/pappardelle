# shellcheck shell=sh
# The test hc guard: what `hc`, `herdr` and `herdr-app` run in a unit test
# run. scripts/unit-tests.ts puts a wrapper for each first on PATH, which runs
#   sh hc-guard.sh <name> <real binary, or empty> <args...>
# Any hc command that needs a core starts one as a launchd job that outlives
# the run, and with HC_SOCKET from a Herdr pane it would be the user's own
# core. So the real binary runs only against a core, herdr server and Herdr
# window whose sockets sit under the run tmpdir.

guard_name=$1
guard_real=$2
shift 2

guard_refuse() {
	guard_why=$1
	shift
	guard_msg="hc guard: refusing $guard_name outside the run tmpdir ($guard_why): $guard_name $*"
	printf '%s\n' "$guard_msg" >&2
	# Callers often discard the exit status, so the run reads this log to fail.
	if [ -n "${PAPPARDELLE_TEST_HC_REFUSALS:-}" ]; then
		printf '%s\n' "$guard_msg" >>"$PAPPARDELLE_TEST_HC_REFUSALS"
	fi
	exit 1
}

guard_resolve_dir() {
	CDPATH='' cd -P -- "$1" 2>/dev/null && pwd -P
}

guard_root=$(guard_resolve_dir "${PAPPARDELLE_TEST_TMPDIR:-/nonexistent}") ||
	guard_refuse "PAPPARDELLE_TEST_TMPDIR is ${PAPPARDELLE_TEST_TMPDIR:-unset}" "$@"

# The directory a socket path names, with shell builtins only: some tests run
# with a PATH that holds little else.
guard_dir_of() {
	case $1 in
	*/*) printf '%s\n' "${1%/*}/" ;;
	*) printf '.\n' ;;
	esac
}

# Succeeds when directory $1 is the run tmpdir or inside it.
guard_inside() {
	guard_dir=$(guard_resolve_dir "$1") || return 1
	case $guard_dir/ in
	"$guard_root"/*) return 0 ;;
	*) return 1 ;;
	esac
}

[ -n "${HC_SOCKET:-}" ] || guard_refuse "HC_SOCKET is unset" "$@"
guard_inside "$(guard_dir_of "$HC_SOCKET")" || guard_refuse "HC_SOCKET is $HC_SOCKET" "$@"
if [ -n "${HERDR_SOCKET_PATH:-}" ]; then
	guard_inside "$(guard_dir_of "$HERDR_SOCKET_PATH")" ||
		guard_refuse "HERDR_SOCKET_PATH is $HERDR_SOCKET_PATH" "$@"
fi
if [ -n "${HERDR_APP_HOME:-}" ]; then
	guard_inside "$HERDR_APP_HOME" || guard_refuse "HERDR_APP_HOME is $HERDR_APP_HOME" "$@"
fi

if [ -z "$guard_real" ]; then
	printf '%s\n' "hc guard: $guard_name is not installed" >&2
	exit 127
fi

exec "$guard_real" "$@"
