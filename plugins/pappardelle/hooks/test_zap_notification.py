#!/usr/bin/env python3
"""
Tests for zap-notification.py hook script.

Run with: uv run pytest plugins/pappardelle/hooks/test_zap_notification.py -v
"""

import importlib.util
import json
import os
import subprocess
import sys
from pathlib import Path
from typing import Optional
from unittest.mock import MagicMock, patch

import pytest

_module_path = Path(__file__).parent / "zap-notification.py"
_spec = importlib.util.spec_from_file_location("zap_notification", _module_path)
assert _spec is not None
assert _spec.loader is not None
zap_mod = importlib.util.module_from_spec(_spec)
sys.modules["zap_notification"] = zap_mod
_spec.loader.exec_module(zap_mod)

send_zap = zap_mod.send_zap

FIXTURES = Path(__file__).resolve().parents[3] / "test" / "fixtures" / "agent-prompts"
NAMELESS_PROMPT = json.loads((FIXTURES / "claude-notification-permission.json").read_text())


W_OUTPUT_WITHOUT_REMOTE_LOGIN = """\
 4:24  up 16 days, 16:05, 2 users, load averages: 12.55 13.88 10.70
USER       TTY      FROM            LOGIN@  IDLE WHAT
charlie    console  -              14Feb26 17days -
charlie    s130     -              Thu12       - -zsh
"""


class TestSendZap:
    def test_calls_curl_with_correct_args(self):
        with patch.object(zap_mod, "PAPPARDELLE_NTFY_TOPIC", "test-topic"), patch("subprocess.run") as mock_run:
            send_zap("test message")
            mock_run.assert_called_once()
            args = mock_run.call_args[0][0]
            assert "curl" in args
            assert "test message" in args
            assert "ntfy.sh/test-topic" in args
            assert "Click: termius://terminal" in args

    def test_swallows_exceptions(self):
        with patch("subprocess.run", side_effect=OSError("fail")):
            # Should not raise
            send_zap("test")


class TestMainLogic:
    """Test the main() dispatch logic by simulating stdin and env."""

    def _run_main(self, input_data: dict, ntfy_topic: Optional[str] = "test-topic") -> MagicMock:
        """Helper to run main() with mocked stdin and env."""
        import io

        stdin_mock = io.StringIO(json.dumps(input_data))
        with (
            patch.object(zap_mod, "PAPPARDELLE_NTFY_TOPIC", ntfy_topic),
            patch.object(zap_mod, "send_zap") as mock_zap,
            patch("sys.stdin", stdin_mock),
        ):
            try:
                zap_mod.main()
            except SystemExit:
                pass
            return mock_zap

    @staticmethod
    def _permission_prompt(message: str = "Claude needs your permission to use Bash") -> dict:
        return {"hook_event_name": "Notification", "notification_type": "permission_prompt", "message": message}

    def test_permission_prompt_sends_zap(self):
        """STA-3151: the zap comes from the Notification hook, not from a PermissionRequest hook."""
        mock_zap = self._run_main(self._permission_prompt())
        mock_zap.assert_called_once_with("Claude needs permission for Bash")

    def _start_call(self, monkeypatch: pytest.MonkeyPatch, fixture: str) -> None:
        """Run update-status.py on a call Claude started, as its PreToolUse hook does."""
        monkeypatch.setenv("PAPPARDELLE_REPO", "repo")
        monkeypatch.setenv("PAPPARDELLE_SPACE", "STA-1")
        subprocess.run(
            [sys.executable, str(_module_path.parent / "update-status.py")],
            input=(FIXTURES / fixture).read_text(),
            text=True,
            check=True,
            env=os.environ,
        )

    def test_the_tool_comes_from_the_pending_call_when_the_message_names_none(self, monkeypatch):
        self._start_call(monkeypatch, "claude-pre-bash.json")
        mock_zap = self._run_main(NAMELESS_PROMPT)
        mock_zap.assert_called_once_with("Claude needs permission for Bash")

    def test_a_pending_question_is_not_sent_again_as_a_permission(self, monkeypatch):
        self._start_call(monkeypatch, "claude-pre-ask-user-question.json")
        mock_zap = self._run_main(NAMELESS_PROMPT)
        mock_zap.assert_not_called()

    def test_a_permission_beside_a_pending_question_is_sent_without_a_tool(self, monkeypatch):
        """A background subagent's prompt can come up while the main agent asks."""
        self._start_call(monkeypatch, "claude-pre-ask-user-question.json")
        self._start_call(monkeypatch, "claude-pre-bash.json")
        mock_zap = self._run_main(NAMELESS_PROMPT)
        mock_zap.assert_called_once_with("Claude needs permission")

    def test_permission_prompt_with_no_pending_call(self):
        mock_zap = self._run_main(NAMELESS_PROMPT)
        mock_zap.assert_called_once_with("Claude needs permission")

    def test_permission_prompt_skips_ask_user_question(self):
        """PreToolUse:AskUserQuestion already sends the zap for a question."""
        mock_zap = self._run_main(self._permission_prompt("Claude needs your permission to use AskUserQuestion"))
        mock_zap.assert_not_called()

    def test_idle_prompt_notification_no_zap(self):
        mock_zap = self._run_main({"hook_event_name": "Notification", "notification_type": "idle_prompt"})
        mock_zap.assert_not_called()

    def test_permission_request_event_no_zap(self):
        """The plugin registers no PermissionRequest hook, so the script ignores that event."""
        mock_zap = self._run_main({"hook_event_name": "PermissionRequest", "tool_name": "Bash"})
        mock_zap.assert_not_called()

    def test_pre_tool_use_ask_user_question_sends_zap(self):
        mock_zap = self._run_main({"hook_event_name": "PreToolUse", "tool_name": "AskUserQuestion"})
        mock_zap.assert_called_once_with("Claude is asking a question")

    def test_pre_tool_use_other_tool_no_zap(self):
        mock_zap = self._run_main({"hook_event_name": "PreToolUse", "tool_name": "Bash"})
        mock_zap.assert_not_called()

    def test_no_zap_when_no_ntfy_topic(self):
        mock_zap = self._run_main(
            self._permission_prompt(),
            ntfy_topic=None,
        )
        mock_zap.assert_not_called()

    def test_zaps_without_any_ssh_session(self):
        """Regression for STA-2041: the zap no longer needs a Tailscale SSH session.

        `w` reports no remote login here. The hook must still send the push, because
        PAPPARDELLE_NTFY_TOPIC is now the only switch that gates it.
        """
        no_remote_login = MagicMock(returncode=0, stdout=W_OUTPUT_WITHOUT_REMOTE_LOGIN)
        with patch("subprocess.run", return_value=no_remote_login):
            mock_zap = self._run_main(self._permission_prompt())
        mock_zap.assert_called_once_with("Claude needs permission for Bash")

    def test_ssh_probe_is_gone(self):
        """The SSH probe is deleted, so nothing can gate the zap again by accident."""
        assert not hasattr(zap_mod, "is_tailscale_ssh_active")

    def test_unknown_event_no_zap(self):
        mock_zap = self._run_main({"hook_event_name": "SessionStart"})
        mock_zap.assert_not_called()
