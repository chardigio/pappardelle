#!/bin/bash

# Test: what the three terminal launchers run
#
# open-iterm-agent.sh, open-ghostty-agent.sh and open-default-terminal-agent.sh
# take their agent and companion pane lines from launch-command.sh. The lines
# are run in real shells, and what each launcher hands its terminal is read
# from a stub osascript, open or tmux, so no terminal opens and it all runs
# without macOS. The AppleScripts themselves are not run.
#
# Usage: ./scripts/test-workspace-launchers.sh (it puts itself under
# test/helpers/tmux-guard-run.sh)

set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=SCRIPTDIR/../test/helpers/shell-asserts.sh
source "$SCRIPT_DIR/../test/helpers/shell-asserts.sh"
# shellcheck source=SCRIPTDIR/../test/helpers/shell-fixtures.sh
source "$SCRIPT_DIR/../test/helpers/shell-fixtures.sh"
run_under_tmux_guard "$0" "$@"

# idow exports the space's socket from `pappardelle space get`.
export PAPPARDELLE_TMUX_SOCKET=pappardelle_inner

# The pane gives the agent's command a terminal, and a failed resume launches
# afresh only on one.
in_terminal() { python3 -c 'import pty, sys; pty.spawn(sys.argv[1:])' "$@" < /dev/null > /dev/null 2>&1 || true; }

# The default-terminal agent line, executed with tmux swapped
# for sh, hands agy the prompt as one literal word through both shell parses,
# behind -i with prompt_args and as a bare word without.
# shellcheck disable=SC2016 # the $ signs are the prompt's own text
PROMPT_RAW='/idow it'"'"'s "q" $HOME $(touch PWNED) `touch PWNED` \\n & x'
for prompt_args in "-i {prompt}" ""; do
    section "prompt survives both shell parses (prompt_args [$prompt_args])"
    test_tmpdir PROMPT_TMP
    mkdir -p "$PROMPT_TMP/bin"
    cat > "$PROMPT_TMP/bin/agy" <<SHIM
