"""Everything land borrows from the skills installed beside it, in one place.

Land sits in the `shared` bundle with guard, which every install has, so each of these is present whenever land is. Each
accessor imports lazily, the way `guard_lib/autonomy.py` reaches autorun, so a caller that needs none of them pays for
none.

| accessor    | from               | used for                                          |
|-------------|--------------------|---------------------------------------------------|
| `gateway()` | guard_lib.gateway  | the gateway client, so land carries no copy of it |
"""
from __future__ import annotations

import os
import pathlib
import sys
import types
from typing import Optional


class MissingSkill(Exception):
    pass


def scripts_of(skill: str, marker: str) -> Optional[pathlib.Path]:
    """`<skill>/scripts` beside land, as reached and with links resolved (skit links each skill for Claude), when it
    holds `marker`; None otherwise."""
    here = pathlib.Path(os.path.abspath(__file__)).parent
    for base in (here, pathlib.Path(os.path.realpath(__file__)).parent):
        scripts = (base / ".." / ".." / ".." / skill / "scripts").resolve()
        if (scripts / marker).is_file():
            return scripts
    return None


def gateway() -> types.ModuleType:
    scripts = scripts_of("guard", "guard_lib/gateway.py")
    if scripts is None:
        raise MissingSkill("the guard skill is not installed beside land; reinstall the shared bundle with skit")
    if str(scripts) not in sys.path:
        sys.path.insert(0, str(scripts))
    from guard_lib import gateway as client

    return client
