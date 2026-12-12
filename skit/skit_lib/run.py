"""`skit <command> ...`: the commands skills ship, each an executable in `skills/<bundle>/<name>/bin/`, run through skit,
so one name on the PATH reaches everything in the repository: `skit land setup` runs the land skill's CLI. An installed
copy of the skill wins over the tree skit itself runs from, because that copy is what the agents run.

A service ships commands the same way, in `services/<name>/bin/`: `skit preview up` runs the box's preview runtime. Those
are never installed as a copy, so they run from skit's own checkout and reach their service by a relative path; a skill's
command of the same name wins."""
import os
import pathlib

from . import agents, state

SOURCE = pathlib.Path(__file__).resolve().parents[2]
SHIPPED = ("skills/*/*/bin", "services/*/bin")


def _runnable(path):
    return path.is_file() and os.access(path, os.X_OK)


def find(name):
    """The executable `name` resolves to, or None."""
    if not name or "/" in name or name.startswith("."):
        return None
    for skill in sorted(state.load()["skills"]):
        path = agents.store() / skill / "bin" / name
        if _runnable(path):
            return path
    return next((p for pattern in SHIPPED for p in sorted(SOURCE.glob(f"{pattern}/{name}")) if _runnable(p)), None)


def offered():
    """Every command name skit can run, sorted."""
    names = {p.name for pattern in SHIPPED for p in SOURCE.glob(f"{pattern}/*") if _runnable(p) and not p.name.startswith(".")}
    for skill in state.load()["skills"]:
        names |= {p.name for p in (agents.store() / skill / "bin").glob("*") if _runnable(p) and not p.name.startswith(".")}
    return sorted(names)
