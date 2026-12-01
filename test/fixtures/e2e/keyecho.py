# Prints each read from the terminal in hex, one per line,
# so a test can check the bytes a key press arrived as.
import os
import sys
import tty

tty.setraw(0)
sys.stdout.write("READY\r\n")
sys.stdout.flush()
while True:
    data = os.read(0, 64)
    sys.stdout.write(data.hex() + "\r\n")
    sys.stdout.flush()
