"""The agent `land.py preview enable` starts: Claude Code, headless, running /make-preview in a fresh worktree of the
owner's checkout until a proved commit sits on its branch.

It runs as an autonomous run with land mode off for its session, so it can neither land its branch through the bot nor
install it: installing is the owner's command that started it, which reads the branch once the agent exits.
"""
from __future__ import annotations

import dataclasses
import json
import os
import pathlib
import signal
import subprocess
import time
import uuid
from typing import Callable, Optional

from . import mode, model

AGENT = ("claude", "-p", "--session-id", "{session}", "--output-format", "stream-json", "--verbose", "{prompt}")
END_S = 10

PROMPT = """/auto /make-preview in this checkout ({where}), on its branch {branch}.

The repository owner's `skit land preview {verb}` started you, and it installs the branch once you exit, so these are
the owner's answers to make-preview's questions:
- the app name prefix: {name}
- the Fly organization that holds previews: {org}
- the region: {region}
- {keys}
{rerun}
Stop once {branch} holds the commit `make-preview prove` passed on, after step 10. Never push, open a pull request, run
land, or run `skit land setup` or `skit land preview`: the owner's command does what follows."""

RERUN = "\nThe previews are on already: follow make-preview's \"Running it again\".\n"


@dataclasses.dataclass(frozen=True)
class Answers:
    """The owner's answers to make-preview's questions, given to the agent in its prompt."""

    name: str
    org: str
    region: str
    keys: tuple[str, ...]  # the runtime test keys that get values; every other service runs switched off


@dataclasses.dataclass(frozen=True)
class Outcome:
    branch: str
    where: pathlib.Path
    log: pathlib.Path
    code: int
    last: str  # the agent's last message, for a failure's report


class AgentError(Exception):
    pass


def prompt(where: pathlib.Path, branch: str, verb: str, answers: Answers) -> str:
    keys = (f"give a test-mode key to the services that read {', '.join(answers.keys)} (their values are in "
            "PREVIEW_TEST_VALUES), and run every other third-party service switched off" if answers.keys else
            "run every third-party service switched off")
    return PROMPT.format(where=where, branch=branch, verb=verb, name=answers.name, org=answers.org, region=answers.region,
                         keys=keys, rerun=RERUN if verb == "update" else "")


def home() -> pathlib.Path:
    """Beside land's home, never in it: land's hook refuses an agent any write there."""
    return pathlib.Path(os.environ.get("LAND_PREVIEWS_HOME") or pathlib.Path.home() / ".agents" / "land-previews")


def worktree(root: pathlib.Path, repo: model.Repo, default: str, stamp: str) -> tuple[pathlib.Path, str]:
    """A new worktree of the owner's checkout on a new branch cut from origin/<default>."""
    where = home() / f"{repo.owner}-{repo.name}-{stamp}"
    branch = f"land-previews/{stamp}"
    where.parent.mkdir(parents=True, exist_ok=True)
    done = subprocess.run(["git", "-C", str(root), "worktree", "add", "-q", "--no-track", "-b", branch, str(where), f"origin/{default}"],
                          capture_output=True, text=True)
    if done.returncode:
        raise AgentError(f"git worktree add: {done.stderr.strip()[:300]}")
    return where, branch


def said(line: str) -> Optional[str]:
    """The first line of an assistant text in one stream-json event, or None."""
    try:
        event = json.loads(line)
    except ValueError:
        return None
    if not isinstance(event, dict) or event.get("type") != "assistant":
        return None
    for part in (event.get("message") or {}).get("content") or ():
        if isinstance(part, dict) and part.get("type") == "text" and part.get("text", "").strip():
            return part["text"].strip().splitlines()[0][:200]
    return None


def final(line: str) -> Optional[str]:
    try:
        event = json.loads(line)
    except ValueError:
        return None
    return str(event.get("result") or "") if isinstance(event, dict) and event.get("type") == "result" else None


MASKED_MIN = 4


def masker(test_values: Optional[str]) -> Callable[[str], str]:
    """Hides each test value in a line of the agent's output, longest first, so one that contains another stays hidden."""
    try:
        given = [v for v in json.loads(test_values or "{}").values() if isinstance(v, str) and len(v) >= MASKED_MIN]
        values = sorted({form for v in given for form in (v, json.dumps(v)[1:-1])}, key=len, reverse=True)
    except ValueError:
        values = []

    def mask(line: str) -> str:
        for value in values:
            line = line.replace(value, "[test value]")
        return line
    return mask


def run(root: pathlib.Path, repo: model.Repo, default: str, verb: str, answers: Answers, test_values: Optional[str],
        say: Callable[[str], None] = print, spawn: Callable = subprocess.Popen, agent: tuple[str, ...] = AGENT,
        clock: Callable[[], float] = time.time) -> Outcome:
    """Start the agent in a new worktree and wait for it, saying the first line of each of its messages. Ctrl-C ends the
    agent and everything it started, then re-raises; the worktree stays for a look."""
    stamp = time.strftime("%Y%m%d-%H%M%S", time.localtime(clock()))
    where, branch = worktree(root, repo, default, stamp)
    session = str(uuid.uuid4())
    mode.leave("claude", session)
    argv = [part.format(session=session, prompt=prompt(where, branch, verb, answers)) for part in agent]
    env = {k: v for k, v in os.environ.items() if k not in ("AUTORUN_DELEGATE", "AUTORUN_RUN", "PREVIEW_TEST_VALUES")}
    env["AUTORUN_BOUNDARY_PID"] = str(os.getpid())
    if test_values:
        env["PREVIEW_TEST_VALUES"] = test_values
    log = where.parent / f"{where.name}.log"
    say(f"agent: started in {where} on {branch} (session {session}); its whole output goes to {log}")
    last = ""
    mask = masker(test_values)
    with open(os.open(log, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as out:
        try:
            process = spawn(argv, cwd=str(where), stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
                            start_new_session=True, env=env)
        except OSError as e:
            raise AgentError(f"the agent could not start: {e}") from None
        try:
            for line in map(mask, process.stdout):
                out.write(line)
                out.flush()
                text = said(line)
                if text:
                    say(f"agent: {text}")
                result = final(line)
                if result is not None:
                    last = result
            code = process.wait()
        except BaseException:
            end(process)
            raise
    return Outcome(branch, where, log, code, last)


def end(process, grace: float = END_S) -> None:
    """SIGTERM to the agent's process group, then SIGKILL to whatever of the group is left after `grace`, even once
    the agent itself has exited."""
    try:
        os.killpg(process.pid, signal.SIGTERM)
    except (ProcessLookupError, PermissionError):
        return
    deadline = time.monotonic() + grace
    while time.monotonic() < deadline:
        process.poll()
        try:
            os.killpg(process.pid, 0)
        except (ProcessLookupError, PermissionError):
            return
        time.sleep(0.1)
    try:
        os.killpg(process.pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass
    process.wait()
