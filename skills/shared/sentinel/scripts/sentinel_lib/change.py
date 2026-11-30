"""The change and until sentinels: run a command on a schedule and wake the lead when its result changes, or when it
exits with a wanted code. They cost no tokens while they wait, ask after a set time instead of waiting forever, and a
result counts only once it holds for --confirm checks in a row, so one flaky call wakes nobody."""
import collections
import hashlib
import json
import os
import re
import signal
import subprocess
import sys
import time

from . import procs, records

CHANGE, UNTIL = "change", "until"
EVERY_S = 30.0
ASK_AFTER_S = 3600.0
CONFIRM = 2
PROBE_TIMEOUT_S = 120
SHOWN_LINES = 12
LINE_CHARS = 200
NOT_RUNNABLE = 1
NO_AGENT, ALREADY = 2, 3
ANSI = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]")

Result = collections.namedtuple("Result", "code out err")


def label_for(command):
    return "cmd-" + hashlib.sha256(json.dumps(command).encode()).hexdigest()[:8]


def clean(text):
    lines = [ANSI.sub("", line).rstrip() for line in (text or "").replace("\r\n", "\n").split("\n")]
    while lines and not lines[-1]:
        lines.pop()
    return "\n".join(lines)


def probe(command, timeout):
    """The command's exit code and output; a probe that outlasts timeout is ended, since it is ours, not the user's job."""
    try:
        done = subprocess.run(command, capture_output=True, text=True, timeout=timeout, stdin=subprocess.DEVNULL)
    except subprocess.TimeoutExpired:
        return Result("timeout", "", f"no result within {timeout}s")
    return Result(done.returncode, clean(done.stdout), clean(done.stderr))


def same(a, b):
    return (a.code, a.out) == (b.code, b.out)


def span(seconds):
    seconds = int(seconds)
    if seconds < 60:
        return f"{seconds}s"
    if seconds < 3600:
        return f"{seconds // 60}m"
    return f"{seconds // 3600}h{seconds % 3600 // 60:02d}m"


def body(result):
    lines = result.out.split("\n") if result.out else []
    shown = [f"  {line[:LINE_CHARS]}" for line in lines[-SHOWN_LINES:]] or ["  (no output)"]
    if len(lines) > SHOWN_LINES:
        shown.insert(0, f"  ... {len(lines) - SHOWN_LINES} earlier lines")
    if result.err:
        shown.append(f"  stderr: {result.err.splitlines()[-1][:LINE_CHARS]}")
    return "\n".join(shown)


def show(result):
    return f"(exit {result.code}):\n{body(result)}"


class Watch:
    """The state of one condition: the result it started from, the result that is building up a streak, and its count."""

    def __init__(self, mode, codes, confirm):
        self.mode, self.codes, self.confirm = mode, set(codes), confirm
        self.baseline, self.baseline_seen, self.candidate, self.streak = None, 0, None, 0

    def met(self, result):
        """Fold one check in; returns whether the condition now holds for confirm checks in a row."""
        if self.mode == CHANGE and self.baseline_seen < self.confirm:
            if self.baseline is not None and same(result, self.baseline):
                self.baseline_seen += 1
            else:
                self.baseline, self.baseline_seen = result, 1
            return False
        hit = result.code in self.codes if self.mode == UNTIL else not same(result, self.baseline)
        if not hit:
            self.candidate, self.streak = None, 0
            return False
        if self.mode == CHANGE and (self.candidate is None or not same(result, self.candidate)):
            self.streak = 0
        self.candidate = result
        self.streak += 1
        return self.streak >= self.confirm


def run(session, token, command, mode, codes=(), every=EVERY_S, ask_after=ASK_AFTER_S, confirm=CONFIRM, label=None, restart=""):
    shown = " ".join(command)
    try:
        rows = procs.table()
        found, _ = procs.find_agent(rows)
        session = records.session_of(session, found)
        label = label or label_for(command)
        current = records.claim(session, label, found.pid, token, {"mode": mode, "command": command}) if found else None
    except procs.Unseen as e:
        print(f"sentinel {mode}: cannot list processes ({e}), so it cannot tell whether this sentinel already runs; nothing started.")
        return NO_AGENT
    if not found:
        print(f"sentinel {mode}: found no agent process above this one, so nobody would be woken. Start it from your agent's own "
              "shell tool, as a background job.")
        return NO_AGENT
    if current:
        print(f"sentinel {mode}: {label} already runs for this session (pid {current['pid']}); nothing to start.")
        return ALREADY
    for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(sig, lambda *_: sys.exit(0))
    watch, started, checks = Watch(mode, codes, confirm), time.time(), 0
    try:
        while True:
            try:
                result = probe(command, PROBE_TIMEOUT_S)
            except OSError as e:
                print(f"sentinel {mode}: cannot run `{shown}`: {e}. Fix the command and start the sentinel again.")
                return NOT_RUNNABLE
            checks += 1
            waited = span(time.time() - started)
            if watch.met(result):
                if mode == UNTIL:
                    print(f"sentinel {label}: `{shown}` exited {result.code} after {waited} ({checks} checks):\n{body(result)}")
                else:
                    print(f"sentinel {label}: `{shown}` changed after {waited} ({checks} checks).\nbefore {show(watch.baseline)}\n"
                          f"now {show(result)}")
                print(f"Act on it. To keep watching, start it again in the background: {restart}")
                return 0
            if ask_after and time.time() - started >= ask_after:
                print(f"sentinel {label}: `{shown}` is still waiting after {waited} ({checks} checks); last result {show(result)}\n"
                      f"Decide whether it is worth waiting longer. To keep waiting, start it again in the background: {restart}")
                return 0
            time.sleep(every)
            try:
                if not procs.same(procs.table(), found) or os.getppid() == 1:
                    return 0
            except procs.Unseen:
                pass
    finally:
        records.release(session, label)
