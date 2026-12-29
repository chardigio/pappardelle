"""event_time.py: the time of a hook's event is the start of its process."""

import importlib.util
import os
import subprocess
import sys
import time
from pathlib import Path

_spec = importlib.util.spec_from_file_location("event_time", Path(__file__).parent / "event_time.py")
assert _spec is not None and _spec.loader is not None
event_time = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(event_time)

# The process sleeps 1.5 s before it asks, and a loaded machine starts one late.
LATE_MS = 1100
# Never early by more than a clock tick: the TUI takes a report from before
# the agent's launch as an earlier agent's (claudeHookStarted in source/agent-start.ts).
EARLY_MS = 50


def _start_of_new_process() -> int:
    code = (
        "import importlib.util, sys, time\n"
        "spec = importlib.util.spec_from_file_location('event_time', sys.argv[1])\n"
        "module = importlib.util.module_from_spec(spec)\n"
        "spec.loader.exec_module(module)\n"
        "time.sleep(1.5)\n"
        "print(module.process_start_ms())\n"
    )
    script = str(Path(__file__).parent / "event_time.py")
    return int(subprocess.run([sys.executable, "-c", code, script], capture_output=True, text=True, check=True).stdout)


def test_the_start_of_a_process_is_when_it_was_started_not_when_it_asks():
    before = int(time.time() * 1000)

    start = _start_of_new_process()

    assert before - EARLY_MS <= start <= before + LATE_MS


def test_processes_started_in_order_have_start_times_in_order():
    first = _start_of_new_process()
    second = _start_of_new_process()

    assert first < second


def test_the_start_of_a_process_that_does_not_exist_is_unknown():
    child = subprocess.Popen([sys.executable, "-c", "pass"])
    child.wait()

    assert event_time.process_start_ms(child.pid) is None


def test_the_event_time_is_the_start_of_the_hook_s_own_process():
    assert event_time.event_time_ms() == event_time.process_start_ms(os.getpid())


def test_the_event_time_is_now_when_the_start_is_unknown(monkeypatch):
    monkeypatch.setattr(event_time, "process_start_ms", lambda pid=None: None)
    before = int(time.time() * 1000)

    assert before <= event_time.event_time_ms() <= int(time.time() * 1000)
