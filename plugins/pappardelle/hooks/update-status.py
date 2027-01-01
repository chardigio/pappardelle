#!/usr/bin/env python3
"""
Claude Code hook to update Pappardelle status.
This script is called by Claude Code hooks to report status changes.

Follows Claude Island's event-forward model where every hook event updates state.

Usage:
    update-status.py <status> [--tool <tool_name>]

Status values:
    - processing: Claude is actively working
    - running_tool: Claude is using a tool
    - waiting_for_input: Claude finished turn / waiting for user
    - waiting_for_approval: Claude needs permission approval
    - compacting: Context window is being compacted
    - ended: Session terminated
    - error: An error occurred
"""

from __future__ import annotations

import json
import os
import sys
import time
from pathlib import Path

TYPE_CHECKING = False
if TYPE_CHECKING:
    from typing import Any, Optional

# This runs on almost every event of every agent, and each run is a new
# Python (STA-3635). A module loads when an event needs it: the session
# recorder and the database bring subprocess, sqlite3 and more, which a
# report of a tool call never uses.
_loaded: dict[str, Any] = {}


def _load(name: str) -> Any:
    """A module beside this script, loaded by path: the script's name has a
    hyphen, and nothing puts its directory on the import path."""
    if name not in _loaded:
        import importlib.util

        spec = importlib.util.spec_from_file_location(name, Path(__file__).parent / f"{name}.py")
        if not (spec and spec.loader):
            raise ImportError(f"Could not load {name}")
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        _loaded[name] = module
    return _loaded[name]


state_paths = _load("state_paths")
pending_calls = _load("pending_calls")

# What agent_session.py records for (its RECORDED_EVENTS).
SESSION_EVENTS = ("SessionStart", "UserPromptSubmit")


def event_time_ms() -> int:
    """When this hook's event happened (event_time.py)."""
    return _load("event_time").event_time_ms()


def record_agent_session(payload: dict[str, Any]) -> None:
    """Record Claude's session id for the space (agent_session.py)."""
    if payload.get("hook_event_name") in SESSION_EVENTS:
        _load("agent_session").record_agent_session(payload, is_claude_hook=True)


def send_status(path: str, state: dict[str, Any]) -> bool:
    """Send one hook event to the status daemon. True when it was sent."""
    return _load("status_socket").send_status(path, state)


# Debug mode - logs all hook events to a file
# Set PAPPARDELLE_DEBUG=1 environment variable to enable logging
DEBUG = os.environ.get("PAPPARDELLE_DEBUG", "0") == "1"


def log_debug(message: str, data: Any = None) -> None:
    """Log debug information to a file."""
    if not DEBUG:
        return
    log_dir = Path.home() / ".pappardelle" / "logs"
    log_dir.mkdir(parents=True, exist_ok=True)
    log_file = log_dir / "hook-events.log"

    timestamp = time.strftime("%Y-%m-%dT%H:%M:%S")
    with open(log_file, "a") as f:
        f.write(f"[{timestamp}] {message}\n")
        if data:
            f.write(f"  Data: {json.dumps(data, indent=2)}\n")


def _qualify(repo_name: str, name: str) -> str:
    # As hookStatusKey in source/claude-status.ts.
    return f"{repo_name}-{name}".replace("/", "-")


def get_workspace_name(cwd: Optional[str] = None) -> Optional[str]:
    """The status key: the space's key qualified by repo, since two repos can
    have spaces with the same key. Mirrors hookStatusKey() in
    source/claude-status.ts.

    The space is the stored one whose worktree holds cwd, and main reports
    under its key like any space. None when no stored space holds cwd:
    nothing reads a status from outside one.
    """
    # The session's repo, set by start-agent-session.sh and the TUI. It is the
    # name the TUI reads under.
    repo = os.environ.get("PAPPARDELLE_REPO", "").strip()
    # The space this pane belongs to, set on the tmux session by
    # start-agent-session.sh. It wins over the cwd: a Claude resumed from
    # another directory inside the pane still reports under the space shown.
    space = os.environ.get("PAPPARDELLE_SPACE", "").strip()
    if space:
        return _qualify(repo, space) if repo else space
    if cwd is None:
        try:
            cwd = os.getcwd()
        except OSError:
            # A deleted worktree, which no stored space holds.
            return None
    row = _load("state_db").space_at_path(cwd)
    return _qualify(row.repo, row.key) if row else None


def hook_scratch_dir() -> Path:
    """Where the hook keeps what it needs between events of one agent."""
    return state_paths.state_dir() / "hook-scratch"


def update_status(
    status: str,
    tool_name: Optional[str] = None,
    session_id: Optional[str] = None,
    event: Optional[str] = None,
    cwd: Optional[str] = None,
    workspace: Optional[str] = None,
    at_ms: Optional[int] = None,
) -> None:
    """Report a status. `at_ms` is when its event happened: the daemon keeps
    the report of the latest event, whichever hook finishes last."""
    workspace = workspace or get_workspace_name(cwd)
    if workspace is None:
        return

    state: dict[str, Any] = {
        "sessionId": session_id or os.environ.get("CLAUDE_SESSION_ID", "unknown"),
        "workspaceName": workspace,
        "status": status,
        "lastUpdate": event_time_ms() if at_ms is None else at_ms,
    }

    if tool_name:
        state["currentTool"] = tool_name
    if event:
        state["event"] = event
    if cwd:
        state["cwd"] = cwd

    send_status(state_paths.status_socket_path(), state)


