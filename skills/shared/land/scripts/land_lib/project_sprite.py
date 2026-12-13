"""The repository's project Sprite, where its sessions, previews, and land work run. Setup makes it with
`services/sprites/project.py` from the skills checkout that holds this land, so a gated repository needs no other step
before `/make-preview`."""
from __future__ import annotations

import os
import pathlib
import re
import subprocess
import sys
from typing import Callable, Optional

from land_lib import model
from land_lib.setup import Change

PROVISIONER = pathlib.Path("services") / "sprites" / "project.py"
ABSENT = 3


def provisioner() -> Optional[pathlib.Path]:
    """project.py beside this land in its own checkout (a linked install), else in skit's source checkout."""
    here = pathlib.Path(__file__).resolve().parents[5] / PROVISIONER
    skit = pathlib.Path(os.environ.get("SKIT_HOME") or pathlib.Path.home() / ".agents" / "skit") / "source" / PROVISIONER
    return next((path for path in (here, skit) if path.is_file()), None)


def project_name(repo: model.Repo) -> str:
    return re.sub(r"[^a-z0-9]+", "-", repo.name.lower()).strip("-")


def plan(repo: model.Repo, run: Callable[..., subprocess.CompletedProcess] = subprocess.run) -> tuple[Optional[Change], Optional[str]]:
    """The change that makes the repository's Sprite, or a note on why setup makes none."""
    script = provisioner()
    if script is None:
        return None, f"no project Sprite: this skills checkout has no {PROVISIONER}"
    name = project_name(repo)
    found = run([sys.executable, str(script), "exists", name], capture_output=True, text=True)
    if found.returncode == 0:
        return None, None
    if found.returncode != ABSENT:
        why = (found.stderr or found.stdout).strip().splitlines()
        return None, f"could not read whether project-{name} exists ({why[-1] if why else f'exit {found.returncode}'}); run setup again"
    return Change("sprite", f"create the project Sprite project-{name} holding {repo.slug}, with a bot token the gateway issues"), None


def create(repo: model.Repo, run: Callable[..., subprocess.CompletedProcess] = subprocess.run) -> bool:
    """Provision the Sprite, its output passed through; whether it finished."""
    script = provisioner()
    if script is None:
        return False
    done = run([sys.executable, str(script), "new", project_name(repo), "--repo", f"https://github.com/{repo.slug}.git"])
    return done.returncode == 0
