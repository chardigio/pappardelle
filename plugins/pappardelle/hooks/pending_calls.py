"""The tool calls an agent has started and not finished, one file per call.

A permission prompt's own event doesn't say which call it is for, so the
supervisor that answers it reads these and matches them against the screen.
Both Claude's hook and agy's keep them here, under the space's status key.
"""

import json
import os
import re
import tempfile
from pathlib import Path
from typing import Any, Optional

# Ids name the call's file, so nothing that could leave the directory.
CALL_ID = re.compile(r"^[A-Za-z0-9_-]+$")

TOOL_IN_MESSAGE = re.compile(r"permission to use (\S+)")

# Claude's calls that stay unfinished while the calls inside them open the
# dialogs: a script, the wait for it, and a foreground subagent.
WRAPPERS = {"REPL", "Poll", "Agent"}


def pending_calls_dir(scratch: Path, workspace: str) -> Path:
    return scratch / "pending-calls" / workspace


def record_call(directory: Path, call: str, tool: str, tool_input: Any, cwd: Optional[str], at_ms: int) -> None:
    """Keep a started call. Written whole, so a reader never sees half of one."""
    if not CALL_ID.match(call):
        return
    directory.mkdir(parents=True, exist_ok=True)
    fd, temp = tempfile.mkstemp(dir=directory, prefix=".", suffix=".tmp")
    try:
        with os.fdopen(fd, "w") as f:
            json.dump({"tool": tool, "input": tool_input, "cwd": cwd, "at": at_ms}, f)
        os.replace(temp, directory / f"{call}.json")
    except BaseException:
        Path(temp).unlink(missing_ok=True)
        raise


def finish_call(directory: Path, call: str) -> None:
    if CALL_ID.match(call):
        (directory / f"{call}.json").unlink(missing_ok=True)


def pending_tools(directory: Path) -> dict[str, str]:
    """The tool of each call that hasn't finished, by the call's id."""
    tools = {}
    for entry in directory.glob("[!.]*.json"):
        try:
            tools[entry.stem] = json.loads(entry.read_text())["tool"]
        except FileNotFoundError:
            # Finished since the listing.
            continue
    return tools


def prompting_tool(
    message: Optional[str], directory: Optional[Path], transcript: Optional[Path] = None
) -> Optional[str]:
    """The tool a Claude permission_prompt notification is for, or None when
    that can't be told.

    Claude sends one for every dialog, AskUserQuestion's too, and since 2.1.331
    its message names no tool. The dialog's call is among the unfinished ones,
    so the tool is known when they are all calls to the same one.
    """
    named = TOOL_IN_MESSAGE.search(message or "")
    if named:
        return named.group(1).rstrip(".")
    pending = pending_tools(directory) if directory else {}
    calls = {call: tool for call, tool in pending.items() if tool not in WRAPPERS}
    if transcript and len(set(calls.values())) > 1:
        # A declined call fires no event, but its result is in the transcript.
        results = transcript.read_text(errors="replace")
        calls = {call: tool for call, tool in calls.items() if f'"tool_use_id":"{call}"' not in results}
    tools = set(calls.values())
    return tools.pop() if len(tools) == 1 else None


def clear_calls(directory: Path) -> None:
    """Drop every call: a declined one never finishes, so it goes with the next turn."""
    if not directory.exists():
        return
    for entry in directory.iterdir():
        entry.unlink(missing_ok=True)
