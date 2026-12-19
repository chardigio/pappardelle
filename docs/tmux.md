# tmux Setup

## tmux version

Pappardelle requires tmux 3.4 or newer; the TUI exits at startup with an error on anything older. Beyond that floor, use a tmux build containing the [synchronized-output fix](https://github.com/tmux/tmux/commit/b2de803871e579565a6f79296f386115142593ed). Stable 3.7c and earlier can expose screen clears before an application finishes a synchronized frame, causing Codex and other TUIs to flash ([tmux/tmux#4983](https://github.com/tmux/tmux/issues/4983)). Pappardelle's incremental renderer reduces redraws, but the tmux fix is also needed to prevent these partial frames.

The fix is currently available in the official [tmux preview builds](https://github.com/tmux/tmux-builds/releases/tag/preview). We verified `20260924-a4a2501b`, which reports `tmux next-3.9`. Preview downloads track upstream development; `next-3.9` alone does not identify the commit. These are prerelease builds until a stable release includes the fix.

To install a preview, select your platform below and run these commands with the [GitHub CLI](https://cli.github.com/) installed. This replaces `~/.local/bin/tmux`; it leaves running servers and their sessions alive.

| Platform            | `TMUX_PLATFORM` |
| ------------------- | --------------- |
| macOS Apple Silicon | `macos-arm64`   |
| macOS Intel         | `macos-x86_64`  |
| Linux ARM64         | `linux-arm64`   |
| Linux x86-64        | `linux-x86_64`  |

```bash
TMUX_PLATFORM=macos-arm64
TMUX_DOWNLOAD_DIR="$(mktemp -d)"
gh release download preview --repo tmux/tmux-builds \
  --pattern "tmux-*-${TMUX_PLATFORM}.tar.gz" --dir "$TMUX_DOWNLOAD_DIR"
tar -xzf "$TMUX_DOWNLOAD_DIR"/tmux-*.tar.gz -C "$TMUX_DOWNLOAD_DIR"
mkdir -p "$HOME/.local/bin"
install -m 755 "$TMUX_DOWNLOAD_DIR/tmux" "$HOME/.local/bin/tmux"
```

Ensure `~/.local/bin` precedes other tmux installations in your `PATH`, or register the downloaded binary with your version manager. Open a fresh shell and check `command -v tmux` and `tmux -V` before restarting.

Existing servers keep using the old binary. When ready to end all running workspace processes, run this from a terminal outside tmux, then launch `pappardelle` again:

```bash
tmux -L pappardelle_inner kill-server
tmux kill-server
```

A "no server running" message is harmless. Closing the Pappardelle window or every space leaves the inner server running, so it keeps the old tmux binary and your old `~/.tmux.conf` until you run these commands or `pappardelle restart --hard`. After relaunching, check the running servers with `tmux display-message -p '#{version}'` and `tmux -L pappardelle_inner display-message -p '#{version}'`.

## Recommended tmux config

Pappardelle works with any tmux configuration, but [`examples/tmux.conf`](../examples/tmux.conf) adds mouse support, Ctrl+Shift+arrow pane navigation, a clean status bar, and tmux's extended keys. Without extended keys, Shift+Enter (newline in Claude Code) arrives in panes as a plain Enter.

If you don't have a `~/.tmux.conf` yet:

```bash
curl -fsSL https://raw.githubusercontent.com/chardigio/pappardelle/main/examples/tmux.conf -o ~/.tmux.conf
```

tmux reads `~/.tmux.conf` at server start only, and Pappardelle runs two servers (the TUI server and `pappardelle_inner` for agent and companion sessions). After editing `~/.tmux.conf`, reload both:

```bash
tmux source-file ~/.tmux.conf
tmux -L pappardelle_inner source-file ~/.tmux.conf
```
