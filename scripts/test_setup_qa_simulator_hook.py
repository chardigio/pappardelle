"""Tests for the --pre-boot-hook option of setup-qa-simulator.sh (STA-3105).

The hook exists so a repo can change a QA clone between `simctl clone` and its
first boot (for example, to slim it) without this script knowing about that
repo's paths. The order matters: an override written before the first
boot costs nothing, and one written after it needs a second boot.

xcrun, xcodebuild and open are fakes on PATH that log their argv, so this runs
on the Linux CI runner and never touches a real simulator.
"""

import json
import stat
import subprocess
from pathlib import Path

SCRIPT = Path(__file__).parent / "setup-qa-simulator.sh"
BASE = "AAAAAAAA-0000-0000-0000-000000000000"
CLONE = "BBBBBBBB-0000-0000-0000-000000000000"


def _exe(path: Path, body: str) -> None:
    path.write_text("#!/bin/bash\n" + body)
    path.chmod(path.stat().st_mode | stat.S_IEXEC)


def _setup(tmp_path: Path) -> tuple[Path, Path, Path]:
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    log = tmp_path / "calls.log"
    state = tmp_path / "cloned"
    # `simctl list devices` text output: the base always, the clone once it exists and is booted.
    _exe(
        bin_dir / "xcrun",
        f"""echo "xcrun $*" >> "{log}"
case "$2" in
  list)
    echo "    iPhone 17 Pro ({BASE}) (Shutdown)"
    if [[ -f "{state}" ]]; then echo "    QA-STA-1 ({CLONE}) (Booted)"; fi ;;
  clone) touch "{state}"; echo "{CLONE}" ;;
esac
""",
    )
    _exe(
        bin_dir / "xcodebuild",
        f'echo "xcodebuild $*" >> "{log}"\n'
        'while [[ $# -gt 0 ]]; do [[ "$1" == "-derivedDataPath" ]] && mkdir -p "$2/Build/Products/Debug-iphonesimulator/app.app"; shift; done\n',
    )
    _exe(bin_dir / "open", f'echo "open $*" >> "{log}"\n')
    _exe(bin_dir / "rsync", "true\n")
    worktree = tmp_path / "wt"
    (worktree / "_ios" / "app" / "app.xcodeproj").mkdir(parents=True)
    hook = tmp_path / "hook.sh"
    _exe(hook, f'echo "hook $*" >> "{log}"\n')
    return bin_dir, worktree, hook


def _run(tmp_path: Path, bin_dir: Path, worktree: Path, *extra: str) -> subprocess.CompletedProcess:
    args = [
        "--worktree",
        str(worktree),
        "--issue-key",
        "STA-1",
        "--ios-app-dir",
        "_ios/app",
        "--bundle-id",
        "com.example.app",
    ]
    return subprocess.run(
        ["bash", str(SCRIPT), *args, *extra],
        capture_output=True,
        text=True,
        env={"PATH": f"{bin_dir}:/usr/bin:/bin", "HOME": str(tmp_path)},
    )


def _calls(tmp_path: Path) -> list[str]:
    return (tmp_path / "calls.log").read_text().splitlines()


def test_hook_runs_after_clone_and_before_boot(tmp_path: Path) -> None:
    bin_dir, worktree, hook = _setup(tmp_path)
    res = _run(tmp_path, bin_dir, worktree, "--pre-boot-hook", str(hook))
    assert res.returncode == 0, res.stderr
    calls = _calls(tmp_path)
    clone = next(i for i, c in enumerate(calls) if c.startswith("xcrun simctl clone"))
    hook_i = next(i for i, c in enumerate(calls) if c.startswith("hook "))
    boot = next(i for i, c in enumerate(calls) if c.startswith("xcrun simctl boot"))
    assert clone < hook_i < boot
    assert calls[hook_i] == f"hook --udid {CLONE} --bundle-id com.example.app"
    assert json.loads(res.stdout.strip().splitlines()[-1])["simulator_udid"] == CLONE


def test_failing_hook_does_not_block_qa(tmp_path: Path) -> None:
    bin_dir, worktree, _ = _setup(tmp_path)
    bad = tmp_path / "bad.sh"
    _exe(bad, "exit 7\n")
    res = _run(tmp_path, bin_dir, worktree, "--pre-boot-hook", str(bad))
    assert res.returncode == 0, res.stderr
    assert any(c.startswith("xcrun simctl boot") for c in _calls(tmp_path))


def test_no_hook_is_unchanged_behaviour(tmp_path: Path) -> None:
    bin_dir, worktree, _ = _setup(tmp_path)
    res = _run(tmp_path, bin_dir, worktree)
    assert res.returncode == 0, res.stderr
    assert not [c for c in _calls(tmp_path) if c.startswith("hook")]
