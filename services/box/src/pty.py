#!/usr/bin/env python3
"""pty: run a command in a pseudo-terminal for the box's terminal view, with only the standard library.

usage: python3 -I pty.py COLS ROWS -- COMMAND [ARG...]

stdin goes to the terminal as typed, and what the terminal shows comes out on stdout, byte for byte. Each line
"COLS ROWS" on fd 3 resizes it. When stdin closes the command is hung up; when the command ends this exits with its
status.
"""
import errno
import fcntl
import os
import pty
import select
import signal
import struct
import sys
import termios

CONTROL = 3


def resize(fd, cols, rows):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))


def main(argv):
    if len(argv) < 4 or argv[2] != "--":
        sys.stderr.write(__doc__)
        return 2
    cols, rows, command = int(argv[0]), int(argv[1]), argv[3:]
    pid, fd = pty.fork()
    if pid == 0:
        try:
            os.execvp(command[0], command)
        except OSError as error:
            os.write(2, f"pty: {command[0]}: {error.strerror}\r\n".encode())
            os._exit(127)
    resize(fd, cols, rows)
    inputs = [0, fd]
    try:
        os.fstat(CONTROL)
        inputs.append(CONTROL)
    except OSError:
        pass
    pending = b""
    while True:
        try:
            ready, _, _ = select.select(inputs, [], [])
        except InterruptedError:
            continue
        if fd in ready:
            try:
                data = os.read(fd, 65536)
            except OSError as error:
                if error.errno != errno.EIO:
                    raise
                data = b""
            if not data:
                break
            os.write(1, data)
        if 0 in ready:
            data = os.read(0, 65536)
            if not data:
                inputs.remove(0)
                os.kill(pid, signal.SIGHUP)
            else:
                os.write(fd, data)
        if CONTROL in ready:
            data = os.read(CONTROL, 4096)
            if not data:
                inputs.remove(CONTROL)
                continue
            pending += data
            while b"\n" in pending:
                line, pending = pending.split(b"\n", 1)
                parts = line.split()
                if len(parts) == 2 and parts[0].isdigit() and parts[1].isdigit():
                    resize(fd, int(parts[0]), int(parts[1]))
                    os.kill(pid, signal.SIGWINCH)
    _, status = os.waitpid(pid, 0)
    return os.waitstatus_to_exitcode(status) if hasattr(os, "waitstatus_to_exitcode") else status >> 8


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
