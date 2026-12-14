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


def clear_calls(directory: Path) -> None:
    """Drop every call: a declined one never finishes, so it goes with the next turn."""
    if not directory.exists():
        return
    for entry in directory.iterdir():
        entry.unlink(missing_ok=True)
