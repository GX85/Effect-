"""Runs a login shell on a real pseudo-terminal for the studio terminal.

stdin/stdout carry the terminal bytes; fd 3 carries resize requests as
"COLS ROWS\n" lines, applied with TIOCSWINSZ so nothing is echoed.
"""
import fcntl
import os
import pty
import select
import signal
import struct
import sys
import termios

pid, master = pty.fork()
if pid == 0:
    os.execvp("bash", ["bash", "-l"])

CTRL = 3
inputs = [0, master, CTRL]
buf = b""


def resize(cols, rows):
    fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
    os.kill(pid, signal.SIGWINCH)


resize(int(os.environ.get("COLUMNS", "120")), int(os.environ.get("LINES", "30")))

while True:
    try:
        ready, _, _ = select.select(inputs, [], [])
    except InterruptedError:
        continue
    if master in ready:
        try:
            data = os.read(master, 65536)
        except OSError:
            break
        if not data:
            break
        os.write(1, data)
    if 0 in ready:
        data = os.read(0, 65536)
        if not data:
            break
        os.write(master, data)
    if CTRL in ready:
        data = os.read(CTRL, 1024)
        if not data:
            inputs.remove(CTRL)
            continue
        buf += data
        while b"\n" in buf:
            line, buf = buf.split(b"\n", 1)
            try:
                cols, rows = (int(x) for x in line.split())
                if cols > 0 and rows > 0:
                    resize(cols, rows)
            except ValueError:
                pass

try:
    os.kill(pid, signal.SIGHUP)
except ProcessLookupError:
    pass
sys.exit(0)
