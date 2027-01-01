"""The tool calls an agent has started and not finished, one file per call.

A permission prompt's own event doesn't say which call it is for, so the
supervisor that answers it reads these and matches them against the screen.
Both Claude's hook and agy's keep them here, under the space's status key.

Claude's hooks run async (STA-3635), so a call's start can be recorded after
its finish, and a new turn's clearing after the turn's first call. A finish
that finds no start leaves a mark for the start to find, and a clearing keeps
what started after it.
"""

from __future__ import annotations

import json
import os
import re
from pathlib import Path

TYPE_CHECKING = False
if TYPE_CHECKING:
    from typing import Any, Optional

# Ids name the call's file, so nothing that could leave the directory.
CALL_ID = re.compile(r"^[A-Za-z0-9_-]+$")

TOOL_IN_MESSAGE = re.compile(r"permission to use (\S+)")

# Claude's calls that stay unfinished while the calls inside them open the
# dialogs: a script and the wait for it.
WRAPPERS = {"REPL", "Poll"}


def pending_calls_dir(scratch: Path, workspace: str) -> Path:
    return scratch / "pending-calls" / workspace


def _finished_mark(directory: Path, call: str) -> Path:
    """What a finish leaves when the call's start is not recorded yet. The dot
    keeps it out of every reader's list of calls."""
    return directory / f".{call}.finished"


def record_call(directory: Path, call: str, tool: str, tool_input: Any, cwd: Optional[str], at_ms: int) -> None:
    """Keep a started call. Written whole, so a reader never sees half of one."""
    if not CALL_ID.match(call):
        return
    directory.mkdir(parents=True, exist_ok=True)
    record = directory / f"{call}.json"
    temp = directory / f".{call}.{os.getpid()}.tmp"
    try:
        with open(temp, "w") as f:
            json.dump({"tool": tool, "input": tool_input, "cwd": cwd, "at": at_ms}, f)
        os.replace(temp, record)
    except BaseException:
        temp.unlink(missing_ok=True)
        raise
    # After the write: a finish that runs at the same time either sees the
    # record, or has left its mark by now.
    mark = _finished_mark(directory, call)
    if mark.exists():
        record.unlink(missing_ok=True)
        mark.unlink(missing_ok=True)


def finish_call(directory: Path, call: str) -> None:
    if not CALL_ID.match(call):
        return
    record = directory / f"{call}.json"
    try:
        record.unlink()
        return
    except FileNotFoundError:
        pass
    # The start is still to come, or was never kept.
    mark = _finished_mark(directory, call)
    try:
        directory.mkdir(parents=True, exist_ok=True)
        mark.touch()
    except OSError:
        return
    if record.exists():
        record.unlink(missing_ok=True)
        mark.unlink(missing_ok=True)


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
    if transcript and len(set(pending.values())) > 1:
        # A declined call fires no event, but its result is in the transcript.
        results = transcript.read_text(errors="replace")
        pending = {call: tool for call, tool in pending.items() if f'"tool_use_id":"{call}"' not in results}
    tools = set(pending.values()) - WRAPPERS
    return tools.pop() if len(tools) == 1 else None


def _from_before(entry: Path, before_ms: int) -> bool:
    """Whether a call's record, or a finish's mark, is no later than a time.
    A model's answer is between a turn's beginning and its first call, so one
    at the very time is an earlier turn's."""
    try:
        if entry.name.startswith("."):
            return entry.stat().st_mtime * 1000 <= before_ms
        return json.loads(entry.read_text())["at"] <= before_ms
    except FileNotFoundError:
        return False
    except (OSError, ValueError, KeyError, TypeError):
        # Nothing reads a record like this as a call.
        return True


def clear_calls(directory: Path, before_ms: Optional[int] = None) -> None:
    """Drop every call: a declined one never finishes, so it goes with the
    next turn. With `before_ms`, the time the turn began, a call that started
    since then is the new turn's own and stays."""
    if not directory.exists():
        return
    for entry in directory.iterdir():
        if before_ms is None or _from_before(entry, before_ms):
            entry.unlink(missing_ok=True)
