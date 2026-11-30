#!/usr/bin/env python3
"""Find the places in a skill that hand control to the user without saying what an autonomous run does instead.

usage:
  unattended.py <skill folder> ... [--root <folder of skills>]

An autonomous run (the autorun skill) has no user to answer, so every step that asks, waits for, or stops for the user
must also say what happens unattended, in the same paragraph, list item, or table row. Reads SKILL.md and references/.
Prints one line per unit that asks without an autonomous branch; exits 1 when there is any.
"""
import argparse
import pathlib
import re
import sys

GATE = re.compile(
    r"\bask (?:the |them |a question of the )?(?:user|person|author)\b"
    r"|\b(?:confirm|agree|settle|check)\b[^.;]{0,60}\bwith the (?:user|person|author)\b"
    r"|\bwait(?:s|ing)? (?:for|on|until) (?:the |their )?(?:user|person|author)\b"
    r"|\bstop and (?:ask|tell)\b|\b(?:tell|ask|show) (?:the |them )?(?:user|person)\b[^.]{0,80}\b(?:and|then) stop\b|\bstop until\b"
    r"|\breply with (?:the|a|your) question\b|\bwait for (?:the |their )?(?:answer|reply|approval)\b"
    r"|\blet the (?:user|person) (?:pick|choose|decide)\b"
    r"|\buntil the (?:user|person) (?:answers|approves|replies|decides|confirms|agrees|is happy|says)\b"
    r"|\bwalk the user through\b"
    r"|\b(?:goes|go|take it|takes it|hand it|hands it) to the user\b"
    r"|^\s*then ask\b",
    re.IGNORECASE | re.MULTILINE,
)
BRANCH = re.compile(r"\bautonomous\b|\bautorun\b|\bunattended\b|--backlog\b", re.IGNORECASE)
NEGATION = re.compile(r"(?:\b(?:not|never|no|nor|without)\b|n't)([^.;:]{0,40})$", re.IGNORECASE)
LIST_TAIL = re.compile(r",\s*(?:or|and)\s*$")
FENCE = re.compile(r"^```.*?^```", re.MULTILINE | re.DOTALL)
FRONTMATTER = re.compile(r"\A---\n.*?\n---\n", re.DOTALL)
CONTRACT = {"autorun"}  # defines what an autonomous run hands to the user, so its hand-offs are the branch itself
UNIT_START = re.compile(r"^\s*(?:[-*]|\d+\.|\|)\s")


def negated(before):
    """Whether a negation governs the words that follow: "never ask the user", "Never print, copy, or ask the user", but
    not the condition in "if it is not installed, stop and tell the user"."""
    found = NEGATION.search(before)
    return bool(found) and ("," not in found.group(1) or bool(LIST_TAIL.search(found.group(1))))


def units(text):
    """(line number, text) of each paragraph, list item, and table row, with fenced code blocks left out."""
    blank = lambda m: "\n" * m.group(0).count("\n")  # noqa: E731
    text = FENCE.sub(blank, FRONTMATTER.sub(blank, text))
    found, start, lines = [], None, []
    for number, line in enumerate(text.splitlines(), 1):
        if not line.strip() or UNIT_START.match(line) or line.lstrip().startswith("#"):
            if lines:
                found.append((start, " ".join(lines)))
            start, lines = (number, [line.strip()]) if line.strip() and not line.lstrip().startswith("#") else (None, [])
            continue
        if start is None:
            start = number
        lines.append(line.strip())
    if lines:
        found.append((start, " ".join(lines)))
    return found


def problems(folder):
    folder = pathlib.Path(folder)
    if folder.name in CONTRACT:
        return
    files = [folder / "SKILL.md", *sorted((folder / "references").rglob("*.md"))]
    for path in files:
        if not path.is_file():
            continue
        for line, unit in units(path.read_text()):
            hit = next((m for m in GATE.finditer(unit) if not negated(unit[:m.start()])), None)
            if hit and not BRANCH.search(unit):
                yield (f"{path}:{line}: \"{hit.group(0).strip()}\" hands control to the user with no autonomous branch; "
                       "say in the same paragraph or item what an autonomous run does instead")


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("skills", nargs="*", type=pathlib.Path)
    parser.add_argument("--root", type=pathlib.Path, help="check every skill folder below this one")
    args = parser.parse_args()
    folders = list(args.skills)
    if args.root:
        folders += sorted(p.parent for p in args.root.rglob("SKILL.md"))
    if not folders:
        parser.error("name a skill folder or --root")
    found = [p for folder in folders for p in problems(folder)]
    print("\n".join(found) if found else f"{len(folders)} skill(s): every hand-off to the user has an autonomous branch")
    return 1 if found else 0


if __name__ == "__main__":
    sys.exit(main())
