# A stand-in agent for live passes: prints the argv it was started with and a
# prompt, echoes each line typed into it, and reports itself over OSC 7501:
# `working` while it answers a line, `idle` after, and `blocked` (permission)
# on a line that reads `block`. A line starting with `!` runs through `sh -c`
# in its own terminal, so `HC_TERMINAL_ID` there is the agent's.
import os
import subprocess
import sys
import time


def report(state):
    sys.stdout.write(f"\x1b]7501;state={state}:app=fakeagent\x07")
    sys.stdout.flush()


print("argv:", " ".join(sys.argv), flush=True)
report("idle")
while True:
    sys.stdout.write("> ")
    sys.stdout.flush()
    line = sys.stdin.readline()
    if not line:
        break
    line = line.rstrip("\n")
    if line == "block":
        report("blocked:kind=permission")
        print("Allow? (y/n)", flush=True)
        continue
    report("working")
    if line.startswith("!"):
        subprocess.run(["sh", "-c", line[1:]], env=os.environ)
    else:
        print("echo:", line, flush=True)
    time.sleep(0.2)
    report("idle")
