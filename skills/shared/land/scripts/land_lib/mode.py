"""One session's land mode on disk: `~/.agents/land/sessions/<agent>-<session>.json` (`LAND_HOME` overrides the folder).

Two writers, never the same field:
- the prompt hook writes `entry` and `bypass`, because only it sees the user's own words;
- the CLI writes `pr`, `cls`, and `outcome`, because only it talks to GitHub, and binds an unbound bypass to the PR it
  binds (never creates, moves, or keeps one past its landing).
Every change is read-modify-write under the session's flock, written back atomically, and keeps keys it does not know,
so the two writers never undo each other. The hooks also keep their own bookkeeping here (`briefed`, and the tool-call
and stop counters of the idle escape), which nothing else reads.

The agent may not write this folder: `commands.writes_state` flags a file tool or shell command that targets it and the
pre-tool rule denies it, the same local trust the spend gate's tickets have.
"""
from __future__ import annotations

import contextlib
import fcntl
import json
import os
import time
from typing import Iterator, Optional

from . import model, paths, triggers

SESSION_ENV = {"claude": "CLAUDE_CODE_SESSION_ID", "codex": "CODEX_THREAD_ID", "gemini": "GEMINI_SESSION_ID"}

home = paths.home
path = paths.marker


RUNNER = "runner"  # Entry.by and Mode.origin of a session the local runner started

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
            bypass=model.Bypass(bypass["phrase"], bypass["at"], _ref(bypass.get("pr")),
                                "preview" if bypass.get("waives") == "preview" else "review") if isinstance(bypass, dict) else None,
            pr=_ref(data.get("pr")),
            cls=model.PRClass(data["cls"]) if data.get("cls") in {c.value for c in model.PRClass} else None,
            outcome=model.Outcome(data["outcome"]) if data.get("outcome") in {o.value for o in model.Outcome} else None,
            origin=data["origin"] if data.get("origin") == RUNNER else None,
            scope=tuple(t for t in data.get("scope") or () if isinstance(t, str) and _ref(t)))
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


def active(mode: model.Mode, autonomous_in_gated_repo: bool) -> bool:
    """Land mode is on: a landing is in flight (the user entered it, or `next` bound a PR it was allowed to land), or the
    session roots an autonomous run in a repo that ran setup (plan decision: auto mode implies land mode there) and the
    user has not said `/land off`. The second half is derived on every read and stored nowhere, so it ends with the run;
    a run that lands a second piece of work after its first PR merged is still in land mode, and `/land off` holds until
    the user enters land mode again with their own words. Pure."""
    return in_flight(mode) or (autonomous_in_gated_repo and mode.outcome is not model.Outcome.OFF)


def may_push(mode: model.Mode) -> bool:
    """Whether the user's own entry word allows an ungated push of the default branch (RepoMode.LOCAL_MERGE): push,
    merge, ship, or /land, never commit or 開 PR alone."""
    return triggers.pushes(mode.entry.by if mode.entry and mode.outcome is None else None)


# --- written by the prompt hook ------------------------------------------------------------------------------------------


def _unbound_bypass(data: dict) -> Optional[dict]:
    bypass = data.get("bypass")
    return bypass if isinstance(bypass, dict) and not bypass.get("pr") else None


def enter(agent: str, session: str, entry: model.Entry) -> model.Mode:
    """Start a landing. A marker that already ended (`outcome` set) is replaced whole, so its PR never leaks into the
    next landing; a bypass said after it ended is for this one and stays. One still in flight keeps its PR and bypass
    and only records the newer entry."""
    with change(agent, session) as data:
        if decode(data).outcome is not None:
            kept = _unbound_bypass(data)
            data.clear()
            if kept:
                data["bypass"] = kept
        data["entry"] = {"by": entry.by, "at": entry.at, "pr_hint": entry.pr_hint}
        data.pop("briefed", None)
        written = dict(data)
    return decode(written)


def leave(agent: str, session: str) -> model.Mode:
    """`/land off`: outcome OFF, written even when no marker exists yet, so an autonomous run in a gated repo leaves land
    mode too. The bypass goes with it. The PR, if any, stays open on GitHub and `/land <pr>` picks it up again."""
    with change(agent, session) as data:
        data["outcome"] = model.Outcome.OFF.value
        data.pop("bypass", None)
        written = dict(data)
    return decode(written)


def record_bypass(agent: str, session: str, bypass: model.Bypass) -> model.Mode:
    """Keep the user's bypass sentence for exactly one PR (model.Bypass): bound to `mode.pr` when a landing with a PR is
    in flight, else unbound until `bind` meets the next PR this session opens or adopts. A newer sentence replaces an
    unbound one and never rebinds a bound one, except that a review waiver widens a bound preview one: it covers the
    same PR, and adds the review the user just waived."""
    with change(agent, session) as data:
        current = decode(data)
        held = current.bypass
        if not (held and held.pr):
            bound = current.pr if in_flight(current) else None
            data["bypass"] = {"phrase": bypass.phrase, "at": bypass.at, "pr": bound.text if bound else None, "waives": bypass.waives}
        elif held.waives == "preview" and bypass.waives == "review":
            data["bypass"] = {"phrase": bypass.phrase, "at": bypass.at, "pr": held.pr.text, "waives": "review"}
        written = dict(data)
    return decode(written)


