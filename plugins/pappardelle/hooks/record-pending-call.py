#!/usr/bin/env python3
"""
agy hook that keeps the tool calls agy started and hasn't finished, as Claude's
update-status.py does (pending_calls.py), for the supervisor to read which call
a permission prompt is for. agy names its calls in `toolCall`.

agy reads a PreToolUse hook's stdout as its decision, and an empty object as a
denial, so that event prints nothing. Every other event prints `{}`.
"""

import importlib.util
import json
import sys
from datetime import datetime
from pathlib import Path
from typing import Any


def _load(name: str, file: str) -> Any:
    spec = importlib.util.spec_from_file_location(name, Path(__file__).parent / file)
    if not (spec and spec.loader):
        raise ImportError(f"Could not load {file}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def track(payload: dict[str, Any], status: Any, pending_calls: Any) -> None:
    workspace = status.get_workspace_name(payload.get("cwd"))
    if workspace is None:
        return
    directory = pending_calls.pending_calls_dir(status.hook_scratch_dir(), workspace)
    event = payload.get("hookEventName")
    call = payload.get("toolCall") or {}
    call_id = str(call.get("id") or "")
    if event == "PreToolUse" and call_id:
        pending_calls.record_call(
            directory,
            call_id,
            str(call.get("name") or ""),
            call.get("args"),
            payload.get("cwd"),
            int(datetime.now().timestamp() * 1000),
        )
    elif event == "PostToolUse" and call_id:
        pending_calls.finish_call(directory, call_id)
    # A turn's first invocation of the top conversation: the calls a denial
    # left behind go with the turn. A subagent's invocations are its own.
    elif event == "SessionStart" or (
        event == "PreInvocation"
        and payload.get("invocationNum") == 0
        and payload.get("conversationId") == payload.get("rootConversationId")
    ):
        pending_calls.clear_calls(directory)


if __name__ == "__main__":
    event = None
    try:
        payload = json.load(sys.stdin)
        event = payload.get("hookEventName")
        track(payload, _load("update_status", "update-status.py"), _load("pending_calls", "pending_calls.py"))
    except Exception:
        # Never let hook failures reach the agent.
        pass
    if event != "PreToolUse":
        print("{}")
    sys.exit(0)
