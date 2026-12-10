#!/bin/bash

# Test: create_issue against a Jira config
#
# Runs the real create_issue from provider-helpers.sh with an acli on PATH that
# records its argv, and checks the --type and --project it is handed:
#   --issue-type → issue_tracker.default_issue_type → "Task"
#   --team → team_prefix (uppercased) → "STA"
# and that a create acli reports as failed still yields the issue Jira filed.
#
# Usage: ./scripts/test-create-issue-jira.sh

set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=SCRIPTDIR/../test/helpers/shell-asserts.sh
source "$SCRIPT_DIR/../test/helpers/shell-asserts.sh"
# shellcheck source=SCRIPTDIR/../test/helpers/shell-fixtures.sh
source "$SCRIPT_DIR/../test/helpers/shell-fixtures.sh"
# shellcheck disable=SC1091
source "$SCRIPT_DIR/provider-helpers.sh"

test_tmpdir TMPDIR_ROOT
FAKE_BIN="$TMPDIR_ROOT/bin"
ACLI_ARGV="$TMPDIR_ROOT/acli-argv.txt"
SEARCH_ARGV="$TMPDIR_ROOT/search-argv.txt"
SEARCH_COUNT="$TMPDIR_ROOT/search-count.txt"
# Present: create exits 1 the way acli did for STE-113.
CREATE_FAILS="$TMPDIR_ROOT/create-fails"
# What search prints, until search has run SEARCH_FINDS_FROM - 1 times; before
# that it finds nothing, the way Jira's index trails a create.
SEARCH_RESULT="$TMPDIR_ROOT/search-result.json"
SEARCH_FINDS_FROM="$TMPDIR_ROOT/search-finds-from"
mkdir -p "$FAKE_BIN"
cat > "$FAKE_BIN/acli" <<EOF
#!/bin/bash
case "\$3" in
create)
    printf '%s\n' "\$@" > "$ACLI_ARGV"
    if [[ -e "$CREATE_FAILS" ]]; then
        echo "✗ Error: failed to create a work item"
        exit 1
    fi
    echo "✓ Work item ENG-42 created"
    ;;
search)
    printf '%s\n' "\$@" > "$SEARCH_ARGV"
    echo x >> "$SEARCH_COUNT"
    if [[ -e "$SEARCH_FINDS_FROM" && \$(wc -l < "$SEARCH_COUNT") -lt \$(cat "$SEARCH_FINDS_FROM") ]]; then
        echo "[]"
    else
        cat "$SEARCH_RESULT"
    fi
    ;;
esac
EOF
chmod +x "$FAKE_BIN/acli"
export JIRA_CREATE_LOOKUP_DELAY_SECS=0

# jira_config <top-level yaml> [issue_tracker yaml]: a Jira config with the
# given lines added at the top level and under issue_tracker.
jira_config() {
    printf 'version: 1\n%s\nissue_tracker:\n  provider: jira\n  base_url: https://example.atlassian.net\n%s\n' \
        "$1" "${2:-}" > "$TMPDIR_ROOT/.pappardelle.yml"
}

# create <create_issue args...>: creates an issue with the config jira_config
# last wrote.
create() {
    rm -f "$ACLI_ARGV"
    PATH="$FAKE_BIN:$PATH" create_issue --title "Add dark mode" --prompt "add dark mode" \
        --config "$TMPDIR_ROOT/.pappardelle.yml" "$@"
}

# The value acli got for a flag.
acli_arg() {
    grep -A1 -x -e "$1" "$ACLI_ARGV" 2>/dev/null | tail -n 1
}

# ==========================================================================

section "create_issue reports the issue acli created"
jira_config "team_prefix: ENG"
assert_eq "the key and URL come from acli's output" \
    '{"issue_key":"ENG-42","issue_url":"https://example.atlassian.net/browse/ENG-42"}' "$(create)"

# ==========================================================================

section "the issue type"
jira_config "team_prefix: ENG"
create >/dev/null
assert_eq "defaults to Task" "Task" "$(acli_arg --type)"

jira_config "team_prefix: ENG" "  default_issue_type: Feature"
create >/dev/null
assert_eq "issue_tracker.default_issue_type when set" "Feature" "$(acli_arg --type)"

create --issue-type Bug >/dev/null
assert_eq "--issue-type beats the default" "Bug" "$(acli_arg --type)"

# ==========================================================================

section "the project"
jira_config "team_prefix: eng"
create >/dev/null
assert_eq "team_prefix from the config, uppercased" "ENG" "$(acli_arg --project)"

jira_config ""
create >/dev/null
assert_eq "STA when the config sets no team_prefix" "STA" "$(acli_arg --project)"

jira_config "team_prefix: eng"
create --team OPS >/dev/null
assert_eq "--team beats team_prefix" "OPS" "$(acli_arg --project)"

# ==========================================================================

section "a create acli reports as failed"
jira_config "team_prefix: ENG"
touch "$CREATE_FAILS"

# search_returns <summary>...: the issues the fake search finds, newest first,
# keyed ENG-77, ENG-76, ...
search_returns() {
    local n=77 items=()
    for summary in "$@"; do
        items+=("$(jq -n --arg k "ENG-$n" --arg s "$summary" '{key: $k, fields: {summary: $s}}')")
        n=$((n - 1))
    done
    printf '%s\n' "${items[@]}" | jq -s . > "$SEARCH_RESULT"
    rm -f "$SEARCH_COUNT" "$SEARCH_ARGV"
}

search_returns "Add dark mode" "Add dark mode"
assert_eq "the newest issue with the exact summary is used" \
    '{"issue_key":"ENG-77","issue_url":"https://example.atlassian.net/browse/ENG-77"}' "$(create 2>/dev/null)"
search_jql=$(grep -A1 -x -e --jql "$SEARCH_ARGV" | tail -n 1)
assert_contains "the search is scoped to the project" 'project = "ENG"' "$search_jql"
assert_contains "the search is scoped to issues the user filed" "reporter = currentUser()" "$search_jql"
assert_contains "the search looks back 10 minutes" "created >= -10m" "$search_jql"

search_returns "Add dark mode"
echo 3 > "$SEARCH_FINDS_FROM"
assert_eq "an issue the search index only shows on the last try is still found" \
    '{"issue_key":"ENG-77","issue_url":"https://example.atlassian.net/browse/ENG-77"}' "$(create 2>/dev/null)"
rm -f "$SEARCH_FINDS_FROM"

search_returns "Add dark mode later"
if create >/dev/null 2>&1; then rc=0; else rc=$?; fi
assert_eq "a summary that only resembles the title isn't taken" "1" "$rc"

search_returns
if create >/dev/null 2>&1; then rc=0; else rc=$?; fi
assert_eq "fails when Jira has no such issue" "1" "$rc"
assert_eq "after searching 3 times" "3" "$(wc -l < "$SEARCH_COUNT" | tr -d ' ')"

rm -f "$CREATE_FAILS" "$SEARCH_COUNT"
create >/dev/null
assert_file_not_exists "a create acli reports as done searches for nothing" "$SEARCH_COUNT"

# ==========================================================================

summarize
