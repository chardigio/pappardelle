#!/bin/bash

# Test: `pappardelle schedule` on a real systemd user manager.
#
# A one-shot wake-up a few seconds out fires `pappardelle schedule fire`, which
# types its message into an agent session on an isolated tmux server; a
# cancelled one leaves no unit behind. Skipped without a systemd user bus.
#
# HOME is a throwaway one, which the timer is handed too, so the supervise log
# is the test's own. The repo name is unique per run, so its units can't
# collide with real ones.
#
# Usage: ./scripts/test-schedule-systemd.sh (it puts itself under
# test/helpers/tmux-guard-run.sh)

set -u

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=SCRIPTDIR/../test/helpers/shell-asserts.sh
source "$SCRIPT_DIR/../test/helpers/shell-asserts.sh"
# shellcheck source=SCRIPTDIR/../test/helpers/shell-fixtures.sh
source "$SCRIPT_DIR/../test/helpers/shell-fixtures.sh"
PROJECT="$(cd "$SCRIPT_DIR/.." && pwd)"

if [[ -z "${XDG_RUNTIME_DIR:-}" ]] || ! command -v systemd-run >/dev/null || ! command -v tmux >/dev/null ||
    ! command -v bun >/dev/null || ! systemctl --user show-environment >/dev/null 2>&1; then
    echo "SKIP: test-schedule-systemd (needs a systemd user manager, tmux and bun)"
    exit 0
fi
run_under_tmux_guard "$0" "$@"
drop_space_env

# A version manager's bun shim finds its config through HOME, so it would fail
# under the throwaway HOME below.
BUN="$(bun -e 'console.log(process.execPath)')"

test_tmpdir ROOT
REPO_NAME="pappardelle-qa-$$"
REPO="$ROOT/$REPO_NAME"
export HOME="$ROOT/home"
mkdir -p "$REPO" "$HOME"
# Set apart from HOME, so a timer that wasn't handed HOME still can't reach
# the real database or status daemon.
export PAPPARDELLE_STATE_DB="$ROOT/state.db"
export PAPPARDELLE_STATUS_SOCKET="$ROOT/status-1.sock"

# Never the live inner server's name, even under the guard.
export PAPPARDELLE_TMUX_SOCKET="pappardelle_inner_test_$$"
T() { tmux -L "$PAPPARDELLE_TMUX_SOCKET" "$@"; }

# shellcheck disable=SC2329  # invoked through at_exit
stop_units_and_tmux() {
    local unit
    for unit in $(systemctl --user list-units --all --plain --no-legend "pappardelle-$REPO_NAME-*" | awk '{print $1}'); do
        systemctl --user stop "$unit" 2>/dev/null
    done
    systemctl --user reset-failed "pappardelle-$REPO_NAME-*" 2>/dev/null
    T kill-server 2>/dev/null
}
at_exit stop_units_and_tmux

git init -q "$REPO"
printf 'version: 1\nteam_prefix: QA\nissue_tracker:\n  provider: jira\n  base_url: https://example.invalid\nprofiles:\n  test:\n    display_name: Test\n' > "$REPO/.pappardelle.yml"
git -C "$REPO" -c user.email=a@b -c user.name=a commit -q --allow-empty -m init

T -f /dev/null new-session -d -s "agent-$REPO_NAME-QA-1" -x 120 -y 20 cat

# The jobs the test's database holds for this repo.
stored_jobs() {
    "$BUN" -e '
        import {Database} from "bun:sqlite";
        const db = new Database(process.argv[1], {readonly: true});
        console.log(db.query("SELECT COUNT(*) AS jobs FROM schedules WHERE repo = ?").get(process.argv[2]).jobs);
    ' "$PAPPARDELLE_STATE_DB" "$REPO_NAME"
}

loaded_timers() {
    systemctl --user list-timers --all --plain --no-legend "pappardelle-$REPO_NAME-*" | wc -l
}

pappardelle() {
    (cd "$REPO" && "$BUN" "$PROJECT/source/cli.tsx" "$@")
}

# shellcheck disable=SC2329  # invoked through wait_until
message_arrived() {
    T capture-pane -p -t "=agent-$REPO_NAME-QA-1:" | grep -q hello-from-a-timer
}

# shellcheck disable=SC2329  # invoked through wait_until
no_wakeups_left() {
    [[ "$(pappardelle schedules)" == "No scheduled wake-ups" ]]
}

section "schedule --at"
# Register QA-1's identity, which the timer resolves its tmux session from.
(cd "$REPO" && "$BUN" "$PROJECT/source/state-cli.ts" prepare-space --repo "$REPO_NAME" --worktree "$ROOT/worktrees/QA-1" --main-root "$REPO" QA-1) >/dev/null
assert_eq "prepared QA-1 identity" 0 "$?"
pappardelle schedule QA-1 --at "$(date -d '+5 seconds' --iso-8601=seconds)" --message hello-from-a-timer >/dev/null
assert_eq "scheduled" 0 "$?"
assert_eq "one timer loaded" 1 "$(loaded_timers)"
assert_eq "the job is a row in the test's database" 1 "$(stored_jobs)"

if WAIT_UNTIL_SECS=40 wait_until message_arrived; then
    pass "the timer typed the message into the session"
else
    fail "the message never arrived"
fi
if wait_until no_wakeups_left; then
    pass "the fired job removed itself"
else
    fail "the fired job removed itself" "Jobs left: $(pappardelle schedules)"
fi
assert_eq "the timer's process removed the row" 0 "$(stored_jobs)"
if "$BUN" -e '
    import {readFileSync} from "node:fs";
    const entries = readFileSync(process.argv[1], "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
    process.exitCode = entries.some(e => typeof e.caller === "string" && e.caller.startsWith("timer:") && e.action === "send" && e.detail === "sent") ? 0 : 1;
' "$HOME/.pappardelle/repos/$REPO_NAME/supervise.jsonl"; then
    pass "the send is logged as the timer's"
else
    fail "no timer send entry in the log"
fi

section "unschedule"
id="$(pappardelle schedule QA-1 --at "$(date -d '+10 minutes' --iso-8601=seconds)" --message later | awk '{print $2}')"
pappardelle unschedule "$id" >/dev/null
assert_eq "unscheduled $id" 0 "$?"
assert_eq "no timer left" 0 "$(loaded_timers)"

summarize
