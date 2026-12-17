#!/usr/bin/env python3
"""Whether a repository is set up for one of Coding's steps, read from its default branch on GitHub as it is now:

  ready.py gate <repo>       land's merge gate (.github/land.json)
  ready.py previews <repo>   previews (.preview/app.json, version 2)

Exits 0 when it is, 1 with the reason when it is not."""
import json
import subprocess
import sys


def default_file(repo, path):
    subprocess.run(["git", "-C", repo, "fetch", "--quiet", "origin"], capture_output=True)
    head = subprocess.run(["git", "-C", repo, "symbolic-ref", "--short", "refs/remotes/origin/HEAD"], capture_output=True, text=True)
    branch = head.stdout.strip() or "origin/main"
    shown = subprocess.run(["git", "-C", repo, "show", f"{branch}:{path}"], capture_output=True, text=True)
    return shown.stdout if shown.returncode == 0 else None


def main(argv):
    if len(argv) != 2 or argv[0] not in ("gate", "previews"):
        print(__doc__, file=sys.stderr)
        return 2
    what, repo = argv
    if what == "gate":
        if default_file(repo, ".github/land.json") is None:
            print("Its default branch has no .github/land.json yet: the land-setup skill sets it up.")
            return 1
        return 0
    text = default_file(repo, ".preview/app.json")
    try:
        version = json.loads(text).get("version") if text else None
    except ValueError:
        version = None
    if version != 2:
        print("Its default branch has no .preview/app.json version 2 yet: the make-preview skill sets it up.")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
