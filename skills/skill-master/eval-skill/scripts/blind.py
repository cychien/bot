#!/usr/bin/env python3
"""Pool salvo runs from one or more arms into a blinded packet for a judge, and audit which skill copies each run read.

usage:
  blind.py pack --packet <dir> --key <file> --skill <name> [--skill <name> ...] <arm>=<salvo out dir> ...
  blind.py audit --key <file> [--unblind]

Every successful run gets a shuffled label (A, B, ...) shared across arms, so the
judge cannot tell runs, models, or arms apart. Each label holds result.md, the
workspace changes, and a transcript.md with model identifiers removed. The key that
maps labels back to arm and model goes to --key, which must stay out of the packet.
Failed runs are left out of the packet and listed in the key as dropouts.
It refuses arms that are still running, and arms whose projects differ anywhere
outside the folders of the skills under test, since then the arms test more than those skills.

The key also records, per label and skill under test, every file the run read from a copy
of that skill (its own arm's, the other arm's, a user-level install, or elsewhere) and
whether it loaded the skill at all, and where the run made one kind of call four or more turns
in a row (chains.py). The packet never holds this. `audit` prints it as one row per label and
skill; without --unblind it leaves out arm and model, so it is safe before the key is opened.
"""
import argparse
import json
import os
import random
import re
import shutil
import string
import subprocess
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import chains  # noqa: E402


def fenced(text, lang=""):
    longest = max((len(m) for m in re.findall(r"`+", text)), default=0)
    fence = "`" * max(3, longest + 1)
    return f"{fence}{lang}\n{text.rstrip()}\n{fence}"


def tool_result_text(content):
    if isinstance(content, list):
        return "\n".join(c.get("text", "") if c.get("type") == "text" else f"[{c.get('type')}]" for c in content)
    return content if isinstance(content, str) else json.dumps(content, indent=2)


def claude_blocks(events):
    for e in events:
        if e.get("type") not in ("assistant", "user"):
            continue
        scope = " (subagent)" if e.get("parent_tool_use_id") else ""
        for c in e.get("message", {}).get("content", []):
            if not isinstance(c, dict):
                continue
            kind = c.get("type")
            if kind == "text" and c.get("text", "").strip():
                yield f"### Assistant{scope}\n\n{c['text'].strip()}"
            elif kind == "thinking" and (c.get("thinking") or "").strip():
                yield f"### Thinking{scope}\n\n{c['thinking'].strip()}"
            elif kind == "tool_use":
                yield f"### Tool call{scope}: {c.get('name')}\n\n" + fenced(json.dumps(c.get("input"), indent=2, ensure_ascii=False), "json")
            elif kind == "tool_result":
                label = "Tool error" if c.get("is_error") else "Tool result"
                yield f"### {label}{scope}\n\n" + fenced(tool_result_text(c.get("content")))


def codex_blocks(events):
    for e in events:
        if e.get("type") in ("error", "turn.failed"):
            yield "### Error\n\n" + fenced(json.dumps(e, indent=2, ensure_ascii=False), "json")
        if e.get("type") != "item.completed":
            continue
        item = e["item"]
        kind = item.get("type")
        if kind == "agent_message":
            yield f"### Assistant\n\n{item.get('text', '').strip()}"
        elif kind == "reasoning" and item.get("text", "").strip():
            yield f"### Thinking\n\n{item['text'].strip()}"
        elif kind == "command_execution":
            yield "### Tool call: shell\n\n" + fenced(item.get("command", ""), "sh")
            label = "Tool result" if item.get("exit_code") == 0 else f"Tool error (exit {item.get('exit_code')})"
            yield f"### {label}\n\n" + fenced(item.get("aggregated_output", ""))
        elif kind == "file_change":
            yield "### File changes\n\n" + "\n".join(f"- {c.get('kind')}: {c.get('path')}" for c in item.get("changes", []))
        else:
            fields = {k: v for k, v in item.items() if k not in ("id", "type")}
            yield f"### {kind}\n\n" + fenced(json.dumps(fields, indent=2, ensure_ascii=False), "json")


def read_events(path):
    events = []
    with open(path, errors="ignore") as f:
        for line in f:
            try:
                events.append(json.loads(line))
            except json.JSONDecodeError:
                pass
    return events


