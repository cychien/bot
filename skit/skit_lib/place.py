"""Put skills in the store and link them where an agent reads elsewhere, without overwriting what skit did not install
or what the user changed. A copied skill records the hash it was installed with; a linked one points at the source."""
import hashlib
import os
import pathlib
import shutil
import time

from . import agents, commands, state

IGNORED = {"__pycache__", ".DS_Store"}


def tree_hash(folder):
    digest = hashlib.sha256()
    folder = pathlib.Path(folder)
    for path in sorted(folder.rglob("*")):
        relative = path.relative_to(folder)
        if any(part in IGNORED for part in relative.parts) or path.suffix == ".pyc" or path.is_dir():
            continue
        digest.update(str(relative).encode() + b"\0")
        digest.update(os.readlink(path).encode() if path.is_symlink() else path.read_bytes())
        digest.update(b"\0")
    return digest.hexdigest()[:16]


def exists(path):
    return path.exists() or path.is_symlink()


def same_place(a, b):
    return exists(a) and exists(b) and os.path.realpath(a) == os.path.realpath(b)


class Report:
    def __init__(self):
        self.added, self.updated, self.removed, self.notes, self.kept, self.conflicts = [], [], [], [], [], []

    @property
    def ok(self):
        return not self.kept and not self.conflicts

    def lines(self):
        out = []
        for label, names in (("installed", self.added), ("updated", self.updated), ("removed", self.removed)):
            if names:
                out.append(f"{label} {len(names)}: {', '.join(sorted(names))}")
        out += self.notes + self.kept + self.conflicts
        return out


def backup(path):
    folder = state.home() / "backups" / time.strftime("%Y%m%d-%H%M%S")
    folder.mkdir(parents=True, exist_ok=True)
    target = folder / path.name
    shutil.move(str(path), str(target))
    return target


def _remove(path):
    if path.is_symlink() or path.is_file():
        path.unlink()
    elif path.is_dir():
        shutil.rmtree(path)


def _replace(dest, build):
    """Build the new entry beside dest, then swap it in, so a failure never leaves dest half-written."""
    dest.parent.mkdir(parents=True, exist_ok=True)
    fresh = dest.with_name(f".skit-new-{dest.name}")
    _remove(fresh)
    build(fresh)
    if exists(dest):
        old = dest.with_name(f".skit-old-{dest.name}")
        _remove(old)
        dest.rename(old)
        fresh.rename(dest)
        _remove(old)
    else:
        fresh.rename(dest)


def _copy(src):
    return lambda fresh: shutil.copytree(src, fresh, symlinks=True, ignore=shutil.ignore_patterns(*IGNORED, "*.pyc"))


def _link(target):
    return lambda fresh: fresh.symlink_to(target, target_is_directory=True)


def modified(name, record):
    dest = agents.store() / name
    return record.get("mode") == "copy" and exists(dest) and not dest.is_symlink() and tree_hash(dest) != record.get("hash")


def install_skill(skill, link, record, force, report):
    """Place one skill in the store; the record skit keeps for it, or None when it was left alone."""
    dest = agents.store() / skill.name
    if exists(dest) and record is None:
        if link and same_place(dest, skill.path):
            report.added.append(skill.name)
            return {"bundle": skill.bundle, "mode": "link"}
        if not force:
            report.conflicts.append(f"conflict: {dest} exists and skit did not install it; move it away, or rerun with --force "
                                    "to back it up and replace it")
            return None
        report.notes.append(f"backed up {dest} to {backup(dest)}")
    elif record is not None and modified(skill.name, record):
        if not force and not link and tree_hash(skill.path) == record.get("hash"):
            return record
        if not force:
            report.kept.append(f"kept {skill.name}: it was edited after install and changed in the source too; "
                               "rerun with --force to back up the edit and take the source's version")
            return record
        report.notes.append(f"backed up the edited {skill.name} to {backup(dest)}")
    if link:
        if not (dest.is_symlink() and same_place(dest, skill.path)):
            _replace(dest, _link(skill.path))
            (report.updated if record else report.added).append(skill.name)
        return {"bundle": skill.bundle, "mode": "link"}
    fresh_hash = tree_hash(skill.path)
    if record is None or record.get("mode") != "copy" or record.get("hash") != fresh_hash or not exists(dest) or dest.is_symlink():
        _replace(dest, _copy(skill.path))
        (report.updated if record else report.added).append(skill.name)
    return {"bundle": skill.bundle, "mode": "copy", "hash": fresh_hash}


def link_for_agents(name, agent_names, force, report):
    dest = agents.store() / name
    for folder in agents.linked_dirs(agent_names):
        entry = folder / name
        if same_place(entry, dest):
            continue
        if exists(entry) and not entry.is_symlink():
            if not force:
                report.conflicts.append(f"conflict: {entry} exists and skit did not install it; move it away, or rerun with --force")
                continue
            report.notes.append(f"backed up {entry} to {backup(entry)}")
        elif entry.is_symlink():
            report.notes.append(f"relinked {entry}, which pointed at {os.readlink(entry)}")
        _replace(entry, _link(dest))


def remove_skill(name, record, force, report):
    dest = agents.store() / name
    if modified(name, record) and not force:
        report.kept.append(f"kept {name}: it is no longer selected but was edited after install; rerun with --force to remove it")
        return False
    for agent in agents.AGENTS.values():
        folder = agent.own_skills()
        if folder and same_place(folder / name, dest):
            (folder / name).unlink()
    if exists(dest):
        _remove(dest)
    report.removed.append(name)
    return True


def unlink_agents(agent_names, names):
    """Remove the links skit made for agents no longer installed for."""
    for folder in agents.linked_dirs(agent_names):
        for name in names:
            if same_place(folder / name, agents.store() / name):
                (folder / name).unlink()


def apply(data, catalog, wanted, force=False):
    """Make the installed skills exactly `wanted`, updating `data` in place with what was done."""
    report = Report()
    link = data["source"]["kind"] == "path" and data["source"].get("link")
    for name in sorted(set(data["skills"]) - wanted):
        if remove_skill(name, data["skills"][name], force, report):
            del data["skills"][name]
    for name in sorted(wanted):
        record = install_skill(catalog.skills[name], link, data["skills"].get(name), force, report)
        if record is not None:
            data["skills"][name] = record
            link_for_agents(name, data["agents"], force, report)
    commands.sync(data, force, report)
    return report
