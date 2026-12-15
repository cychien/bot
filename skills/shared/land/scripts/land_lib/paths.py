"""Where land keeps a session's state, with nothing but the standard library: the hook shim asks these on every call of
every agent, so this module must cost nothing to import."""
from __future__ import annotations

import json
import os
import pathlib
import re


def home() -> pathlib.Path:
    return pathlib.Path(os.environ.get("LAND_HOME") or pathlib.Path.home() / ".agents" / "land")


def marker(agent: str, session: str) -> pathlib.Path:
    safe = "".join(c if c.isalnum() or c in "-_." else "_" for c in f"{agent}-{session}")
    return home() / "sessions" / f"{safe}.json"


def config() -> pathlib.Path:
    return home() / "config.json"


def relay_watches(repo: str) -> bool:
    """On a bot's Sprite whose runner takes `repo` (`owner/name`), the land relay watches its pull requests: a merge
    resumes the session that landed it, and a fix goes to the runner's agent, so the session needs no sentinel."""
    if not (home().parent / "box" / "config.json").exists():
        return False
    try:
        repos = json.loads((home() / "runner.json").read_text()).get("repos")
    except (OSError, ValueError, AttributeError):
        return False
    return isinstance(repos, dict) and repo.lower() in {r.lower() for r in repos}


def spellings(path: pathlib.Path) -> tuple[str, ...]:
    """How a command line may name `path`: as given, resolved, and from the home folder as `~/` or `$HOME/`."""
    found = {str(path), os.path.realpath(path)}
    user = str(pathlib.Path.home())
    for text in list(found):
        if text.startswith(user + os.sep):
            rest = text[len(user) + 1:]
            found |= {f"~/{rest}", f"$HOME/{rest}", f"${{HOME}}/{rest}"}
    return tuple(sorted(found))


def segment(name: str) -> str:
    """An owner or repository name as one path segment: GitHub's characters only, never `.` or `..`."""
    if not re.fullmatch(r"[A-Za-z0-9_.-]+", name) or name in (".", ".."):
        raise ValueError(f"{name!r} is not a GitHub owner or repository name")
    return name