def scrub(text, run):
    """Replace everything that ties a run to its model or arm, longest first so paths stay whole."""
    workspaces = {run.get("workspace_root"), run.get("checkout"), run.get("work")} - {None}
    for path in sorted(workspaces | {os.path.realpath(p) for p in workspaces}, key=len, reverse=True):
        text = text.replace(path, "[workspace]")
    for needle in sorted({run["model"], run["spec"], run["label"], run["dir"]}, key=len, reverse=True):
        text = text.replace(needle, "[redacted]")
    return text


def write_label(run, dest):
    os.makedirs(dest)
    events = read_events(run["transcript"])
    blocks = claude_blocks(events) if run["agent"] == "claude" else codex_blocks(events)
    with open(os.path.join(dest, "transcript.md"), "w") as f:
        f.write(scrub("# Transcript\n" + "".join(f"\n{b}\n" for b in blocks), run))
    with open(run["result"], errors="ignore") as src, open(os.path.join(dest, "result.md"), "w") as f:
        f.write(scrub(src.read(), run))
    if run.get("patch"):
        with open(run["patch"], errors="ignore") as src, open(os.path.join(dest, "changes.patch"), "w") as f:
            # Blob hashes on index lines differ per arm whenever a touched file differs.
            f.write(re.sub(r"(?m)^index [0-9a-f]+\.\.[0-9a-f]+.*\n", "", src.read()))
    elif run.get("changed_files"):
        shutil.copytree(run["work"], os.path.join(dest, "files"), symlinks=True)


SKILL_BASE = re.compile(r"Base directory for this skill: (\S+)")
SKILL_FILE = r"(SKILL\.md|(?:references|scripts|assets|agents)/[^\s'\"`;|&<>()]+)"
CD_THEN = re.compile(r"\bcd\s+['\"]?([^\s'\"`;|&<>()]+)['\"]?\s*(?:&&|;|\n)(.*)", re.DOTALL)
RELATIVE_FILE = re.compile(r"(?<![\w./-])" + SKILL_FILE)


def in_copy(name):
    return re.compile(r"(?<![^\s'\"`;|&<>()=])((?:[^\s'\"`;|&<>()=]*/)?" + re.escape(name) + r")/" + SKILL_FILE)


def shell_reads(command, name):
    """Skill files a shell command names, by a path through a copy of the skill or relative to a `cd` into one."""
    paths = [f"{root}/{file}" for root, file in in_copy(name).findall(command)]
    for folder, rest in CD_THEN.findall(command):
        if os.path.basename(folder.rstrip("/")) == name:
            paths += [f"{folder.rstrip('/')}/{file}" for file in RELATIVE_FILE.findall(rest)]
    return [{"via": "shell", "path": path} for path in paths]


def skill_reads(events, agent, name, prompt=""):
    """Each load of `name` (a Skill call, or the prompt opening with its slash command) and each successful read of a
    file in any copy of that skill, in order."""
    reads = []
    if agent == "codex":
        for e in events:
            item = e.get("item") or {}
            if e.get("type") == "item.completed" and item.get("type") == "command_execution" and item.get("exit_code") == 0:
                reads += shell_reads(item.get("command", ""), name)
        return reads
    by_slash = re.match(rf"\s*/{re.escape(name)}(?:\s|$)", prompt)
    calls = {}
    for e in events:
        if by_slash and e.get("type") == "system" and e.get("subtype") == "init" and name in (e.get("slash_commands") or []):
            reads.append({"via": "slash", "path": None})
        content = (e.get("message") or {}).get("content")
        for c in content if isinstance(content, list) else [{"type": "text", "text": content or ""}]:
            if not isinstance(c, dict):
                continue
            if c.get("type") == "tool_use":
                calls[c.get("id")] = c
            elif c.get("type") == "text" and e.get("type") == "user":
                for base in SKILL_BASE.findall(c.get("text", "")):
                    pending = [r for r in reads if r["via"] == "skill" and r["path"] is None]
                    if pending and os.path.basename(base) == name:
                        pending[-1]["path"] = f"{base}/SKILL.md"
            elif c.get("type") == "tool_result" and not c.get("is_error") and c.get("tool_use_id") in calls:
                call = calls.pop(c["tool_use_id"])
                tool, args = call.get("name"), call.get("input") or {}
                if tool == "Skill" and str(args.get("skill", "")).split(":")[-1] == name:
                    reads.append({"via": "skill", "path": None})
                elif tool == "Read":
                    reads += [{"via": "read", "path": f"{root}/{file}"} for root, file in in_copy(name).findall(str(args.get("file_path", "")))]
                elif tool == "Bash":
                    reads += shell_reads(str(args.get("command", "")), name)
    return reads


