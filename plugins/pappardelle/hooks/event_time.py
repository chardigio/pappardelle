"""When a hook's event happened.

Claude Code runs the status hook async, so that no event waits for it
(STA-3635). Two hooks then finish in any order, and the payload carries no
time and no sequence number. What is in order is when Claude Code started
each hook's process, which the kernel keeps: the hook reports that as the time
of its event, and the daemon drops a report older than the one it holds
(StatusHub.receive in source/status-hub.ts). Without it a PreToolUse that
finishes after the turn's Stop leaves the rail on "running" for an idle agent.

The shell Claude Code runs the command through replaces itself with python
(sh, bash and zsh all do for a single command), so the process is the one
Claude Code started.
"""

from __future__ import annotations

import os
import sys
import time

TYPE_CHECKING = False
if TYPE_CHECKING:
    from typing import Optional

# proc_pidinfo's PROC_PIDTBSDINFO and its struct proc_bsdinfo (<sys/proc_info.h>),
# which ends with pbi_start_tvsec and pbi_start_tvusec, 8 bytes each.
_PROC_PIDTBSDINFO = 3
_BSDINFO_SIZE = 136
_START_SECONDS = slice(120, 128)
_START_MICROSECONDS = slice(128, 136)

# starttime is field 22 of /proc/<pid>/stat (proc(5)), and the fields after
# the command, which may hold spaces, begin at field 3.
_STARTTIME_AFTER_COMMAND = 22 - 3


def _darwin_start_ms(pid: int) -> Optional[int]:
    # Imported here so only macOS pays for it.
    import ctypes

    info = ctypes.create_string_buffer(_BSDINFO_SIZE)
    libproc = ctypes.CDLL("/usr/lib/libproc.dylib")
    if libproc.proc_pidinfo(pid, _PROC_PIDTBSDINFO, ctypes.c_uint64(0), info, _BSDINFO_SIZE) != _BSDINFO_SIZE:
        return None
    seconds = int.from_bytes(info.raw[_START_SECONDS], sys.byteorder)
    microseconds = int.from_bytes(info.raw[_START_MICROSECONDS], sys.byteorder)
    return seconds * 1000 + microseconds // 1000


def _linux_start_ms(pid: int) -> Optional[int]:
    with open(f"/proc/{pid}/stat") as stat:
        ticks = int(stat.read().rpartition(")")[2].split()[_STARTTIME_AFTER_COMMAND])
    # starttime counts from boot. /proc/stat has the boot time only to the
    # second, which would put the start up to a second early, before the
    # launch of the agent that the TUI compares it with (claudeHookStarted in
    # source/agent-start.ts). The two clocks give it to the tick.
    since_start = time.clock_gettime(time.CLOCK_BOOTTIME) - ticks / os.sysconf("SC_CLK_TCK")
    return int((time.time() - since_start) * 1000)


def process_start_ms(pid: Optional[int] = None) -> Optional[int]:
    """When a process started, in epoch ms, or None when that can't be read."""
    pid = os.getpid() if pid is None else pid
    try:
        if sys.platform == "darwin":
            return _darwin_start_ms(pid)
        if sys.platform == "linux":
            return _linux_start_ms(pid)
    except (OSError, ValueError, IndexError, AttributeError):
        pass
    return None


def event_time_ms() -> int:
    """The time of the event this hook runs for: the start of its process, or
    now when the system doesn't say."""
    started = process_start_ms()
    return int(time.time() * 1000) if started is None else started
