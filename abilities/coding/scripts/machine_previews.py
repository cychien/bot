#!/usr/bin/env python3
"""Prepare this machine to boot previews, or take that away (--remove): the provisioning step in services/sprites."""
import pathlib
import subprocess
import sys

REMOTE = pathlib.Path(__file__).resolve().parents[3] / "services" / "sprites" / "remote.py"

if __name__ == "__main__":
    if sys.argv[1:] == ["--remove"]:
        cleanup = REMOTE.parents[1] / "box" / "src" / "preview" / "cleanup.ts"
        sys.exit(subprocess.run(["node", str(cleanup), "--remove"]).returncode)
    sys.exit(subprocess.run([sys.executable, str(REMOTE), "preview"]).returncode)
