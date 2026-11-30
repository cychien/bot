"""Which sentinels run for a session, and proof of who each one is.

A sentinel's record names its pid and a random token that also sits on its own command line, so a pid file is trusted
only while that pid's command line carries the token: a pid reused by another process is never taken for a sentinel or
signaled. State lives in `~/.agents/sentinel/sessions/<agent>-<session>/` (`SENTINEL_HOME` overrides the folder)."""
import contextlib
import fcntl
import json
import os
import pathlib
import re
import shlex
import signal
import time
import uuid

from . import procs

SILENCE = "silence"
SCRIPT = "sentinel.py"
SESSION_ENV = {"claude": "CLAUDE_CODE_SESSION_ID", "codex": "CODEX_THREAD_ID", "gemini": "GEMINI_SESSION_ID"}


def home():
    return pathlib.Path(os.environ.get("SENTINEL_HOME") or pathlib.Path.home() / ".agents" / "sentinel")


def cli(*args):
    """The command that runs sentinel with these arguments, as an agent would type it."""
    script = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), SCRIPT)
    return shlex.join(["python3", script, *map(str, args)]).replace("'<pid>'", "<pid>")


def folder(session):
    return home() / "sessions" / re.sub(r"[^A-Za-z0-9._-]", "-", session.replace(":", "-", 1))


def session_of(given, agent=None):
    """The session a sentinel belongs to: the one given, else AGENT:ID from the agent's environment, else the agent
    process's pid; None when none of them is known."""
    if given:
        return given
    for name, variable in SESSION_ENV.items():
        if os.environ.get(variable):
            return f"{name}:{os.environ[variable]}"
    return f"pid:{agent.pid}" if agent else None


@contextlib.contextmanager
def lock(session):
    folder(session).mkdir(parents=True, exist_ok=True)
    with open(folder(session) / "lock", "a") as handle:
        fcntl.flock(handle, fcntl.LOCK_EX)
        yield


def _path(session, label):
    return folder(session) / f"{label}.pid"


def _read(path):
    with contextlib.suppress(OSError, ValueError):
        found = json.loads(path.read_text())
        return found if isinstance(found, dict) else None
    return None


def _write(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    tmp.write_text(json.dumps(data) + "\n")
    tmp.replace(path)


def new_token():
    return uuid.uuid4().hex


def words(command):
    try:
        return shlex.split(command or "")
    except ValueError:
        return (command or "").split()


def runs_sentinel(command, *modes):
    """Whether a command line runs sentinel.py, in one of these modes when any are named."""
    parts = words(command)
    for i, word in enumerate(parts):
        if os.path.basename(word) == SCRIPT:
            return not modes or (i + 1 < len(parts) and parts[i + 1] in modes)
    return False


def token_of(command):
    """The --token a sentinel command line passes, the last one as argparse reads it, or None."""
    found = None
    parts = words(command)
    for word, after in zip(parts, [*parts[1:], None]):
        if word == "--":
            break
        if word == "--token":
            found = after
        elif word.startswith("--token="):
            found = word.split("=", 1)[1]
    return found


def carries(command, token):
    return bool(token) and runs_sentinel(command) and token_of(command) == token


def alive(session, label, rows=None):
    """The record of this session's sentinel with this label while the process it names is that sentinel, else None.
    Raises procs.Unseen when ps cannot run."""
    found = _read(_path(session, label))
    if not found or found.get("session") != session or not isinstance(found.get("token"), str):
        return None
    rows = rows if rows is not None else procs.table()
    process = rows.get(found.get("pid"))
    return found if process and carries(process.command, found["token"]) else None


def running(session):
    """Every live sentinel of the session, by label."""
    rows = procs.table()
    labels = [p.stem for p in folder(session).glob("*.pid")] if folder(session).is_dir() else []
    return {label: found for label in sorted(labels) if (found := alive(session, label, rows))}


def claim(session, label, agent_pid, token, details):
    """Record this process as the session's sentinel with this label; the record of one already running when another
    holds it. Raises procs.Unseen when ps cannot run, because another one may then be alive."""
    with lock(session):
        rows = procs.table()
        current = alive(session, label, rows)
        if current and current["pid"] != os.getpid():
            return current
        _write(_path(session, label), {"pid": os.getpid(), "token": token, "session": session, "label": label, "agent": agent_pid,
                                       "since": time.time(), **details})
        if label == SILENCE:
            (folder(session) / "silence.unavailable").unlink(missing_ok=True)
    return None


def release(session, label):
    with lock(session):
        found = _read(_path(session, label))
        if found and found.get("pid") == os.getpid():
            _path(session, label).unlink(missing_ok=True)


def stop(session, label):
    """SIGTERM the session's sentinel with this label while its record and the process agree on who it is, checked again
    right before the signal; its pid, or None when none runs. Raises procs.Unseen when ps cannot run, and then signals
    nothing."""
    current = alive(session, label)
    if not current or not procs.signal_if(current["pid"], lambda command: carries(command, current["token"]), signal.SIGTERM):
        return None
    return current["pid"]


def mark_unavailable(session, why):
    _write(folder(session) / "silence.unavailable", {"at": time.time(), "why": why})


def unavailable(session):
    """Why the silence sentinel could not watch this session, or None."""
    found = _read(folder(session) / "silence.unavailable")
    return found.get("why") if found else None


def acknowledged(session):
    """The processes the lead acknowledged as intentionally idle in this session."""
    return (_read(folder(session) / "acks.json") or {}).get("acks", [])


def ack(session, pid, rows):
    process = rows.get(pid)
    if not process:
        raise LookupError(pid)
    with lock(session):
        kept = [a for a in acknowledged(session) if a["pid"] in rows and a["pid"] != pid]
        _write(folder(session) / "acks.json", {"acks": [*kept, {"pid": pid, "started": process.started, "command": process.command}]})
    return process
