"""Put skills in the store and link them where an agent reads elsewhere, without overwriting what skit did not install
or what the user changed. A copied skill records the hash it was installed with; a linked one points at the source."""
import hashlib
import os
import pathlib
import shutil
import time

from . import agents, state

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


INSTRUCTIONS = pathlib.Path("global") / "AGENTS.md"


def instructions():
    return agents.home() / ".agents" / "AGENTS.md"


def claude_md():
    return agents.home() / ".claude" / "CLAUDE.md"


def file_hash(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()[:16]


def place_instructions(data, root, force, report):
    """Copy the source's global AGENTS.md to ~/.agents/AGENTS.md and link Claude Code's CLAUDE.md to it, the one file
    Claude Code reads. A CLAUDE.md skit did not make is left alone, so a machine's own instructions win."""
    src, dest, link = pathlib.Path(root) / INSTRUCTIONS, instructions(), claude_md()
    record = data.get("instructions")
    if not src.is_file():
        if record:
            if same_place(link, dest) and link.is_symlink():
                link.unlink()
            if dest.is_file():
                dest.unlink()
            report.removed.append("AGENTS.md")
            data["instructions"] = None
        return
    fresh = file_hash(src)
    if dest.is_file() and record is None and file_hash(dest) != fresh and not force:
        report.conflicts.append(f"conflict: {dest} exists and skit did not install it; move it away, or rerun with --force")
        return
    if record and dest.is_file() and file_hash(dest) != record["hash"] and file_hash(dest) != fresh and not force:
        report.kept.append(f"kept {dest}: it was edited after install and changed in the source too; rerun with --force")
        return
    if force and dest.is_file() and file_hash(dest) not in (fresh, (record or {}).get("hash")):
        report.notes.append(f"backed up {dest} to {backup(dest)}")
    if not dest.is_file() or file_hash(dest) != fresh:
        _replace(dest, lambda fresh_path: shutil.copyfile(src, fresh_path))
        (report.updated if record else report.added).append("AGENTS.md")
    data["instructions"] = {"hash": fresh}
    if "claude" not in data["agents"] or same_place(link, dest):
        return
    if exists(link):
        report.notes.append(f"left {link} alone: skit did not put it there, so Claude Code reads it instead of {dest}")
        return
    _replace(link, lambda fresh_path: fresh_path.symlink_to(dest))


def remove_instructions(data):
    if same_place(claude_md(), instructions()) and claude_md().is_symlink():
        claude_md().unlink()
    if data.get("instructions") and instructions().is_file():
        instructions().unlink()
    data["instructions"] = None


def apply(data, catalog, wanted, force=False):
    """Make the installed skills exactly `wanted` and the global AGENTS.md current, or gone with nothing wanted or with
    instructions turned off, updating `data` in place."""
    report = Report()
    if wanted and data["instructions_on"]:
        place_instructions(data, catalog.root, force, report)
    else:
        remove_instructions(data)
    link = data["source"]["kind"] == "path" and data["source"].get("link")
    for name in sorted(set(data["skills"]) - wanted):
        if remove_skill(name, data["skills"][name], force, report):
            del data["skills"][name]
    for name in sorted(wanted):
        record = install_skill(catalog.skills[name], link, data["skills"].get(name), force, report)
        if record is not None:
            data["skills"][name] = record
            link_for_agents(name, data["agents"], force, report)
    return report
