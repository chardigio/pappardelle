"""record-pending-call.py, run as agy runs it, on payloads agy sent."""

import json
import os
import subprocess
import sys
from pathlib import Path
from typing import Any

import pytest

HOOK = Path(__file__).parent / "record-pending-call.py"
FIXTURES = Path(__file__).resolve().parents[3] / "test" / "fixtures" / "agent-prompts"


@pytest.fixture(autouse=True)
def _in_space(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("PAPPARDELLE_REPO", "repo")
    monkeypatch.setenv("PAPPARDELLE_SPACE", "AGY-1")


def recorded(name: str, **fields: Any) -> dict[str, Any]:
    return {**json.loads((FIXTURES / name).read_text()), **fields}


def run(payload: dict[str, Any]) -> str:
    return subprocess.run(
        [sys.executable, str(HOOK)],
        input=json.dumps(payload),
        capture_output=True,
        text=True,
        check=True,
        env=os.environ,
    ).stdout


def pending() -> dict[str, Any]:
    directory = Path(os.environ["HOME"]) / ".pappardelle" / "hook-scratch" / "pending-calls" / "repo-AGY-1"
    if not directory.exists():
        return {}
    return {entry.stem: json.loads(entry.read_text()) for entry in directory.iterdir()}


def test_a_started_call_is_kept_under_its_id_and_agy_is_given_no_decision():
    assert run(recorded("agy-pre-run-command.json")) == ""

    calls = pending()
    assert list(calls) == ["call_16956518071768067579"]
    call = calls["call_16956518071768067579"]
    assert call["tool"] == "run_command"
    assert call["input"] == {"CommandLine": "touch o.txt", "WaitMsBeforeAsync": 5000, "toolSummary": "Touch o.txt"}
    assert call["cwd"] == "/Users/someone/project"
    assert isinstance(call["at"], int)


def test_a_finished_call_is_no_longer_pending():
    run(recorded("agy-pre-edit-file.json"))
    run(recorded("agy-pre-ask-question.json"))

    assert run(recorded("agy-post-edit-file.json")) == "{}\n"

    assert list(pending()) == ["call_16894293056479828485"]


@pytest.mark.parametrize("event", ["agy-session-start.json", "agy-pre-invocation.json"])
def test_a_denied_call_goes_with_the_next_turn(event: str):
    """A call denied at its prompt fires no PostToolUse."""
    run(recorded("agy-pre-run-command.json"))

    assert run(recorded(event)) == "{}\n"

    assert pending() == {}


def test_a_later_invocation_of_the_same_turn_keeps_the_calls():
    run(recorded("agy-pre-run-command.json"))

    run(recorded("agy-pre-invocation.json", invocationNum=1))

    assert list(pending()) == ["call_16956518071768067579"]


def test_a_subagent_s_turn_keeps_the_top_conversation_s_calls():
    run(recorded("agy-pre-run-command.json"))

    run(recorded("agy-pre-invocation.json", conversationId="0b6f9a4e-subagent"))

    assert list(pending()) == ["call_16956518071768067579"]


def test_outside_a_space_nothing_is_kept(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.delenv("PAPPARDELLE_SPACE")
    monkeypatch.delenv("PAPPARDELLE_REPO")

    assert run(recorded("agy-pre-run-command.json")) == ""

    assert not (Path(os.environ["HOME"]) / ".pappardelle" / "hook-scratch").exists()
