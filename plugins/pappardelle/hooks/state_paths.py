"""Where Pappardelle keeps its state.

Apart from state_db.py because a status report needs only these, and it runs
on almost every event of every agent: what state_db.py loads besides is a
start-up cost each time (STA-3635).
"""

from __future__ import annotations

import os
from pathlib import Path

TYPE_CHECKING = False
if TYPE_CHECKING:
    from typing import Mapping


def state_dir() -> Path:
    return Path.home() / ".pappardelle"


def state_db_path(environ: Mapping[str, str] = os.environ) -> str:
    """The database, where readStateSettings (source/state-env.ts) puts it."""
    return environ.get("PAPPARDELLE_STATE_DB") or str(state_dir() / "state.db")


# The number is the protocol's (STATUS_SOCKET_NAME in source/state-db.ts).
STATUS_SOCKET_NAME = "status-1.sock"


def status_socket_path(environ: Mapping[str, str] = os.environ) -> str:
    """The status daemon's socket.

    It is beside the database unless PAPPARDELLE_STATUS_SOCKET names another
    place, so whatever moves the database moves the daemon with it, as in
    readStateSettings (source/state-env.ts).
    """
    return environ.get("PAPPARDELLE_STATUS_SOCKET") or os.path.join(
        os.path.dirname(state_db_path(environ)), STATUS_SOCKET_NAME
    )
