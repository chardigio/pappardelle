"""hooks.json: what Claude Code runs must not hold up the agent (STA-3635).

A status hook runs on almost every event of every agent. Claude Code waits for
a hook that is not async, for 600 s by default and 30 s on UserPromptSubmit.
"""

import json
import os
import subprocess
import sys
from pathlib import Path
from typing import Any, Iterator

import pytest

HOOKS_DIR = Path(__file__).parent
HOOKS = json.loads((HOOKS_DIR / "hooks.json").read_text())["hooks"]

# Claude Code can stop an async hook that still runs when the session ends, and
# both of these happen once a session.
WAITED_FOR = {"SessionStart", "SessionEnd"}
MAX_TIMEOUT_SECONDS = 5


def _commands() -> Iterator[tuple[str, dict[str, Any], dict[str, Any]]]:
    for event, entries in HOOKS.items():
        for entry in entries:
            for hook in entry["hooks"]:
                yield event, entry, hook


def _named(script: str) -> list[tuple[str, dict[str, Any], dict[str, Any]]]:
    return [found for found in _commands() if script in found[2]["command"]]


def test_the_status_hook_does_not_hold_up_the_agent():
    waited = {event for event, _entry, hook in _named("update-status.py") if not hook.get("async")}

    assert waited == WAITED_FOR


def test_every_event_that_changes_the_status_still_reports_it():
    assert {event for event, _entry, _hook in _named("update-status.py")} == {
        "UserPromptSubmit",
        "PreToolUse",
        "PostToolUse",
        "PostToolUseFailure",
        "Stop",
        "SessionStart",
        "SessionEnd",
        "Notification",
        "SubagentStop",
        "PreCompact",
    }


def test_a_hook_the_agent_waits_for_gives_up_soon():
    slow = [
        (event, hook["command"])
        for event, _entry, hook in _commands()
        if not hook.get("async") and not 0 < hook.get("timeout", 600) <= MAX_TIMEOUT_SECONDS
    ]

    assert slow == []


def test_a_hook_that_answers_for_the_agent_is_waited_for():
    """An async hook's decision has no effect."""
    assert [hook.get("async", False) for _event, _entry, hook in _named("approve-pappardelle-tool.sh")] == [False]


@pytest.mark.parametrize("script", ["zap-notification.py", "comment-question-answered.py"])
def test_a_hook_that_calls_the_network_does_not_hold_up_the_agent(script: str):
    assert [hook.get("async") for _event, _entry, hook in _named(script)] != []
    assert all(hook.get("async") for _event, _entry, hook in _named(script))


def test_questions_and_permission_prompts_still_go_to_the_phone():
    assert sorted((event, entry.get("matcher")) for event, entry, _hook in _named("zap-notification.py")) == [
        ("Notification", "*"),
        ("PreToolUse", "AskUserQuestion"),
    ]


def test_python_starts_without_site_packages_or_the_user_s_python_environment():
    """Neither is used, and reading them is most of a bare start."""
    plain = [hook["command"] for _event, _entry, hook in _commands() if "python3" in hook["command"] and not hook["command"].startswith('python3 -S -E "')]

    assert plain == []


# json loads re and enum itself.
HEAVY = ["subprocess", "shutil", "tempfile", "sqlite3", "datetime", "typing"]


@pytest.mark.parametrize("event", ["PreToolUse", "PostToolUse", "Stop"])
def test_an_event_of_every_tool_call_loads_only_what_it_needs(event: str, tmp_path: Path):
    """What a status report of a pane's own agent never uses, and costs a start each."""
    payload = {"hook_event_name": event, "session_id": "s", "cwd": str(tmp_path), "tool_name": "Bash", "tool_use_id": "toolu_1"}

    result = subprocess.run(
        [sys.executable, "-S", "-E", "-X", "importtime", str(HOOKS_DIR / "update-status.py")],
        input=json.dumps(payload),
        capture_output=True,
        text=True,
        check=True,
        env={**os.environ, "PAPPARDELLE_REPO": "repo", "PAPPARDELLE_SPACE": "STA-1"},
    )

    # "import time: <self> | <cumulative> | <indent><module>" for each module loaded.
    loaded = {line.rpartition("|")[2].strip() for line in result.stderr.splitlines()}
    assert "json" in loaded
    assert [name for name in HEAVY if name in loaded] == []
