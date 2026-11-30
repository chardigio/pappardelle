#!/bin/bash
# Applies a merged PR's diff to a clone of the monorepo, under
# _dev/scripts/pappardelle. The Sync Back workflow calls it.
#
# Why it waits: two PRs that merge close together run their Sync Back jobs at
# the same time. The second diff starts from a main that holds the first PR,
# but the first job may not have pushed to the monorepo yet. A plain
# `git apply` then fails, and every later diff that touches the same lines
# fails too. That is how chardigio/pappardelle#112 (merged 5 seconds after #109)
# broke the chain from 2026-11-24 to 2026-11-27 (STA-3171). So each attempt
# fetches master again, and the script waits between attempts.
#
# Usage: sync-back-apply.sh <patch> <monorepo clone> [attempts]
# Exit:  0 applied, 1 did not apply, 2 already on master (nothing to commit)
# Env:   SYNC_BACK_APPLY_WAIT  the command to run between attempts
#                              (default: sleep 30)
set -euo pipefail

patch=$(cd -- "$(dirname -- "$1")" && pwd)/$(basename -- "$1")
clone=$2
attempts=${3:-10}
wait_cmd=${SYNC_BACK_APPLY_WAIT:-sleep 30}
dir=_dev/scripts/pappardelle

cd -- "$clone"
for ((attempt = 1; attempt <= attempts; attempt++)); do
	git fetch -q --depth=1 origin master
	git reset -q --hard FETCH_HEAD

	if git apply --check --directory="$dir" "$patch" 2>/dev/null; then
		git apply --directory="$dir" "$patch"
		echo "Applied on attempt $attempt of $attempts"
		exit 0
	fi
	if git apply --check --reverse --directory="$dir" "$patch" 2>/dev/null; then
		echo "The change is already on monorepo master, so there is nothing to sync"
		exit 2
	fi

	echo "Attempt $attempt of $attempts: the diff does not apply to monorepo master yet"
	if ((attempt < attempts)); then
		# Word splitting is intended: the command can carry arguments.
		# shellcheck disable=SC2086
		$wait_cmd
	fi
done

git apply --check --directory="$dir" "$patch" || true
echo "::error::git apply failed after $attempts attempts, so the monorepo has diverged. See _docs/2026-03-11-pappardelle-bidirectional-sync.md for the manual fallback steps."
exit 1