#!/bin/bash
printf '<%s>' "\$@" >> "$PROMPT_TMP/argv"
printf '\n' >> "$PROMPT_TMP/argv"
[[ "\$*" == *RESUME_FAIL* ]] && exit 1
exit 0
SHIM
    chmod +x "$PROMPT_TMP/bin/agy"
    PROMPT_TEXT=${PROMPT_RAW//PWNED/$PROMPT_TMP/pwned}
    PROMPT_LINE=$("$SCRIPT_DIR/open-default-terminal-agent.sh" --worktree "$PROMPT_TMP" --issue-key QA-1 \
        --repo-name testrepo --agent-session agent-testrepo-QA-1 --companion-session companion-testrepo-QA-1 \
        --companion-command "" --init-cmd "$PROMPT_TEXT" --agent-command agy \
        --agent-is-claude false --agent-launch-flags "--model m1" --agent-resume-args "--conversation RESUME_FAIL" \
        --agent-prompt-args "$prompt_args" --print-command | head -1)
    # shellcheck disable=SC2001 # a regex replace over one line
    RUNNABLE=$(sed -E "s#tmux -L [^ ]+ new-session -A -s '[^']*'( -e \"[^\"]*\")* #sh -c #" <<< "$PROMPT_LINE")
    PATH="$PROMPT_TMP/bin:$PATH" in_terminal sh -c "$RUNNABLE"
    PROMPT_ARGV="${prompt_args:+<-i>}<$PROMPT_TEXT QA-1>"
    assert_eq "resume attempt" "<--model><m1><--conversation><RESUME_FAIL>$PROMPT_ARGV" "$(sed -n 1p "$PROMPT_TMP/argv")"
    assert_eq "fresh launch" "<--model><m1>$PROMPT_ARGV" "$(sed -n 2p "$PROMPT_TMP/argv")"
    assert_eq "nothing in the prompt ran" "no" "$([[ -e "$PROMPT_TMP/pwned" ]] && echo yes || echo no)"
done

# Both default-terminal pane lines, executed with tmux swapped
# for a shim, cd into a worktree whose path holds quotes and a $(), title the
# pane with the key and name the sessions it is given, quotes and all, and
# claude gets the key as one --name word, without running any of the inputs.
section "worktree path, repo name and key survive the pane shell"
test_tmpdir PATH_TMP
mkdir -p "$PATH_TMP/bin"
PATH_WT="$PATH_TMP/o'brien \$(touch $PATH_TMP/pwned) it's \"wt\""
mkdir -p "$PATH_WT"
# shellcheck disable=SC2016 # the $ signs are the key's own text
PATH_KEY='QA-%s '"'"'x'"'"' $(touch pwned) "q"'
cat > "$PATH_TMP/bin/tmux" <<SHIM
#!/bin/bash
printf '%s\n' "\$PWD" >> "$PATH_TMP/pwd"
printf '%s\n' "\$6" >> "$PATH_TMP/session"
(( \$# > 6 )) && printf '%s' "\${@: -1}" > "$PATH_TMP/agent-command"
exit 0
SHIM
cat > "$PATH_TMP/bin/claude" <<SHIM
#!/bin/bash
printf '<%s>' "\$@" >> "$PATH_TMP/argv"
printf '\n' >> "$PATH_TMP/argv"
[[ "\$*" == *--continue* ]] && exit 1
exit 0
SHIM
chmod +x "$PATH_TMP/bin/tmux" "$PATH_TMP/bin/claude"
{ read -r AGENT_PANE_LINE; read -r COMPANION_PANE_LINE; } < <("$SCRIPT_DIR/open-default-terminal-agent.sh" \
    --worktree "$PATH_WT" --issue-key "$PATH_KEY" --repo-name "bob's dad's app" \
    --agent-session "agent-bob's dad's app-$PATH_KEY" --companion-session "companion-bob's dad's app-$PATH_KEY" \
    --companion-command "" --no-prompt --print-command)
PATH_TITLE=$(printf '\033]0;%s\007' "$PATH_KEY")
# Run from $PATH_TMP so anything that runs before the line's cd lands where the
# last check looks, not in the checkout.
assert_eq "agent pane is titled with the key" "$PATH_TITLE" \
    "$(cd "$PATH_TMP" && PATH="$PATH_TMP/bin:$PATH" bash -c "$AGENT_PANE_LINE" 2>&1)"
assert_eq "companion pane is titled with the key" "$PATH_TITLE" \
    "$(cd "$PATH_TMP" && PATH="$PATH_TMP/bin:$PATH" bash -c "$COMPANION_PANE_LINE" 2>&1)"
assert_eq "both panes start in the worktree" "$PATH_WT"$'\n'"$PATH_WT" "$(cat "$PATH_TMP/pwd" 2>/dev/null)"
assert_eq "sessions get the names they are given" \
    "agent-bob's dad's app-$PATH_KEY"$'\n'"companion-bob's dad's app-$PATH_KEY" \
    "$(cat "$PATH_TMP/session" 2>/dev/null)"
# tmux runs the session command through sh -c in the worktree.
(cd "$PATH_WT" && PATH="$PATH_TMP/bin:$PATH" in_terminal sh -c "$(cat "$PATH_TMP/agent-command" 2>/dev/null)")
assert_eq "claude gets the key as one --name word" \
    "<--name><$PATH_KEY><--continue>"$'\n'"<--name><$PATH_KEY>" "$(cat "$PATH_TMP/argv" 2>/dev/null)"
assert_eq "nothing in the inputs ran" "no" \
    "$([[ -e "$PATH_TMP/pwned" || -e "$PATH_WT/pwned" ]] && echo yes || echo no)"

# The names come from the space's stored identity, so a launcher attaches to
# what it is given, even a name that agent-<repo>-<key> would never spell.
section "the default-terminal launcher attaches to the names it is given"
NAMED_LINES=$("$SCRIPT_DIR/open-default-terminal-agent.sh" --worktree /tmp/wt --issue-key QA-1 \
    --repo-name testrepo --agent-session hand.named_agent --companion-session hand-named_companion \
    --no-prompt --print-command)
assert_eq "agent pane" "1" "$(sed -n 1p <<< "$NAMED_LINES" | grep -c "new-session -A -s 'hand.named_agent'" || true)"
assert_eq "companion pane" "1" "$(sed -n 2p <<< "$NAMED_LINES" | grep -c "new-session -A -s 'hand-named_companion'" || true)"

# A socket that is a path takes tmux's -S, in both panes and past any space in
# it. -L would look for a socket of that name in tmux's own directory.
section "a path tmux socket"
test_tmpdir SOCKET_TMP
mkdir -p "$SOCKET_TMP/bin"
cat > "$SOCKET_TMP/bin/tmux" <<SHIM
#!/bin/bash
printf '<%s>' "\${@:1:5}" >> "$SOCKET_TMP/argv"
printf '\n' >> "$SOCKET_TMP/argv"
SHIM
chmod +x "$SOCKET_TMP/bin/tmux"
while IFS= read -r SOCKET_LINE; do
    PATH="$SOCKET_TMP/bin:$PATH" bash -c "$SOCKET_LINE" > /dev/null
done < <(PAPPARDELLE_TMUX_SOCKET="$SOCKET_TMP/in ner.sock" "$SCRIPT_DIR/open-default-terminal-agent.sh" \
    --worktree "$SOCKET_TMP" --issue-key QA-1 --repo-name testrepo --agent-session agent-testrepo-QA-1 \
    --companion-session companion-testrepo-QA-1 --no-prompt --print-command)
SOCKET_ARGV="<-S><$SOCKET_TMP/in ner.sock><new-session><-A><-s>"
assert_eq "both panes reach the server at that path" "$SOCKET_ARGV"$'\n'"$SOCKET_ARGV" "$(cat "$SOCKET_TMP/argv" 2>/dev/null)"

# The generated .command, run against a private tmux
# server, rebuilds a viewer that lost a pane inside the same session. Killing
# the viewer and creating it again can empty the user's default server, and a
# new-session that reaches a server on its way out fails with it.
section "the default-terminal viewer is rebuilt in place"
test_tmpdir VIEW_TMP
REAL_TMUX=$(command -v tmux)
mkdir -p "$VIEW_TMP/bin" "$VIEW_TMP/home" "$VIEW_TMP/wt"
: > "$VIEW_TMP/tmux.conf"
cat > "$VIEW_TMP/bin/tmux" <<SHIM
#!/bin/bash
# The panes' attach to the inner server is recorded and stood in for by a sleep.
if [[ "\$1" == -L ]]; then printf '%s\n' "\$*" >> "$VIEW_TMP/inner"; exec sleep 600; fi
# attach needs a terminal, and so does a session made attached, for which a
# control client stands in.
[[ "\$1" == attach ]] && exit 0
control=()
[[ "\$1" == new-session && "\$2" != -d ]] && control=(-C)
exec env -u TMUX -u TMUX_PANE "$REAL_TMUX" "\${control[@]}" -f "$VIEW_TMP/tmux.conf" -S "$TMUX_TMPDIR/view" "\$@"
SHIM
cat > "$VIEW_TMP/bin/open" <<'SHIM'
#!/bin/bash
exec bash "$1"
SHIM
chmod +x "$VIEW_TMP/bin/tmux" "$VIEW_TMP/bin/open"
vrun() { HOME="$VIEW_TMP/home" PATH="$VIEW_TMP/bin:$PATH" SHELL=/bin/sh PAPPARDELLE_TMUX_SOCKET=view_inner "$@"; }
vtmux() { vrun tmux "$@"; }
open_viewer() {
    vrun "$SCRIPT_DIR/open-default-terminal-agent.sh" --worktree "$VIEW_TMP/wt" --issue-key QA-1 \
        --repo-name testrepo --agent-session agent-testrepo-QA-1 --companion-session companion-testrepo-QA-1 \
        --companion-command "" --no-prompt >/dev/null 2>&1 || true
}
VIEWER="=pappardelle-view-testrepo-QA-1:"
vtmux new-session -d -s pappardelle-view-testrepo-QA-1 "sleep 600"
BEFORE=$(vtmux display-message -p -t "$VIEWER" '#{pid} #{session_id}')
open_viewer
assert_eq "the last session on the server is the same one afterwards" "$BEFORE" \
    "$(vtmux display-message -p -t "$VIEWER" '#{pid} #{session_id}' 2>/dev/null)"
assert_eq "it has the agent and companion panes" "2" "$(vtmux list-panes -t "$VIEWER" 2>/dev/null | wc -l | tr -d ' ')"
# shellcheck disable=SC2329  # invoked through wait_until
both_panes_attached() { [[ "$(grep -c '' "$VIEW_TMP/inner" 2>/dev/null)" == 2 ]]; }
wait_until both_panes_attached || true
assert_eq "both panes attach to the inner sessions" \
    "-L view_inner new-session -A -s agent-testrepo-QA-1"$'\n'"-L view_inner new-session -A -s companion-testrepo-QA-1" \
    "$(cut -d' ' -f1-6 "$VIEW_TMP/inner" 2>/dev/null | sort)"
assert_eq "the agent pane is the active one" "1" \
    "$(vtmux display-message -p -t "$VIEWER" '#{pane_start_command}' | grep -c 'agent-testrepo-QA-1' || true)"
vtmux kill-server 2>/dev/null || true
echo 'set -g destroy-unattached on' > "$VIEW_TMP/tmux.conf"
# The control client stays attached until its input ends.
open_viewer < <(sleep 10) &
# shellcheck disable=SC2329  # invoked through wait_until
viewer_has_both_panes() { [[ "$(vtmux list-panes -t "$VIEWER" 2>/dev/null | wc -l | tr -d ' ')" == 2 ]]; }
wait_until viewer_has_both_panes || true
assert_eq "a missing viewer is created with both panes, also where tmux destroys unattached sessions" "2" \
    "$(vtmux list-panes -t "$VIEWER" 2>/dev/null | wc -l | tr -d ' ')"
vtmux kill-server 2>/dev/null || true

launcher() {
    "$SCRIPT_DIR/open-$1-agent.sh" --worktree /tmp/wt --issue-key QA-1 --repo-name testrepo \
        --agent-session agent-testrepo-QA-1 --companion-session companion-testrepo-QA-1 "${@:2}"
}

section "the lines the panes run"
CLAUDE_LINES=$(cat <<'LINES'
AGENT_CMD='claude'; AGENT_FLAGS=' --dangerously-skip-permissions --yolo --model '\''opus[1m]'\'''; AGENT_RESUME=' --continue'; AGENT_NAME=' --name '\''QA-1'\'''; AGENT_PROMPT_WORDS=''\''/idow QA-1'\'''; cd '/tmp/wt' && printf '\033]0;%s\007' 'QA-1' && tmux -L pappardelle_inner new-session -A -s 'agent-testrepo-QA-1' "$AGENT_CMD$AGENT_FLAGS$AGENT_NAME$AGENT_RESUME $AGENT_PROMPT_WORDS || { printf '\033[A\033[2K'; [ ! -t 0 ]; } || $AGENT_CMD$AGENT_FLAGS$AGENT_NAME $AGENT_PROMPT_WORDS"
COMPANION_CMD='lazygit'; cd '/tmp/wt' && printf '\033]0;%s\007' 'QA-1' && tmux -L pappardelle_inner new-session -A -s 'companion-testrepo-QA-1' /bin/sh -c '"$1" -ic "$2$(printf "\n:")"; exec "$1" -l' sh "${SHELL:-/bin/sh}" "$COMPANION_CMD"
LINES
)
CODEX_LINES=$(cat <<'LINES'
AGENT_CMD='codex'; AGENT_FLAGS=''; AGENT_RESUME=''; AGENT_NAME=''; cd '/tmp/wt' && printf '\033]0;%s\007' 'QA-1' && tmux -L pappardelle_inner new-session -A -s 'agent-testrepo-QA-1' "$AGENT_CMD$AGENT_FLAGS$AGENT_NAME"
cd '/tmp/wt' && printf '\033]0;%s\007' 'QA-1' && tmux -L pappardelle_inner new-session -A -s 'companion-testrepo-QA-1'
LINES
)
CLAUDE_ARGS=(--skip-permissions --agent-command claude --agent-is-claude true --agent-args --yolo
    --agent-resume-args --continue --agent-launch-flags "--model 'opus[1m]'" --companion-command lazygit --init-cmd /idow)
CODEX_ARGS=(--agent-command codex --agent-is-claude false --companion-command "" --no-prompt)
assert_eq "claude, with every kind of flag, a resume and a prompt" "$CLAUDE_LINES" \
    "$(launcher default-terminal "${CLAUDE_ARGS[@]}" --print-command)"
assert_eq "codex, with nothing to resume, no prompt and a plain companion shell" "$CODEX_LINES" \
    "$(launcher default-terminal "${CODEX_ARGS[@]}" --print-command)"

# The key alone says nothing new to a resumed conversation.
KEY_LINE=$(launcher default-terminal --companion-command "" --print-command | head -1)
# shellcheck disable=SC2016 # the line is expanded by the pane's shell
assert_eq "without an init command only the fresh launch gets the key" \
    '"$AGENT_CMD$AGENT_FLAGS$AGENT_NAME$AGENT_RESUME || { printf '"'"'\033[A\033[2K'"'"'; [ ! -t 0 ]; } || $AGENT_CMD$AGENT_FLAGS$AGENT_NAME $AGENT_PROMPT_WORDS"' \
    "${KEY_LINE##*"'agent-testrepo-QA-1' "}"

# iTerm and Ghostty start each pane with a command that decodes its line and
# evals it, so running that command with a stub shell for the login shell
# gives back the line.
section "iTerm and Ghostty start their panes with those lines"
test_tmpdir APP_TMP
mkdir -p "$APP_TMP/bin"
cat > "$APP_TMP/bin/osascript" <<SHIM
#!/bin/bash
shift
printf '%s\n' "\$@" > "$APP_TMP/argv"
SHIM
cat > "$APP_TMP/bin/pane-shell" <<'SHIM'
#!/bin/bash
# The pane's shell, run as -ilc <script>, then as -l once the line is done.
[[ "$1" == -ilc ]] || exit 0
eval() { printf '%s\n' "$1"; }
builtin eval "$2"
SHIM
chmod +x "$APP_TMP/bin/osascript" "$APP_TMP/bin/pane-shell"
on_app() {
    PATH="$APP_TMP/bin:$PATH" SHELL="$APP_TMP/bin/pane-shell" launcher "$@" > /dev/null
}
pane_line() { sh -c "$(sed -n "$1p" "$APP_TMP/argv")"; }
on_app iterm "${CLAUDE_ARGS[@]}"
assert_eq "iTerm is told the key" "QA-1" "$(sed -n 1p "$APP_TMP/argv")"
assert_eq "iTerm's panes" "$CLAUDE_LINES" "$(pane_line 2; pane_line 3)"
on_app ghostty --window-id tab-group-abc123 "${CLAUDE_ARGS[@]}"
assert_eq "Ghostty is told the worktree and the window" "/tmp/wt"$'\n'"tab-group-abc123" "$(sed -n 1,2p "$APP_TMP/argv")"
assert_eq "Ghostty's panes" "$CLAUDE_LINES" "$(pane_line 3; pane_line 4)"

section "idow captures the window after --open is parsed"
# idow resolves its config before it parses arguments, so a capture placed with
# the config sees an unset OPEN_WORKSPACE and silently never runs, disabling
# window targeting altogether.
IDOW="$SCRIPT_DIR/idow"
PARSE_LINE=$(grep -n '^OPEN_WORKSPACE=false$' "$IDOW" | head -1 | cut -d: -f1)
CAPTURE_LINE=$(grep -n '^GHOSTTY_WINDOW_ID=""$' "$IDOW" | head -1 | cut -d: -f1)
STEP1_LINE=$(grep -n '^# Step 1: Select profile' "$IDOW" | head -1 | cut -d: -f1)
if [[ -n "$PARSE_LINE" && -n "$CAPTURE_LINE" && -n "$STEP1_LINE" \
      && "$CAPTURE_LINE" -gt "$PARSE_LINE" && "$CAPTURE_LINE" -lt "$STEP1_LINE" ]]; then
    pass "capture sits between --open parsing and the first slow step"
else
    fail "capture sits between --open parsing and the first slow step" \
        "Expected: parse < capture < step 1" "Actual:   parse=$PARSE_LINE capture=$CAPTURE_LINE step1=$STEP1_LINE"
fi

summarize
