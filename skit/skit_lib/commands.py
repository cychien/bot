"""Commands a skill ships for people to type: each executable in `skills/<bundle>/<name>/bin/` gets a link of the same
name in skit's bin folder (`SKIT_BIN`, else `~/.local/bin`, where the `skit` launcher lives), pointing at the installed
skill, so `land setup` runs the land skill's CLI. A name skit did not link is never replaced without --force."""
import os
import pathlib

from . import agents, place


def folder():
    return pathlib.Path(os.environ.get("SKIT_BIN") or pathlib.Path.home() / ".local" / "bin")


def offered(skill_dir):
    """The command names a skill folder ships, sorted."""
    bin_dir = pathlib.Path(skill_dir) / "bin"
    if not bin_dir.is_dir():
        return []
    return sorted(p.name for p in bin_dir.iterdir() if p.is_file() and os.access(p, os.X_OK) and not p.name.startswith("."))


def _target(skill, name):
    return agents.store() / skill / "bin" / name


def sync(data, force, report):
    """Link every command the installed skills ship and unlink the ones skit linked that no installed skill ships now.
    `data["commands"]` records which skill each linked name came from."""
    wanted = {name: skill for skill in sorted(data["skills"]) for name in offered(agents.store() / skill)}
    linked = dict(data.get("commands") or {})
    for name, skill in sorted(linked.items()):
        entry = folder() / name
        if wanted.get(name) != skill:
            if entry.is_symlink() and os.readlink(entry) == str(_target(skill, name)):
                entry.unlink()
            del linked[name]
            report.notes.append(f"removed command {name}")
    for name, skill in sorted(wanted.items()):
        entry, target = folder() / name, _target(skill, name)
        if entry.is_symlink() and os.readlink(entry) == str(target):
            linked[name] = skill
            continue
        if place.exists(entry):
            if not force:
                report.conflicts.append(f"conflict: {entry} exists and skit did not install it; move it away, or rerun with --force")
                continue
            report.notes.append(f"backed up {entry} to {place.backup(entry)}")
        folder().mkdir(parents=True, exist_ok=True)
        entry.symlink_to(target)
        linked[name] = skill
        report.notes.append(f"command {name} -> {skill}")
    data["commands"] = linked
