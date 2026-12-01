"""Where land keeps a session's state, with nothing but the standard library: the hook shim asks these on every call of
every agent, so this module must cost nothing to import."""
from __future__ import annotations

import os
import pathlib


def home() -> pathlib.Path:
    return pathlib.Path(os.environ.get("LAND_HOME") or pathlib.Path.home() / ".agents" / "land")


def marker(agent: str, session: str) -> pathlib.Path:
    safe = "".join(c if c.isalnum() or c in "-_." else "_" for c in f"{agent}-{session}")
    return home() / "sessions" / f"{safe}.json"


def config() -> pathlib.Path:
    return home() / "config.json"


def spellings(path: pathlib.Path) -> tuple[str, ...]:
    """How a command line may name `path`: as given, resolved, and from the home folder as `~/` or `$HOME/`."""
    found = {str(path), os.path.realpath(path)}
    user = str(pathlib.Path.home())
    for text in list(found):
        if text.startswith(user + os.sep):
            rest = text[len(user) + 1:]
            found |= {f"~/{rest}", f"$HOME/{rest}", f"${{HOME}}/{rest}"}
    return tuple(sorted(found))
