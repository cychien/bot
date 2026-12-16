#!/usr/bin/env python3
"""secretscan: whether a machine holds any of a set of secret values, found without bringing the values to it.

usage: secretscan.py needles NAME=file:PATH|NAME=env:VAR ... --out FILE
       secretscan.py scan --needles FILE [--root DIR ...] [--pid PID ...]

`needles` runs where the values are. For each value, and for each base64 text it could hide in, it writes a short
probe from the middle and the SHA-256 of the whole: never the value. `scan` runs on the machine. It reads every file
under each root (default /, without /proc, /sys, and /dev), and every process's environment and arguments and the files
it has mapped or open, including those only in memory or already deleted (on Linux every process; on macOS only the
trees of the given processes). It prints each place a value appears in whole and exits 1 when there is one.
`project.py scan` runs it on a Sprite, its needles inside the program it reads on stdin.
"""
import argparse
import base64
import hashlib
import json
import os
import pathlib
import stat
import subprocess
import sys

PROBE = 16
SHORTEST = 24
CHUNK = 1 << 20
LINUX_SKIP = ("/proc", "/sys", "/dev")


def forms(value):
    """The value, and each base64 text of it that stays the same whatever comes before it (standard and URL-safe)."""
    found = {"raw": value}
    for shift in range(3):
        encoded = base64.b64encode(b"\0" * shift + value)
        steady = encoded[-(-8 * shift // 6):(8 * (shift + len(value))) // 6]
        found[f"base64+{shift}"] = steady
        found[f"base64url+{shift}"] = steady.translate(bytes.maketrans(b"+/", b"-_"))
    unique = {}
    for form, text in found.items():
        if len(text) >= SHORTEST and text not in unique.values():
            unique[form] = text
    return unique


def needles(values):
    """{name: value bytes} as needles: a probe from the middle of each form, and the form's length and SHA-256."""
    made = []
    for name, value in values.items():
        if len(value) < SHORTEST:
            raise ValueError(f"{name} is shorter than {SHORTEST} bytes, too short to tell from chance")
        for form, text in forms(value).items():
            at = (len(text) - PROBE) // 2
            made.append({"name": name, "form": form, "length": len(text), "at": at, "probe": text[at:at + PROBE].hex(),
                         "sha256": hashlib.sha256(text).hexdigest()})
    return made


class Matcher:
    def __init__(self, needles):
        self.needles = [(n["name"], n["form"], n["length"], n["at"], bytes.fromhex(n["probe"]), n["sha256"]) for n in needles]
        self.longest = max((n[2] for n in self.needles), default=1)

    def search(self, data):
        found = set()
        for name, form, length, at, probe, digest in self.needles:
            p = data.find(probe)
            while p != -1:
                start = p - at
                if start >= 0 and start + length <= len(data) and hashlib.sha256(data[start:start + length]).hexdigest() == digest:
                    found.add((name, form))
                    break
                p = data.find(probe, p + 1)
        return found

    def stream(self, f):
        found, tail = set(), b""
        while chunk := f.read(CHUNK):
            data = tail + chunk
            found |= self.search(data)
            tail = data[-(self.longest - 1):] if self.longest > 1 else b""
        return found


class Scan:
    def __init__(self, matcher, say=print):
        self.matcher, self.say = matcher, say
        self.seen, self.found, self.unreadable = set(), [], []
        self.files = self.bytes = self.processes = 0

    def hit(self, found, where):
        for name, form in sorted(found):
            self.found.append((name, form, where))
            self.say(f"FOUND {name} ({form}) in {where}")

    def file(self, path, where=None):
        try:
            st = os.stat(path)
            if not stat.S_ISREG(st.st_mode) or (st.st_dev, st.st_ino) in self.seen:
                return
            self.seen.add((st.st_dev, st.st_ino))
            with open(path, "rb") as f:
                found = self.matcher.stream(f)
        except OSError:
            self.unreadable.append(where or str(path))
            return
        self.files += 1
        self.bytes += st.st_size
        self.hit(found, where or str(path))

    def tree(self, root, skip=()):
        def walk_error(e):
            self.unreadable.append(e.filename)

        for folder, dirs, names in os.walk(root, onerror=walk_error):
            dirs[:] = [d for d in dirs if os.path.join(folder, d) not in skip]
            for name in names:
                path = os.path.join(folder, name)
                try:
                    if stat.S_ISREG(os.lstat(path).st_mode):
                        self.file(path)
                except OSError:
                    self.unreadable.append(path)

    def text(self, data, where):
        self.hit(self.matcher.search(data), where)

    def linux_process(self, pid):
        proc = f"/proc/{pid}"
        try:
            for part, label in (("environ", "environment"), ("cmdline", "arguments")):
                with open(f"{proc}/{part}", "rb") as f:
                    self.text(f.read(), f"process {pid} {label}")
        except OSError:
            self.unreadable.append(f"process {pid}")
            return
        self.processes += 1
        try:
            with open(f"{proc}/maps") as f:
                maps = [line.split(None, 5) for line in f]
        except OSError:
            maps = []
        for fields in maps:
            if len(fields) == 6 and fields[5].strip().startswith(("/", "/memfd:")):
                path = fields[5].strip()
                if path.endswith("(deleted)") or path.startswith("/memfd:"):
                    self.file(f"{proc}/map_files/{fields[0]}", f"process {pid} memory {path}")
                else:
                    self.file(path)
        try:
            fds = os.listdir(f"{proc}/fd")
        except OSError:
            fds = []
        for fd in fds:
            try:
                target = os.readlink(f"{proc}/fd/{fd}")
            except OSError:
                continue
            if target.startswith("/memfd:") or target.endswith("(deleted)"):
                self.file(f"{proc}/fd/{fd}", f"process {pid} open {target}")
            elif target.startswith("/"):
                self.file(target)

    def mac_process(self, pid):
        shown = subprocess.run(["ps", "-E", "-ww", "-o", "command=", "-p", str(pid)], capture_output=True)
        if shown.returncode != 0:
            self.unreadable.append(f"process {pid}")
            return
        self.processes += 1
        self.text(shown.stdout, f"process {pid} arguments and environment")
        listed = subprocess.run(["lsof", "-n", "-P", "-w", "-p", str(pid), "-F", "n"], capture_output=True, text=True)
        for line in listed.stdout.splitlines():
            if line.startswith("n/"):
                self.file(line[1:])

    def report(self, values):
        size = f"{self.bytes / 1e9:.1f} GB" if self.bytes >= 1e8 else f"{self.bytes / 1e6:.1f} MB"
        self.say(f"Scanned {self.files} files ({size}) and {self.processes} processes for {values} values.")
        if self.unreadable:
            shown = ", ".join(sorted(set(self.unreadable))[:10])
            self.say(f"{len(set(self.unreadable))} could not be read: {shown}{', …' if len(set(self.unreadable)) > 10 else ''}")
        if not self.found:
            self.say("None of them is on this machine.")


def mac_tree(pids):
    """The given processes and every descendant of them."""
    listed = subprocess.run(["ps", "-axo", "pid=,ppid="], capture_output=True, text=True).stdout.split()
    children = {}
    for pid, parent in zip(listed[::2], listed[1::2]):
        children.setdefault(int(parent), []).append(int(pid))
    found, todo = set(), list(pids)
    while todo:
        pid = todo.pop()
        if pid not in found:
            found.add(pid)
            todo.extend(children.get(pid, []))
    return sorted(found)


def scan(needle_list, roots=None, pids=None, say=print, platform=sys.platform):
    """Scan, print what was found and what was covered, and answer whether any value was found."""
    run = Scan(Matcher(needle_list), say)
    linux = platform.startswith("linux")
    for root in roots or (["/"] if linux else []):
        run.tree(root, LINUX_SKIP if linux and os.path.abspath(root) == "/" else ())
    me = os.getpid()
    if linux:
        listed = sorted(int(p) for p in os.listdir("/proc") if p.isdigit()) if pids is None else pids
        for pid in listed:
            if pid != me:
                run.linux_process(pid)
    else:
        for pid in mac_tree(pids or []):
            if pid != me:
                run.mac_process(pid)
    run.report(len({n["name"] for n in needle_list}))
    return bool(run.found)


def program(needle_list, roots=None, pids=None):
    """This scanner as one program for `python3 -I -` on another machine, its needles and scope inside it."""
    source = pathlib.Path(__file__).read_text()
    embedded = json.dumps({"needles": needle_list, "roots": roots, "pids": pids})
    return f"EMBEDDED = {embedded!r}\n{source}"


def read_value(spec):
    name, _, source = spec.partition("=")
    kind, _, where = source.partition(":")
    if not name or kind not in ("file", "env") or not where:
        raise ValueError(f"{spec!r}: expected NAME=file:PATH or NAME=env:VAR")
    if kind == "env":
        if where not in os.environ:
            raise ValueError(f"{name}: ${where} is not set")
        return name, os.environ[where].strip().encode()
    return name, pathlib.Path(where).expanduser().read_bytes().strip()


def main(argv=None):
    embedded = globals().get("EMBEDDED")
    if embedded is not None:
        given = json.loads(embedded)
        return 1 if scan(given["needles"], given["roots"], given["pids"]) else 0
    p = argparse.ArgumentParser(prog="secretscan", description=__doc__.splitlines()[0])
    sub = p.add_subparsers(dest="command", required=True)
    make = sub.add_parser("needles", help="write the needles for values read from files or the environment")
    make.add_argument("values", nargs="+", metavar="NAME=file:PATH|NAME=env:VAR")
    make.add_argument("--out", required=True, help="where to write them (mode 600)")
    look = sub.add_parser("scan", help="look for the needles' values on this machine")
    look.add_argument("--needles", required=True, help="the needles file, or - for stdin")
    look.add_argument("--root", action="append", help="a folder to read (repeatable; default / on Linux)")
    look.add_argument("--pid", action="append", type=int, help="a process whose tree to read (repeatable; default every process on Linux)")
    a = p.parse_args(argv)
    if a.command == "needles":
        try:
            values = dict(read_value(spec) for spec in a.values)
            made = needles(values)
        except (ValueError, OSError) as e:
            print(f"secretscan needles: {e}", file=sys.stderr)
            return 2
        out = pathlib.Path(a.out)
        out.touch(mode=0o600)
        out.chmod(0o600)
        out.write_text(json.dumps(made, indent=1) + "\n")
        print(f"{len(made)} needles for {len(values)} values in {out}")
        return 0
    text = sys.stdin.read() if a.needles == "-" else pathlib.Path(a.needles).read_text()
    return 1 if scan(json.loads(text), a.root, a.pid) else 0


if __name__ == "__main__":
    sys.exit(main())
