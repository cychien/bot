"""Everything land borrows from the skills installed beside it, in one place.

Land sits in the `shared` bundle with guard and sentinel, which every install has, so each of these is present whenever
land is. Each accessor imports lazily, the way `guard_lib/autonomy.py` reaches autorun, so a caller that needs none of
them pays for none.

| accessor            | from                          | used for                                                   |
|---------------------|-------------------------------|------------------------------------------------------------|
| `gateway()`         | guard_lib.gateway             | the gateway client, so land carries no copy of it          |
| `pr_rules()`        | guard_lib.pr                  | the PR title and body rules `next` applies before it opens |
| `shell()`           | guard_lib.shell               | the shell parser the hook reads a tool call's argv with    |
| `words()`           | autorun_lib.policy            | the user's own words: no quotes, code, or pasted blocks    |
| `autonomous()`      | autorun_lib.store             | the autonomous run a session belongs to, and its role      |
| `sentinel_script()` | sentinel/scripts/sentinel.py  | the command `next` prints for the agent to wait on         |
| `sentinel_alive()`  | sentinel_lib.records          | whether this session's `land-<pr>` sentinel still runs     |
| `make_preview()`    | make-preview/scripts/install  | the proved preview branch and its secrets, for setup; None |
|                     |                               | when it is not installed beside land, or is older than it  |
"""
from __future__ import annotations

import importlib.util
import os
import pathlib
import sys
import types
from typing import TYPE_CHECKING, Optional

if TYPE_CHECKING:
    from . import model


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


def _on_path(skill: str, marker: str) -> pathlib.Path:
    scripts = scripts_of(skill, marker)
    if scripts is None:
        raise MissingSkill(f"the {skill} skill is not installed beside land; reinstall the shared bundle with skit")
    if str(scripts) not in sys.path:
        sys.path.insert(0, str(scripts))
    return scripts


def gateway() -> types.ModuleType:
    _on_path("guard", "guard_lib/gateway.py")
    from guard_lib import gateway as client

    return client


def pr_rules() -> types.ModuleType:
    _on_path("guard", "guard_lib/pr.py")
    from guard_lib import pr

    return pr


def shell() -> types.ModuleType:
    _on_path("guard", "guard_lib/shell.py")
    from guard_lib import shell as parser

    return parser


def words() -> types.ModuleType:
    _on_path("autorun", "autorun_lib/policy.py")
    from autorun_lib import policy

    return policy


def autonomous(agent: str, session: str) -> tuple[Optional[str], Optional[str]]:
    """(run id, role) of the active autonomous run this session belongs to, else (None, None). Only file reads: autorun's
    own rules ran first on this event and bound the session, so no process scan is needed here."""
    if scripts_of("autorun", "autorun_lib/store.py") is None:
        return None, None
    _on_path("autorun", "autorun_lib/store.py")
    from autorun_lib import store

    run, role = store.lookup(agent, session)
    if run:
        return run.id, role
    explicit = os.environ.get("AUTORUN_RUN")
    if explicit and store.Run(explicit).active:
        return explicit, "delegate"
    return None, None


def sentinel_script() -> pathlib.Path:
    return _on_path("sentinel", "sentinel.py") / "sentinel.py"


def sentinel_label(pr: model.PRRef) -> str:
    return f"land-{pr.repo.owner}-{pr.repo.name}-{pr.number}"


def sentinel_alive(agent: str, session: str, pr: model.PRRef) -> bool:
    """Whether the sentinel labelled `sentinel_label(pr)` runs for this session, read from sentinel's own record. False
    when the process table cannot be read: an unproven watch is no watch."""
    _on_path("sentinel", "sentinel_lib/records.py")
    from sentinel_lib import procs, records

    try:
        return records.alive(f"{agent}:{session}", sentinel_label(pr)) is not None
    except procs.Unseen:
        return False


def make_preview() -> Optional[types.ModuleType]:
    scripts = scripts_of("make-preview", "install.py") or scripts_of("../eng/make-preview", "install.py")
    if scripts is None:
        return None
    name = "make_preview_install"
    if name not in sys.modules:
        spec = importlib.util.spec_from_file_location(name, scripts / "install.py")
        module = importlib.util.module_from_spec(spec)
        sys.modules[name] = module
        spec.loader.exec_module(module)
    module = sys.modules[name]
    return module if all(hasattr(module, f) for f in MAKE_PREVIEW_API) else None


MAKE_PREVIEW_API = ("proved_branch", "proof_exists", "owner_needs", "secret_value", "token_ready", "test_values_problem",
                    "new_test_values_problem", "generated")
