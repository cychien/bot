"""One session's land mode on disk: `~/.agents/land/sessions/<agent>-<session>.json` (`LAND_HOME` overrides the folder).

Two writers, never the same field:
- the prompt hook writes `entry` and `bypass`, because only it sees the user's own words;
- the CLI writes `pr`, `cls`, and `outcome`, because only it talks to GitHub, and binds an unbound bypass to the PR it
  binds (never creates, moves, or keeps one past its landing).
Every change is read-modify-write under the session's flock, written back atomically, and keeps keys it does not know,
so the two writers never undo each other.

Until the prompt hook exists, a session has a marker only once `next` binds a PR, and `next` runs on the request alone.
"""
from __future__ import annotations

import contextlib
import fcntl
import json
import os
import pathlib
from typing import Iterator, Optional

from . import model

SESSION_ENV = {"claude": "CLAUDE_CODE_SESSION_ID", "codex": "CODEX_THREAD_ID", "gemini": "GEMINI_SESSION_ID"}
PUSH_WORDS = ("push", "推", "merge", "ship", "/land")


def home() -> pathlib.Path:
    return pathlib.Path(os.environ.get("LAND_HOME") or pathlib.Path.home() / ".agents" / "land")


def path(agent: str, session: str) -> pathlib.Path:
    safe = "".join(c if c.isalnum() or c in "-_." else "_" for c in f"{agent}-{session}")
    return home() / "sessions" / f"{safe}.json"


def _ref(text: Optional[str]) -> Optional[model.PRRef]:
    try:
        return model.PRRef.parse(text) if text else None
    except ValueError:
        return None


def decode(data: dict) -> model.Mode:
    """The marker's JSON as a Mode; a field that does not parse reads as absent."""
    entry = data.get("entry")
    bypass = data.get("bypass")
    try:
        return model.Mode(
            entry=model.Entry(entry["by"], entry["at"], entry.get("pr_hint")) if isinstance(entry, dict) else None,
            bypass=model.Bypass(bypass["phrase"], bypass["at"], _ref(bypass.get("pr"))) if isinstance(bypass, dict) else None,
            pr=_ref(data.get("pr")),
            cls=model.PRClass(data["cls"]) if data.get("cls") in {c.value for c in model.PRClass} else None,
            outcome=model.Outcome(data["outcome"]) if data.get("outcome") in {o.value for o in model.Outcome} else None)
    except (KeyError, TypeError):
        return model.Mode()


def load(agent: str, session: str) -> model.Mode:
    """The session's Mode; an empty `Mode()` when it has no marker or the file does not parse (fail to "outside")."""
    try:
        data = json.loads(path(agent, session).read_text())
    except (OSError, ValueError):
        return model.Mode()
    return decode(data) if isinstance(data, dict) else model.Mode()


@contextlib.contextmanager
def change(agent: str, session: str) -> Iterator[dict]:
    """The marker's JSON to change under the session's lock, written back atomically (tmp file, `os.replace`)."""
    target = path(agent, session)
    target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    with open(target.with_suffix(".lock"), "w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        try:
            data = json.loads(target.read_text())
            if not isinstance(data, dict):
                data = {}
        except (OSError, ValueError):
            data = {}
        yield data
        tmp = target.with_name(f".{target.name}.{os.getpid()}.tmp")
        tmp.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n")
        os.replace(tmp, target)


def in_flight(mode: model.Mode) -> bool:
    """A landing this session must not walk away from: entered by the user, or a PR is bound, and no outcome yet."""
    return mode.outcome is None and bool(mode.entry or mode.pr)


def may_push(mode: model.Mode) -> bool:
    """Whether the user's own entry word allows an ungated push of the default branch (RepoMode.LOCAL_MERGE): push,
    merge, ship, or /land, never commit or 開 PR alone."""
    by = (mode.entry.by if mode.entry and mode.outcome is None else "").strip().lower()
    return by.startswith(PUSH_WORDS)


def session_of_caller(given: Optional[str] = None) -> Optional[tuple[str, str]]:
    """(agent, session) of the agent session that runs this CLI process: `--session <agent:id>`, else the agent's
    environment (`CLAUDE_CODE_SESSION_ID`, `CODEX_THREAD_ID`, `GEMINI_SESSION_ID`). None for a caller with no session,
    such as a cloud runner or the user's own shell, which needs no marker: `next <pr>` works from the PR alone."""
    if given:
        agent, sep, session = given.partition(":")
        if not (sep and agent and session):
            raise ValueError(f"--session wants <agent>:<id>, got {given!r}")
        return agent, session
    return next(((agent, os.environ[var]) for agent, var in SESSION_ENV.items() if os.environ.get(var)), None)


def bind(agent: str, session: str, pr: model.PRRef, cls: model.PRClass) -> model.Mode:
    """Record the PR this session lands and its class when the CLI last looked, and bind an unbound bypass to `pr`.
    A marker whose landing ended, or that lands another PR, starts over for this one: its bypass, entry, and outcome
    belonged to that landing. Returns the Mode as written, which `plan` reads."""
    with change(agent, session) as data:
        current = decode(data)
        ended = current.outcome is not None and current.outcome is not model.Outcome.OFF
        if ended or (current.pr is not None and current.pr != pr):
            for key in ("entry", "bypass", "outcome"):
                data.pop(key, None)
        data["pr"], data["cls"] = pr.text, cls.value
        bypass = data.get("bypass")
        if isinstance(bypass, dict) and not bypass.get("pr"):
            bypass["pr"] = pr.text
        written = dict(data)
    return decode(written)


def finish(agent: str, session: str, outcome: model.Outcome, pr: Optional[model.PRRef]) -> bool:
    """End the landing of `pr` (None: a landing that never had a PR): set `outcome` and drop `bypass`, which held for that
    one PR only. Checked under the lock against what the marker holds now, because a `next` that started earlier may end
    after the session moved on: it never ends a landing that binds another PR, and never overwrites `/land off`.
    Returns whether it wrote."""
    with change(agent, session) as data:
        current = decode(data)
        if current.outcome is model.Outcome.OFF or (current.pr is not None and current.pr != pr):
            return False
        data["outcome"] = outcome.value
        data.pop("bypass", None)
        return True
