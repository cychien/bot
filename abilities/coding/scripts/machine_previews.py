#!/usr/bin/env python3
"""Prepare this machine to boot previews, or take that away (--remove): the provisioning step in services/sprites."""
import pathlib
import subprocess
import sys

REMOTE = pathlib.Path(__file__).resolve().parents[3] / "services" / "sprites" / "remote.py"

if __name__ == "__main__":
    sys.exit(subprocess.run([sys.executable, str(REMOTE), "preview", *sys.argv[1:]]).returncode)