def under(path, roots):
    return any(p == r or p.startswith(r.rstrip("/") + "/") for p in (path, os.path.realpath(path)) for r in roots)


def with_real(paths):
    paths = {p for p in paths if p}
    return paths | {os.path.realpath(p) for p in paths}


def copy_of(path, run, arm_places, user_level):
    """Whose copy of the skill a read path is: own, other arm, user level, or elsewhere."""
    if path is None:
        installed = any(os.path.isfile(os.path.join(p, "SKILL.md")) for p in user_level)
        return "own" if run.get("user_skills_hidden") or not installed else "unresolved"
    path = os.path.normpath(os.path.join(run["work"], os.path.expanduser(path)))
    if under(path, with_real([run.get("workspace_root"), run.get("checkout"), run.get("work")])):
        return "own"
    for arm, places in arm_places.items():
        if arm != run["arm"] and under(path, places):
            return "other arm"
    if under(path, arm_places[run["arm"]]):
        return "own"
    if under(path, user_level):
        return "user level"
    return "elsewhere"


def audit_skills(run, skills, arm_places, user_levels):
    events = read_events(run["transcript"])
    task = os.path.join(os.path.dirname(run["dir"]), "task.md")
    prompt = open(task).read() if os.path.exists(task) else ""
    audit = {}
    for name in skills:
        reads = []
        for r in skill_reads(events, run["agent"], name, prompt):
            file = "SKILL.md" if r["path"] is None else r["path"].rsplit(f"/{name}/", 1)[-1]
            reads.append({**r, "file": file, "copy": copy_of(r["path"], run, arm_places, user_levels[name])})
        audit[name] = {"loaded": any(r["file"] == "SKILL.md" for r in reads), "reads": reads}
    return audit


def arm_places(manifest):
    return with_real([manifest.get("source"), manifest.get("repo")]
                     + [p for r in manifest["runs"] for p in (r.get("workspace_root"), r.get("checkout"), r.get("work"))])


def user_level_places(manifests, name):
    codex_home = os.environ.get("CODEX_HOME", os.path.expanduser("~/.codex"))
    roots = [os.path.expanduser("~/.claude/skills"), os.path.expanduser("~/.agents/skills"), os.path.join(codex_home, "skills")]
    return with_real([os.path.join(root, name) for root in roots] + [m.get("shadow_root") for m in manifests])


def project_files(manifest, skills):
    """Path -> blob of the arm's starting project, minus the skills under test."""
    if not manifest.get("repo"):
        return None
    listing = subprocess.run(["git", "-C", manifest["repo"], "ls-tree", "-r", manifest["base_tree"]],
                             capture_output=True, text=True, check=True).stdout
    skill_dirs = tuple(f"{root}/skills/{skill}" for root in (".agents", ".claude") for skill in skills)
    files = {}
    for line in listing.splitlines():
        meta, path = line.split("\t", 1)
        if not any(path == d or path.startswith(d + "/") for d in skill_dirs):
            files[path] = meta.split()[2]
    return files


