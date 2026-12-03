"""`skit <command> ...`: the commands skills ship, each an executable in `skills/<bundle>/<name>/bin/`, run through skit,
so one name on the PATH reaches everything in the repository: `skit land setup` runs the land skill's CLI. An installed
copy of the skill wins over the tree skit itself runs from, because that copy is what the agents run."""
import os
import pathlib

from . import agents, state

SOURCE = pathlib.Path(__file__).resolve().parents[2]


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
    return next((p for p in sorted(SOURCE.glob(f"skills/*/*/bin/{name}")) if _runnable(p)), None)


def offered():
    """Every command name skit can run, sorted."""
    names = {p.name for p in SOURCE.glob("skills/*/*/bin/*") if _runnable(p) and not p.name.startswith(".")}
    for skill in state.load()["skills"]:
        names |= {p.name for p in (agents.store() / skill / "bin").glob("*") if _runnable(p) and not p.name.startswith(".")}
    return sorted(names)
