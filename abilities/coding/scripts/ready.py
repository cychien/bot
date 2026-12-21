#!/usr/bin/env python3
"""Check the repository's default branch through the bot's GitHub connection."""
import json
import pathlib
import subprocess
import sys

from find_repos import label

GH = pathlib.Path(__file__).resolve().parents[1] / "gh.py"


def main(argv):
    if len(argv) != 2 or argv[0] not in ("gate", "previews"):
        return 2
    what, repo = argv
    slug = label(repo)
    if not slug:
        print("This checkout needs a GitHub origin.")
        return 1
    path = ".github/land.json" if what == "gate" else ".preview/app.json"
    result = subprocess.run([sys.executable, str(GH), "api", f"repos/{slug}/contents/{path}",
                             "-H", "Accept: application/vnd.github.raw+json"], capture_output=True, text=True)
    if result.returncode and "HTTP 404" in result.stderr:
        if what == "previews":
            return 0
        info = subprocess.run([sys.executable, str(GH), "api", f"repos/{slug}"], capture_output=True, text=True)
        if not info.returncode:
            repository = json.loads(info.stdout)
            if repository.get("private") is True and not repository.get("archived"):
                return 0
    if result.returncode and "HTTP 404" not in result.stderr:
        print(f"Could not read {path} in {slug}. Check the GitHub connection.")
        return 1
    try:
        settings = json.loads(result.stdout or "{}")
    except ValueError:
        settings = {}
    if isinstance(settings, dict):
        if what == "gate" and settings.get("version") == 1 and settings.get("mode") == "gated":
            return 0
        if what == "previews" and settings.get("version") == 2 and settings.get("targets"):
            return 0
    print(f"Check {path} on the default branch using the Coding setup guide.")
    return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
