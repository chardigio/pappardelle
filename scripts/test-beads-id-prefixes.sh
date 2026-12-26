#!/bin/bash

# Test: beads ID recognition is anchored to the repo's configured prefixes
#
# A beads suffix is a content hash, so it can be pure letters, and nothing about
# the shape of `fix-crash` or `dark-mode` distinguishes it from a real ID. idow
# used to route any hyphenated input to the --issue-key branch, so those
# descriptions died on a `bd show` lookup instead of creating an issue.
#
# What this exercises:
# - beads_id_prefixes (global team_prefix, per-profile team_prefix, and each
#   profile's tracker_projects, lowercased and deduplicated)
# - is_beads_issue_key (prefix anchoring, last-hyphen split so hyphenated
#   prefixes survive, underscores, hierarchical .N children)
#
# The prefix set must agree with getBeadsPrefixes in source/config.ts.
#
# Usage: ./test-beads-id-prefixes.sh

set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=SCRIPTDIR/../test/helpers/shell-asserts.sh
source "$SCRIPT_DIR/../test/helpers/shell-asserts.sh"
# shellcheck source=SCRIPTDIR/../test/helpers/shell-fixtures.sh
source "$SCRIPT_DIR/../test/helpers/shell-fixtures.sh"
# shellcheck disable=SC1091
source "$SCRIPT_DIR/provider-helpers.sh"

test_tmpdir TMPDIR_ROOT

assert_key() {
    local test_name="$1"
    local input="$2"
    local config="$3"

    if is_beads_issue_key "$input" "$config" "$NO_BEADS_CONFIG"; then
        pass "$test_name"
    else
        fail "$test_name" "Expected \"$input\" to be recognized as a beads ID"
    fi
}

assert_not_key() {
    local test_name="$1"
    local input="$2"
    local config="$3"

    if is_beads_issue_key "$input" "$config" "$NO_BEADS_CONFIG"; then
        fail "$test_name" "Expected \"$input\" to be treated as a description"
    else
        pass "$test_name"
    fi
}

# Every assertion pins the beads config explicitly: the default is the config of
# whatever repo the suite runs in, whose prefix would leak into the expected sets.
NO_BEADS_CONFIG="$TMPDIR_ROOT/absent/config.yaml"

BEADS_CONFIG="$TMPDIR_ROOT/beads-config.yaml"
printf 'issue-prefix: dbprefix\n' > "$BEADS_CONFIG"

MULTI="$TMPDIR_ROOT/multi.yml"
cat > "$MULTI" <<'YAML'
version: 1
team_prefix: myproj
issue_tracker:
  provider: beads
profiles:
  backend:
    keywords: [api]
    team_prefix: my_service
  vendor:
    keywords: [sdk]
    tracker_projects:
      - 'vendor-sdk'
      - "Other-Thing"
YAML

SOLO="$TMPDIR_ROOT/solo.yml"
printf 'version: 1\nteam_prefix: solo\n' > "$SOLO"

BARE="$TMPDIR_ROOT/bare.yml"
printf 'version: 1\n' > "$BARE"

section "beads_id_prefixes"

assert_eq "collects every configured source, lowercased and sorted" \
    "my_service
myproj
other-thing
vendor-sdk" \
    "$(beads_id_prefixes "$MULTI" "$NO_BEADS_CONFIG")"

assert_eq "just the global prefix when there are no profiles" \
    "solo" "$(beads_id_prefixes "$SOLO" "$NO_BEADS_CONFIG")"

assert_eq "empty when nothing is configured" \
    "" "$(beads_id_prefixes "$BARE" "$NO_BEADS_CONFIG")"

# bd mints IDs under the database's own issue-prefix, which need not match
# team_prefix. Omitting it made those IDs read as prose and file a duplicate.
assert_eq "includes the database issue-prefix" \
    "dbprefix
solo" \
    "$(beads_id_prefixes "$SOLO" "$BEADS_CONFIG")"

assert_eq "just the database issue-prefix when the config sets nothing" \
    "dbprefix" "$(beads_id_prefixes "$BARE" "$BEADS_CONFIG")"

# bd init --prefix (bd 1.3+) leaves issue-prefix commented out in config.yaml
# and keeps the prefix in its database, which only bd reads.
DB_ONLY_CONFIG="$TMPDIR_ROOT/db-only/.beads/config.yaml"
mkdir -p "$(dirname "$DB_ONLY_CONFIG")" "$TMPDIR_ROOT/fakebin"
printf '# issue-prefix: ""\n' > "$DB_ONLY_CONFIG"
cat > "$TMPDIR_ROOT/fakebin/bd" <<'SH'
#!/bin/sh
[ "$*" = "config get issue_prefix --json" ] && [ -d .beads ] &&
    printf '{"key":"issue_prefix","value":"QA"}\n'
SH
chmod +x "$TMPDIR_ROOT/fakebin/bd"
assert_eq "the bd database prefix when config.yaml has none" \
    "qa" "$(PATH="$TMPDIR_ROOT/fakebin:$PATH" PAPPARDELLE_MAIN_REPO_ROOT="$TMPDIR_ROOT/db-only" \
        beads_id_prefixes "$BARE" "$DB_ONLY_CONFIG")"

section "is_beads_issue_key"

assert_key "global prefix" "myproj-a1b2" "$MULTI"
assert_key "hierarchical child" "myproj-a3f8e9.1" "$MULTI"
assert_key "hyphenated tracker_projects prefix" "vendor-sdk-a1b2" "$MULTI"
assert_key "hyphenated prefix with a child suffix" "vendor-sdk-a1b2.2" "$MULTI"
assert_key "underscored per-profile prefix" "my_service-a1b2" "$MULTI"
assert_key "tracker_projects entry matched case-insensitively" "other-thing-hic" "$MULTI"
assert_key "uppercase input of a known prefix" "MYPROJ-A1B2" "$MULTI"

assert_not_key "hyphenated description" "fix-crash" "$MULTI"
assert_not_key "two-word description" "dark-mode" "$MULTI"
assert_not_key "long description" "add-dark-mode-to-settings" "$MULTI"
assert_not_key "known prefix word but not a key shape" "vendor" "$MULTI"
assert_not_key "unknown prefix" "nope-x1" "$MULTI"
assert_not_key "nesting deeper than beads allows" "myproj-a1b2.1.2.3.4" "$MULTI"
assert_not_key "anything at all when no prefix is configured" "solo-a1b2" "$BARE"

DASH_LED="$TMPDIR_ROOT/dash-led.yml"
printf 'version: 1\nteam_prefix: "-eird"\n' > "$DASH_LED"
assert_key "prefix that starts with a hyphen" "-eird-1.1" "$DASH_LED"
assert_not_key "the same key without its leading hyphen" "eird-1" "$DASH_LED"

if is_beads_issue_key "dbprefix-a1b2" "$BARE" "$BEADS_CONFIG"; then
    pass "database issue-prefix alone recognizes a key"
else
    fail "database issue-prefix alone recognizes a key"
fi

summarize
