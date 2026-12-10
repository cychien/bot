"""`land.py preview`: whether a repository has previews, read from GitHub and the owner's checkout, and what the
owner's `preview enable` asks before it starts.

Setup puts the gate on; previews are this command's. `preview enable` installs a branch `make-preview prove` passed on,
starting an agent that makes one when none waits, through setup's machinery with the gate already current.
"""
from __future__ import annotations

import dataclasses
import hashlib
import json
import pathlib
import re
import subprocess
from typing import Callable, Optional

from . import policy, setup, setup_previews

KEY_NAME = re.compile(r"[A-Z][A-Z0-9_]{0,63}")
CONTROL = ".preview/control"
APP = ".preview/app.json"


@dataclasses.dataclass(frozen=True)
class State:
    on: bool                                   # land-preview.yml is on the default branch
    required: bool                             # an active ruleset requires preview/boot
    secrets: Optional[frozenset[str]]          # the Actions secrets' names, None when GitHub would not list them
    keys: tuple[str, ...]                      # the runtime test keys the default branch's repository.json declares
    switched_off: tuple[tuple[str, str], ...]  # (target, variable) app.json switches off
    stale: tuple[str, ...]                     # vendored files the default branch holds older than this make-preview
    waiting: Optional[str] = None              # a proved branch not on the default branch yet
    waiting_problem: Optional[str] = None      # why that branch cannot be installed as it is


def _blob_sha(data: bytes) -> str:
    return hashlib.sha1(b"blob %d\0" % len(data) + data).hexdigest()


def json_object(text: Optional[str]) -> dict:
    try:
        data = json.loads(text or "")
    except ValueError:
        return {}
    return data if isinstance(data, dict) else {}


def declared_keys(gh: setup.Gh, found: setup.Found) -> tuple[str, ...]:
    keys = json_object(gh.text(found.repo, f"{CONTROL}/repository.json", found.default_branch)).get("runtime_test_keys") or []
    return tuple(sorted(k for k in keys if isinstance(k, str)))


def switched_off(app_text: Optional[str]) -> tuple[tuple[str, str], ...]:
    off = []
    for target in json_object(app_text).get("targets") or ():
        if not isinstance(target, dict):
            continue
        for name, value in (target.get("environment") or {}).items():
            if isinstance(value, dict) and value.get("off") is True:
                off.append((str(target.get("name")), str(name)))
    return tuple(off)


def stale(found: setup.Found, make_preview) -> tuple[str, ...]:
    """The files make-preview vendors that the default branch holds and holds differently from this skill's copy."""
    if make_preview is None:
        return ()
    held = {path: sha for path, _, sha in found.tree}
    return tuple(sorted(rel for rel, data in make_preview.generated().items() if rel in held and held[rel] != _blob_sha(data)))


def waiting(root: Optional[pathlib.Path], found: setup.Found, make_preview) -> tuple[Optional[str], Optional[str]]:
    """(the proved branch whose changes the default branch lacks, why it cannot be installed as it is), from the
    owner's checkout with the default branch fetched."""
    if root is None or make_preview is None:
        return None, None
    proved = make_preview.proved_branch(root)
    if proved is None:
        return None, None
    try:
        setup_previews.fetch(root, found.default_branch)
        _, entries = setup_previews.carried(root, found.default_branch, found.head, proved.name, proved.commit)
    except setup_previews.GitError as e:
        return proved.name, str(e)
    return (proved.name, None) if entries else (None, None)


def read(gh: setup.Gh, found: setup.Found, make_preview, root: Optional[pathlib.Path]) -> State:
    required = setup.boot_required(found)
    on = setup.preview_workflow_present(found)
    branch, problem = waiting(root, found, make_preview)
    return State(on=on, required=required, secrets=found.secrets, keys=declared_keys(gh, found) if on else (),
                 switched_off=switched_off(gh.text(found.repo, APP, found.default_branch)) if on else (),
                 stale=stale(found, make_preview) if on else (), waiting=branch, waiting_problem=problem)


def render(state: State, found: setup.Found, cli: str = "skit land") -> str:
    lines = [f"Previews on {found.repo.slug}: {'on' if state.on else 'off'}"]
    if state.on:
        lines.append(f"  - {policy.PREVIEW_CHECK}: {'required' if state.required else 'not required; `' + cli + ' setup` requires it'}")
        lines.append(f"  - PREVIEW_FLY_TOKEN: {_held(state, 'PREVIEW_FLY_TOKEN')}")
        if state.keys:
            lines.append(f"  - PREVIEW_TEST_VALUES, for {', '.join(state.keys)}: {_held(state, 'PREVIEW_TEST_VALUES')}; "
                         f"`{cli} preview keys` sets them")
        if state.switched_off:
            lines.append("  - switched off in the preview: " + ", ".join(f"{var} ({target})" for target, var in state.switched_off))
            lines.append(f"    To give one a test-mode value instead: `{cli} preview update --key <VARIABLE>`")
        if state.stale:
            lines.append(f"  - older than this make-preview on {found.default_branch}: {', '.join(state.stale)}; "
                         f"`{cli} preview update` brings them current")
    if state.waiting:
        lines.append(f"  - {state.waiting} is proved and not installed: "
                     + (state.waiting_problem if state.waiting_problem else f"`{cli} preview {'update' if state.on else 'enable'}` installs it"))
    elif not state.on:
        lines.append(f"  `{cli} preview enable` starts an agent that prepares and proves them, then installs them.")
    return "\n".join(lines)


def _held(state: State, name: str) -> str:
    if state.secrets is None:
        return "unknown (GitHub would not list the secrets)"
    return "stored" if name in state.secrets else "missing"


def fly_orgs(run: Callable = subprocess.run, flyctl: str = "flyctl") -> dict[str, str]:
    """The Fly organizations flyctl's login can see, slug -> name; {} when it cannot say."""
    try:
        done = run([flyctl, "orgs", "list", "--json"], capture_output=True, text=True, timeout=60)
    except (OSError, subprocess.TimeoutExpired):
        return {}
    data = json_object(done.stdout) if done.returncode == 0 else {}
    return {str(k): str(v) for k, v in data.items()}


def preview_org(orgs: dict[str, str]) -> Optional[str]:
    """The one organization whose slug or name says preview, the skill's convention for the previews' organization."""
    found = [slug for slug, name in orgs.items() if "preview" in slug.lower() or "preview" in name.lower()]
    return found[0] if len(found) == 1 else None


def ask_values(names: tuple[str, ...], secret_input: Callable[[str], str]) -> dict[str, str]:
    """A value for each key, entered hidden; an empty answer leaves that key out."""
    values = {}
    for name in names:
        value = secret_input(f"  {name} (test mode; hidden, Enter to leave it out): ").strip()
        if value:
            values[name] = value
    return values
