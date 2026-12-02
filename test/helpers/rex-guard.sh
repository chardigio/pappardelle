# shellcheck shell=sh
# The test rex guard: what `rex` runs in a unit test run. scripts/unit-tests.ts
# puts a wrapper first on PATH, which runs:
#   sh rex-guard.sh <real binary, or empty> <args...>
# Any rex command without an isolated unix:// socket under the run tmpdir would
# connect to the user's own Rex server (or autostart one). Only calls targeting
# a unix:// socket under PAPPARDELLE_TEST_TMPDIR are allowed through.

guard_real=$1
shift 1

guard_refuse() {
	guard_why=$1
	shift
	guard_msg="rex guard: refusing rex outside the run tmpdir ($guard_why): rex $*"
	printf '%s\n' "$guard_msg" >&2
	if [ -n "${PAPPARDELLE_TEST_REX_REFUSALS:-}" ]; then
		printf '%s\n' "$guard_msg" >>"$PAPPARDELLE_TEST_REX_REFUSALS"
	fi
	exit 1
}

guard_resolve_dir() {
	CDPATH='' cd -P -- "$1" 2>/dev/null && pwd -P
}

guard_root=$(guard_resolve_dir "${PAPPARDELLE_TEST_TMPDIR:-/nonexistent}") ||
	guard_refuse "PAPPARDELLE_TEST_TMPDIR is ${PAPPARDELLE_TEST_TMPDIR:-unset}" "$@"

guard_dir_of() {
	case $1 in
	*/*) printf '%s\n' "${1%/*}/" ;;
	*) printf '.\n' ;;
	esac
}

guard_inside() {
	guard_dir=$(guard_resolve_dir "$1") || return 1
	case $guard_dir/ in
	"$guard_root"/*) return 0 ;;
	*) return 1 ;;
	esac
}

guard_check_unix_endpoint() {
	guard_endpoint=$1
	guard_label=$2
	shift 2
	case $guard_endpoint in
	unix://*)
		guard_path=${guard_endpoint#unix://}
		guard_inside "$(guard_dir_of "$guard_path")" ||
			guard_refuse "$guard_label is $guard_endpoint" "$@"
		;;
	*)
		guard_refuse "$guard_label is $guard_endpoint (not unix://)" "$@"
		;;
	esac
}

# Scan arguments for -S/--server (client commands) or --listen/--state-dir (rex server run).
guard_server=${REX_SERVER:-}
guard_listen=''
guard_state_dir=''
guard_is_server_run=0
guard_prev=''
guard_arg1=''
guard_arg2=''
guard_idx=0

for guard_arg in "$@"; do
	guard_idx=$((guard_idx + 1))
	if [ "$guard_idx" -eq 1 ]; then guard_arg1=$guard_arg; fi
	if [ "$guard_idx" -eq 2 ]; then guard_arg2=$guard_arg; fi
	if [ -n "$guard_prev" ]; then
		case $guard_prev in
		server) guard_server=$guard_arg ;;
		listen) guard_listen=$guard_arg ;;
		state-dir) guard_state_dir=$guard_arg ;;
		esac
		guard_prev=''
		continue
	fi
	case $guard_arg in
	-S|--server) guard_prev=server ;;
	--server=*) guard_server=${guard_arg#--server=} ;;
	-S*) guard_server=${guard_arg#-S} ;;
	--listen) guard_prev=listen ;;
	--listen=*) guard_listen=${guard_arg#--listen=} ;;
	--state-dir) guard_prev=state-dir ;;
	--state-dir=*) guard_state_dir=${guard_arg#--state-dir=} ;;
	esac
done

if [ "$guard_arg1" = "server" ] && [ "$guard_arg2" = "run" ]; then
	guard_is_server_run=1
fi

if [ "$guard_is_server_run" -eq 1 ]; then
	[ -n "$guard_listen" ] || guard_refuse "rex server run missing --listen" "$@"
	guard_check_unix_endpoint "$guard_listen" "--listen" "$@"
	if [ -n "$guard_state_dir" ]; then
		guard_inside "$guard_state_dir" ||
			guard_inside "$(guard_dir_of "$guard_state_dir")" ||
			guard_refuse "--state-dir is $guard_state_dir" "$@"
	fi
else
	[ -n "$guard_server" ] || guard_refuse "no -S/--server or REX_SERVER set" "$@"
	guard_check_unix_endpoint "$guard_server" "server" "$@"
fi

if [ -z "$guard_real" ]; then
	printf '%s\n' "rex guard: rex is not installed" >&2
	exit 127
fi

exec "$guard_real" "$@"