def briefed(agent: str, session: str) -> bool:
    try:
        return bool(json.loads(path(agent, session).read_text()).get("briefed"))
    except (OSError, ValueError, AttributeError):
        return False


def mark_briefed(agent: str, session: str) -> None:
    with change(agent, session) as data:
        data["briefed"] = True


def note_activity(agent: str, session: str) -> None:
    """Count a tool call, so the stop rule can tell stops in a row with nothing done between them from progress."""
    with change(agent, session) as data:
        data["activity"] = int(data.get("activity") or 0) + 1


def note_block(agent: str, session: str) -> int:
    """Record one stop block and return how many came in a row with no tool call between them, this one included."""
    with change(agent, session) as data:
        activity = int(data.get("activity") or 0)
        idle = data.get("activity_at_block") == activity
        data["blocks"] = int(data.get("blocks") or 0) + 1 if idle else 1
        data["activity_at_block"] = activity
        return data["blocks"]


# --- written by the CLI --------------------------------------------------------------------------------------------------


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


def start_runner(agent: str, session: str, pr: model.PRRef, scope: tuple[model.PRRef, ...]) -> model.Mode:
    """The marker of a session the local runner starts for `pr`, written before the agent runs: land mode by the
    runner's act (the user's, when they installed it), bound to `pr`, limited to `scope`, never with a waiver. A marker
    already there is replaced whole, because the session id is the runner's own and new."""
    with change(agent, session) as data:
        data.clear()
        data.update({"entry": {"by": RUNNER, "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "pr_hint": pr.number},
                     "pr": pr.text, "bound_at": time.time(), "origin": RUNNER, "scope": sorted({r.text for r in scope} | {pr.text})})
        written = dict(data)
    return decode(written)


def bind(agent: str, session: str, pr: model.PRRef, cls: model.PRClass) -> model.Mode:
    """Record the PR this session lands and its class when the CLI last looked, and bind an unbound bypass to `pr`.
    A marker whose landing ended, or that lands another PR, starts over for this one: its bypass, entry, and outcome
    belonged to that landing; a bypass said after that landing ended, and so never bound, is for this one. Returns the
    Mode as written, which `plan` reads. A session whose user said `/land off`, even while a `next` that started before
    it was running, is left as it is: `next` reads the OFF back and stops.
    """
    with change(agent, session) as data:
        current = decode(data)
        if current.outcome is model.Outcome.OFF:
            return current
        ended = current.outcome is not None
        if ended or (current.pr is not None and current.pr != pr):
            kept = _unbound_bypass(data)
            for key in ("entry", "bypass", "outcome"):
                data.pop(key, None)
            if kept:
                data["bypass"] = kept
        if data.get("pr") != pr.text:
            data["bound_at"] = time.time()
        data["pr"], data["cls"] = pr.text, cls.value
        bypass = data.get("bypass")
        if isinstance(bypass, dict) and not bypass.get("pr"):
            bypass["pr"] = pr.text
        written = dict(data)
    return decode(written)


def finish(agent: str, session: str, outcome: model.Outcome, pr: Optional[model.PRRef],
           started: Optional[model.Mode] = None) -> bool:
    """End the landing of `pr` (None: a landing that never had a PR): set `outcome` and spend the bypass that held for
    it. Checked under the lock against what the marker holds now, because a `next` that started earlier may end after
    the session moved on: it never ends a landing that binds another PR, never overwrites `/land off`, and, given the
    Mode that `next` read when it `started`, never ends a landing the user entered since or spends a waiver they said
    since. The bypass spent is the one bound to `pr`, or for a landing with no PR the unbound one `next` started with.
    Returns whether it wrote."""
    with change(agent, session) as data:
        current = decode(data)
        if current.outcome is model.Outcome.OFF or (current.pr is not None and current.pr != pr):
            return False
        if started is not None and current.entry != started.entry:
            return False
        data["outcome"], data["outcome_at"] = outcome.value, time.time()
        bypass = current.bypass
        if bypass and (bypass.pr == pr if bypass.pr or pr else (started is None or bypass == started.bypass)):
            data.pop("bypass", None)
        return True


def waiting_on(agent: str, pr: model.PRRef) -> list[str]:
    """The sessions of `agent` whose landing of `pr` has no outcome yet, oldest first: the ones its merge should wake.
    A session the runner started is left out, because no person reads it."""
    prefix = path(agent, "").name.removesuffix(".json")
    markers = sorted((home() / "sessions").glob(f"{prefix}*.json"), key=lambda f: f.stat().st_mtime)
    sessions = []
    for marker in markers:
        session = marker.name[len(prefix):-len(".json")]
        m = load(agent, session)
        if m.pr is not None and m.pr.text.lower() == pr.text.lower() and m.outcome is None and m.origin != RUNNER:
            sessions.append(session)
    return sessions


def landed_since(agent: str, session: str, since: float) -> bool:
    """Whether this session's landing began or ended at or after `since`: a PR bound then, or an outcome other than
    `/land off` recorded then. An autonomous run's check, so a marker an earlier run left proves nothing."""
    try:
        data = json.loads(path(agent, session).read_text())
    except (OSError, ValueError):
        return False
    if not isinstance(data, dict):
        return False
    m = decode(data)
    if m.outcome is not None:
        return m.outcome is not model.Outcome.OFF and float(data.get("outcome_at") or 0) >= since
    return m.pr is not None and float(data.get("bound_at") or 0) >= since
