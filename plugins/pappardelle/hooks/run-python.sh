#!/bin/sh
# Runs a hook as `python3 "$@"` would, on the interpreter that
# `pappardelle plugin install` recorded. The python3 on PATH can be a version
# manager's shim, which can take over 100 ms to start and runs on every tool
# call. It is used when nothing is recorded, or the recorded one is gone.
python=
{ read -r python < "$HOME/.pappardelle/hook-python"; } 2> /dev/null
[ -x "$python" ] || python=python3
exec "$python" "$@"
