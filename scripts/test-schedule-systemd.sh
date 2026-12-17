#!/bin/bash

# Test: `pappardelle schedule` on a real systemd user manager.
#
# A one-shot wake-up a few seconds out fires `pappardelle schedule fire`, which
# types its message into an agent session on an isolated tmux server; a
# cancelled one leaves no unit behind. Skipped without a systemd user bus.
#
# The tmux server lives under its own TMUX_TMPDIR with $TMUX unset, and is
# killed through its socket path only. HOME is a throwaway one, which the timer
# is handed too, so the supervise log is the test's own. The repo name is
# unique per run, so its units can't collide with real ones.
#
# Usage: ./test-schedule-systemd.sh

set -u

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=SCRIPTDIR/../test/helpers/shell-asserts.sh
source "$SCRIPT_DIR/../test/helpers/shell-asserts.sh"
PROJECT="$(cd "$SCRIPT_DIR/.." && pwd)"

if [[ -z "${XDG_RUNTIME_DIR:-}" ]] || ! command -v systemd-run >/dev/null || ! command -v bun >/dev/null ||
    ! systemctl --user show-environment >/dev/null 2>&1; then
    echo "SKIP: test-schedule-systemd (needs a systemd user manager and bun)"
    exit 0
fi

# A version manager's bun shim finds its config through HOME, so it would fail
# under the throwaway HOME below. Ahead of the guard, which puts its tmux first.
PATH="$(dirname "$(bun -e 'console.log(process.execPath)')"):$PATH"
TMUX_GUARD_ENV=$("$SCRIPT_DIR/../test/helpers/tmux-guard-env.sh") || exit 1
eval "$TMUX_GUARD_ENV"
TMUX_REFUSALS=${PAPPARDELLE_TEST_TMUX_REFUSALS:-}

ROOT="$(mktemp -d /tmp/pq-XXXXXX)"
REPO_NAME="pappardelle-qa-$(basename "$ROOT" | cut -d- -f2 | tr '[:upper:]' '[:lower:]')"
REPO="$ROOT/$REPO_NAME"
export TMUX_TMPDIR="$ROOT/t"
export HOME="$ROOT/home"
mkdir -p "$REPO" "$TMUX_TMPDIR" "$HOME"
SOCKET=""

T() { env -u TMUX -u TMUX_PANE tmux -L pappardelle_inner "$@"; }