def track_pending_call(input_data: dict[str, Any], workspace: str, at_ms: int) -> None:
    """Keep the calls that haven't finished, for the supervisor to tell which
    one a permission prompt is for. `at_ms` is when the event happened."""
    event = input_data.get("hook_event_name")
    directory = pending_calls.pending_calls_dir(hook_scratch_dir(), workspace)
    call = str(input_data.get("tool_use_id") or "")
    if event == "PreToolUse" and call:
        pending_calls.record_call(
            directory,
            call,
            str(input_data.get("tool_name") or ""),
            input_data.get("tool_input"),
            input_data.get("cwd"),
            at_ms,
        )
    elif event in ("PostToolUse", "PostToolUseFailure") and call:
        pending_calls.finish_call(directory, call)
    # Not on Stop: background subagents keep calling tools after the main turn ends.
    elif event in ("UserPromptSubmit", "SessionStart", "SessionEnd"):
        pending_calls.clear_calls(directory, before_ms=at_ms)


def prompting_tool(input_data: dict[str, Any], workspace: Optional[str]) -> Optional[str]:
    """The tool a permission_prompt notification is for, as far as it can be told."""
    directory = pending_calls.pending_calls_dir(hook_scratch_dir(), workspace) if workspace else None
    transcript = input_data.get("transcript_path")
    try:
        return pending_calls.prompting_tool(
            input_data.get("message"), directory, Path(transcript) if transcript else None
        )
    except (OSError, ValueError, KeyError) as e:
        log_debug(f"Reading the pending calls failed: {e}")
        return None


def main() -> None:
    # Read hook input from stdin
    try:
        input_data = json.load(sys.stdin)
    except json.JSONDecodeError:
        input_data = {}

    log_debug(f"Hook invoked with argv={sys.argv}", input_data)

    # Claude already runs this hook on every event, so it records Claude's
    # session id here rather than through a second hook entry.
    try:
        record_agent_session(input_data)
    except Exception as e:
        log_debug(f"Recording the agent session failed: {e}")

    cwd = input_data.get("cwd")
    workspace = get_workspace_name(cwd)

    # Determine status from command line args or hook event
    if len(sys.argv) > 1:
        status = sys.argv[1]
        tool_name: Optional[str] = None
        if "--tool" in sys.argv:
            tool_idx = sys.argv.index("--tool")
            if tool_idx + 1 < len(sys.argv):
                tool_name = sys.argv[tool_idx + 1]
    else:
        # Determine from hook event — follows Claude Island's event-forward model
        # where every event updates state uniformly without tool-specific special-casing
        hook_event = input_data.get("hook_event_name", "")
        tool_name = input_data.get("tool_name")

        if hook_event == "UserPromptSubmit":
            status = "processing"
        elif hook_event == "PreToolUse":
            status = "running_tool"
        elif hook_event in ("PostToolUse", "PostToolUseFailure"):
            status = "processing"
        elif hook_event == "Stop":
            status = "waiting_for_input"
        elif hook_event == "SubagentStop":
            # Claude's own helper agents stop with no agent_type, often while
            # a permission prompt is up; reporting that would replace the
            # prompt's record.
            if not input_data.get("agent_type"):
                sys.exit(0)
            status = "waiting_for_input"
        elif hook_event == "SessionStart":
            status = "waiting_for_input"
        elif hook_event == "SessionEnd":
            status = "ended"
        elif hook_event == "PreCompact":
            status = "compacting"
        elif hook_event == "Notification":
            notification_type = input_data.get("notification_type")
            # The plugin has no PermissionRequest hook (STA-3151): Claude Code ignores
            # CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS while one exists. This
            # notification comes some 6 s after a dialog opens, and the UI tells a
            # question from a permission by the tool.
            if notification_type == "permission_prompt":
                status = "waiting_for_approval"
                tool_name = prompting_tool(input_data, workspace)
            elif notification_type == "idle_prompt":
                status = "waiting_for_input"
            else:
                sys.exit(0)
        else:
            # Unknown event, don't update status
            sys.exit(0)

    session_id = input_data.get("session_id", os.environ.get("CLAUDE_SESSION_ID"))
    event_name = input_data.get("hook_event_name")
    at_ms = event_time_ms()
    if workspace is not None:
        try:
            track_pending_call(input_data, workspace, at_ms)
        except OSError as e:
            log_debug(f"Tracking pending calls failed: {e}")
    log_debug(f"Setting status to: {status} (tool={tool_name})")
    if workspace is not None:
        update_status(status, tool_name, session_id, event_name, cwd, workspace, at_ms)

    # Exit successfully
    sys.exit(0)


if __name__ == "__main__":
    try:
        main()
    except Exception:
        # Never let hook failures propagate to Claude Code
        sys.exit(0)
