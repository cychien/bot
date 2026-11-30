"""Read-only health check of what skit installed: (problems, notes), each with the command that acts on it."""
import os
import shutil
import sys

from . import agents, hooks, place, source
from .catalog import Catalog


def launcher():
    return agents.home() / ".local" / "bin" / "skit"


def run(data):
    problems, notes = [], []
    if sys.version_info < (3, 9):
        problems.append(("python3 is older than 3.9", "install Python 3.9 or newer"))
    if not data["source"]:
        return problems + [("nothing is installed yet", "skit install <bundle or skill>")], notes
    src = data["source"]
    if src["kind"] == "git" and not shutil.which("git"):
        problems.append(("git is not installed, so skit cannot update", "install git"))
    folder = source.root(src)
    catalog = None
    if not folder.is_dir():
        problems.append((f"the source {folder} is missing", "skit install"))
    else:
        catalog = Catalog(folder)
    if launcher().is_file() and not _launcher_target_exists():
        problems.append((f"{launcher()} runs a skit that no longer exists", "rerun the install.py one-liner"))

    for name, record in sorted(data["skills"].items()):
        dest = agents.store() / name
        if not place.exists(dest):
            problems.append((f"{name} is missing from {agents.store()}", "skit install"))
            continue
        if record["mode"] == "link" and catalog and name in catalog.skills and not place.same_place(dest, catalog.skills[name].path):
            problems.append((f"{dest} does not link to the source's {name}", "skit install"))
        if place.modified(name, record):
            notes.append((f"{name} was edited after install; updates keep the edit until the source changes it too",
                          "skit install --force backs up the edit and restores the source's version"))
        for folder_for_agent in agents.linked_dirs(data["agents"]):
            entry = folder_for_agent / name
            if not place.same_place(entry, dest):
                problems.append((f"{entry} does not link to {dest}", "skit install"))

    if catalog:
        absent = sorted(catalog.resolve(data["selections"]) - set(data["skills"]))
        if absent:
            problems.append((f"selected but not installed: {', '.join(absent)}", "skit install"))
        gone = catalog.missing(data["selections"])
        if gone:
            problems.append((f"the source no longer has {', '.join(gone)}", f"skit remove {' '.join(gone)}"))

    for folder_for_agent in [agents.store(), *agents.linked_dirs(data["agents"])]:
        if folder_for_agent.is_dir():
            for entry in sorted(folder_for_agent.iterdir()):
                if entry.is_symlink() and not entry.exists():
                    problems.append((f"{entry} is a broken link", f"remove it: rm {entry}"))

    unknown = [a for a in agents.detected() if a not in data["agents"]]
    if unknown:
        notes.append((f"{', '.join(unknown)} is on this machine, and skit does not install for it",
                      " ".join(["skit install", *[f"--agent {a}" for a in [*data['agents'], *unknown]]])))
    if data["hooks"] and hooks.RUNTIME in data["skills"] and data["agents"]:
        if hooks.runtime() is None:
            problems.append(("the hook-runtime skill has no hook_runtime.py", "skit install"))
        else:
            problems += [(f"hooks: {p}", "skit install") for p in hooks.problems(data["agents"])]
    return problems, notes


def _launcher_target_exists():
    for line in launcher().read_text().splitlines():
        if line.startswith("exec "):
            parts = line.split("'")
            return len(parts) > 1 and os.path.isfile(parts[1])
    return False