def pack(args):
    packet, key_path = os.path.abspath(args.packet), os.path.abspath(args.key)
    if os.path.commonpath([packet, key_path]) == packet:
        sys.exit("--key must live outside --packet, or the judge can unblind itself")
    if os.path.exists(packet):
        sys.exit(f"{packet} already exists")

    runs, dropouts, projects, manifests = [], [], {}, {}
    for arm_spec in args.arms:
        arm, _, out = arm_spec.partition("=")
        with open(os.path.join(out, "salvo.json")) as f:
            manifest = json.load(f)
        if manifest.get("status") != "done":
            sys.exit(f"arm '{arm}' has not finished; wait until {out}/salvo.json says \"status\": \"done\"")
        manifests[arm] = manifest
        projects[arm] = project_files(manifest, args.skill)
        for run in manifest["runs"]:
            (runs if run.get("ok") else dropouts).append({"arm": arm, "user_skills_hidden": bool(manifest.get("shadow_home")), **run})
    empty = [a.partition("=")[0] for a in args.arms if not any(r["arm"] == a.partition("=")[0] for r in runs)]
    if empty:
        reasons = sorted({r.get("error") or "unknown" for r in dropouts})
        sys.exit(f"no successful runs in arm(s) {empty}; nothing to compare. Errors: {reasons}")
    first_arm, first = next(iter(projects.items()))
    for arm, files in projects.items():
        if files != first:
            differing = sorted(p for p in set(files or {}) | set(first or {}) if (files or {}).get(p) != (first or {}).get(p))
            sys.exit(f"arms '{first_arm}' and '{arm}' differ outside the skills under test: {differing[:10]}")
    if len(runs) > len(string.ascii_uppercase):
        sys.exit(f"{len(runs)} runs exceed the {len(string.ascii_uppercase)} labels A-Z; split them across packets")
    random.SystemRandom().shuffle(runs)

    places = {arm: arm_places(manifest) for arm, manifest in manifests.items()}
    user_levels = {name: user_level_places(manifests.values(), name) for name in args.skill}
    os.makedirs(packet)
    key = {"labels": {}, "dropouts": [{"arm": r["arm"], "spec": r["spec"], "error": r.get("error")} for r in dropouts]}
    for letter, run in zip(string.ascii_uppercase, runs):
        write_label(run, os.path.join(packet, letter))
        key["labels"][letter] = {"arm": run["arm"], "spec": run["spec"], "run_dir": run["dir"],
                                 "skills": audit_skills(run, args.skill, places, user_levels),
                                 "repeats": [{k: r[k] for k in ("scope", "kind", "turns", "calls", "first_turn")}
                                             for events in [read_events(run["transcript"])]
                                             for r in chains.runs(chains.turns_of(events)) + chains.relays(events)]}
    os.makedirs(os.path.dirname(key_path), exist_ok=True)
    with open(key_path, "w") as f:
        json.dump(key, f, indent=2)
    print(json.dumps({"packet": packet, "labels": sorted(key["labels"]), "dropouts": len(dropouts)}))


def audit(args):
    with open(args.key) as f:
        key = json.load(f)
    head = ["label", *(["arm", "model"] if args.unblind else []), "skill", "loaded", "contaminated", "repeats", "skill files read, by copy"]
    rows = []
    for letter, entry in sorted(key["labels"].items()):
        if "skills" not in entry:
            sys.exit(f"{args.key} records no skill reads; build it again with `blind.py pack`")
        for name, found in entry["skills"].items():
            by_copy = {}
            for r in found["reads"]:
                files = by_copy.setdefault(r["copy"], [])
                if r["file"] not in files:
                    files.append(r["file"])
            contaminated = sorted({"other arm", "user level"} & set(by_copy))
            repeats = entry.get("repeats") or []
            repeated = ", ".join(f"{r['turns']}x {r['kind']}" for r in repeats[:3]) + (", ..." if len(repeats) > 3 else "")
            rows.append([letter, *([entry["arm"], entry["spec"]] if args.unblind else []), name,
                         "yes" if found["loaded"] else "no", ", ".join(contaminated) or "no", repeated or "-",
                         "; ".join(f"{copy}: {', '.join(files)}" for copy, files in by_copy.items()) or "-"])
    widths = [max(len(str(r[i])) for r in [head, *rows]) for i in range(len(head) - 1)]
    for row in [head, *rows]:
        print("  ".join(str(cell).ljust(w) for cell, w in zip(row, widths)) + "  " + row[-1])
    if args.unblind:
        for d in key["dropouts"]:
            print(f"dropout: {d['arm']} {d['spec']}: {d.get('error')}")


def main():
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="cmd", required=True)
    p_pack = sub.add_parser("pack", help="pool the arms' runs into a blinded packet and write the key")
    p_pack.add_argument("--packet", required=True)
    p_pack.add_argument("--key", required=True)
    p_pack.add_argument("--skill", required=True, action="append", help="name of a skill under test; repeat for skills tested together")
    p_pack.add_argument("arms", nargs="+", help="<arm>=<salvo out dir>")
    p_audit = sub.add_parser("audit", help="print which skill copies each label read and whether it loaded the skill")
    p_audit.add_argument("--key", required=True)
    p_audit.add_argument("--unblind", action="store_true", help="also show each label's arm and model, and the dropouts")
    args = parser.parse_args()
    pack(args) if args.cmd == "pack" else audit(args)


if __name__ == "__main__":
    main()
