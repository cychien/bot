#!/usr/bin/env python3
"""The repositories on this machine, however they got here: every git checkout with a GitHub remote under the home
folder, at most three folders deep, printed as a JSON list of {id, label}. It changes nothing."""
import json
import os
import pathlib
import re
import subprocess
import sys

GITHUB = re.compile(r"github\.com[:/]([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+?)(?:\.git)?/?$")
SKIP = {"node_modules", ".cache", ".npm", ".local", "Library", ".Trash"}
DEPTH = 3


def checkouts(root, depth=DEPTH):
    if depth < 0:
        return
    try:
        entries = sorted(os.scandir(root), key=lambda e: e.name)
    except OSError:
        return
    if any(e.name == ".git" for e in entries):
        yield pathlib.Path(root)
        return
    for entry in entries:
        if entry.is_dir(follow_symlinks=False) and entry.name not in SKIP and not (entry.name.startswith(".") and entry.name != ".agents"):
            yield from checkouts(entry.path, depth - 1)


def label(repo):
    found = subprocess.run(["git", "-C", str(repo), "remote", "get-url", "origin"], capture_output=True, text=True)
    match = GITHUB.search(found.stdout.strip()) if found.returncode == 0 else None
    return match.group(1) if match else None


def main(argv):
    root = pathlib.Path(argv[0]) if argv else pathlib.Path.home()
    found = [{"id": str(repo), "label": name} for repo in checkouts(root) if (name := label(repo))]
    print(json.dumps(found))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