# shellcheck disable=SC2329  # invoked via trap
cleanup() {
    local status=$?
    for unit in $(systemctl --user list-units --all --plain --no-legend "pappardelle-$REPO_NAME-*" | awk '{print $1}'); do
        systemctl --user stop "$unit" 2>/dev/null
    done
    systemctl --user reset-failed "pappardelle-$REPO_NAME-*" 2>/dev/null
    if [[ -n "$SOCKET" && "$SOCKET" == "$TMUX_TMPDIR"/* ]]; then
        env -u TMUX -u TMUX_PANE tmux -S "$SOCKET" kill-server 2>/dev/null
    fi
    rm -rf "$ROOT"
    "$SCRIPT_DIR/../test/helpers/tmux-guard-env.sh" --finish "$TMUX_REFUSALS" || status=1
    exit "$status"
}
trap cleanup EXIT

git init -q "$REPO"
printf 'version: 1\nteam_prefix: QA\nissue_tracker:\n  provider: jira\n  base_url: https://example.invalid\nprofiles:\n  test:\n    display_name: Test\n' > "$REPO/.pappardelle.yml"
git -C "$REPO" -c user.email=a@b -c user.name=a commit -q --allow-empty -m init

T -f /dev/null new-session -d -s "agent-$REPO_NAME-QA-1" -x 120 -y 20 cat
SOCKET="$(T display-message -p '#{socket_path}')"
if [[ "$SOCKET" != "$TMUX_TMPDIR"/* ]]; then
    echo "tmux is not isolated: $SOCKET"
    exit 1
fi

# This may itself run inside a space, whose PAPPARDELLE_* would point the
# timer at that space's repo.
for name in $(compgen -e | grep '^PAPPARDELLE_' | grep -v '^PAPPARDELLE_TEST_'); do unset "$name"; done
# Set apart from HOME, so a timer that wasn't handed HOME still can't reach
# the real database or status daemon.
export PAPPARDELLE_STATE_DB="$ROOT/state.db"
export PAPPARDELLE_STATUS_SOCKET="$ROOT/status-1.sock"

# The jobs the test's database holds for this repo.
stored_jobs() {
    bun -e '
        import {Database} from "bun:sqlite";
        const db = new Database(process.argv[1], {readonly: true});
        console.log(db.query("SELECT COUNT(*) AS jobs FROM schedules WHERE repo = ?").get(process.argv[2]).jobs);
    ' "$PAPPARDELLE_STATE_DB" "$REPO_NAME"
}

pappardelle() {
    (cd "$REPO" && env -u TMUX -u TMUX_PANE bun "$PROJECT/source/cli.tsx" "$@")
}

echo "schedule --at"
# Register QA-1's identity, which the timer resolves its tmux session from.
if (cd "$REPO" && env -u TMUX -u TMUX_PANE bun "$PROJECT/source/state-cli.ts" prepare-space --repo "$REPO_NAME" --worktree "$ROOT/worktrees/QA-1" --main-root "$REPO" QA-1) >/dev/null; then
    pass "prepared QA-1 identity"
else
    fail "prepare-space exited $?"
fi
at="$(date -d '+5 seconds' --iso-8601=seconds)"
if pappardelle schedule QA-1 --at "$at" --message hello-from-a-timer >/dev/null; then
    pass "scheduled"
else
    fail "schedule exited $?"
fi
units="$(systemctl --user list-timers --all --plain --no-legend "pappardelle-$REPO_NAME-*" | wc -l)"
if [[ "$units" -eq 1 ]]; then pass "one timer loaded"; else fail "expected one timer, found $units"; fi
jobs="$(stored_jobs)"
if [[ "$jobs" -eq 1 ]]; then pass "the job is a row in the test's database"; else fail "expected one stored job, found $jobs"; fi

seen=""
for _ in $(seq 1 40); do
    if T capture-pane -p -t "=agent-$REPO_NAME-QA-1:" | grep -q hello-from-a-timer; then
        seen=yes
        break
    fi
    sleep 1
done
if [[ -n "$seen" ]]; then pass "the timer typed the message into the session"; else fail "the message never arrived"; fi
sleep 2
left="$(pappardelle schedules)"
if [[ "$left" == "No scheduled wake-ups" ]]; then pass "the fired job removed itself"; else fail "jobs left: $left"; fi
jobs="$(stored_jobs)"
if [[ "$jobs" -eq 0 ]]; then pass "the timer's process removed the row"; else fail "$jobs stored jobs left"; fi
if bun -e '
    import {readFileSync} from "node:fs";
    const entries = readFileSync(process.argv[1], "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
    process.exitCode = entries.some(e => typeof e.caller === "string" && e.caller.startsWith("timer:") && e.action === "send" && e.detail === "sent") ? 0 : 1;
' "$HOME/.pappardelle/repos/$REPO_NAME/supervise.jsonl"; then
    pass "the send is logged as the timer's"
else
    fail "no timer send entry in the log"
fi

echo "unschedule"
id="$(pappardelle schedule QA-1 --at "$(date -d '+10 minutes' --iso-8601=seconds)" --message later | awk '{print $2}')"
if pappardelle unschedule "$id" >/dev/null; then pass "unscheduled $id"; else fail "unschedule failed"; fi
units="$(systemctl --user list-timers --all --plain --no-legend "pappardelle-$REPO_NAME-*" | wc -l)"
if [[ "$units" -eq 0 ]]; then pass "no timer left"; else fail "$units timers left"; fi

summarize
