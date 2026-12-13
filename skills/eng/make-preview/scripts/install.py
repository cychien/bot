#!/usr/bin/env python3
"""The owner's side of a repository's previews, which boot on the project's Sprite from `.preview/app.json` version 2.

  status              what the repository lacks, in order; nothing once its previews are set up and current
  write               migrate Fly previews away, scaffold or convert .preview/app.json, write the AGENTS.md rule
  keys                copy .env.preview's test values to this Sprite, for the keys .preview/app.json names
  prove               boot the staged tree as a throwaway preview on this Sprite, photograph it, take it down

The proved branch reaches GitHub through land: `land next` opens its pull request as the bot, after the owner's own push
when the branch deletes a workflow this skill once vendored, which the bot may not push. Once `.preview/app.json` version
2 is on the default branch, previews are on.
"""
from __future__ import annotations

import argparse
import dataclasses
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Callable

SKILL = Path(__file__).resolve().parent.parent
ASSETS = SKILL / "assets" / "repository"
RETIRED = SKILL / "assets" / "retired-workflows"
APP = ".preview/app.json"
README = ".preview/README.md"
FLY_FILES = (".preview/control", ".preview/Dockerfile", ".preview/Caddyfile")
FLY_FILE_PATTERNS = (".preview/*.Dockerfile", ".preview/*.Caddyfile")
ENV_FILE = ".env.preview"
ENV_EXAMPLE = ".env.preview.example"
ENV_HEADER = """\
# The test-mode keys this repository's previews use. Copy this file to .env.preview, which git ignores, fill in each
# value, and run `skit make-preview keys` on the project's Sprite: it keeps them there for the previews to read. A key
# left empty runs its service switched off. Never put a live key here."""
OLD_KEY = re.compile(r"^PREVIEW_TEST_([A-Z][A-Z0-9_]*)=")
NEW_KEY = re.compile(r"^([A-Z][A-Z0-9_]*)=")
KEY = re.compile(r"^[A-Z][A-Z0-9_]{0,63}$")
REPO_NAME = re.compile(r"[A-Za-z0-9._-]{1,100}")
WRITTEN = (APP, README, "AGENTS.md", ENV_EXAMPLE, ".gitignore")
PLACEHOLDER = re.compile(r"<[^<>\n]+>")
INSTALL_PLACEHOLDER = "<the command that installs dependencies, from the old Dockerfile>"
SERVE_PLACEHOLDER = "<the command that serves on $PORT, from the old Dockerfile>"
VITE_CONFIGS = ("vite.config.ts", "vite.config.js", "vite.config.mts", "vite.config.mjs")
TEST_VALUES = Path.home() / ".agents" / "preview" / "test-values"
PROOFS = Path.home() / ".agents" / "preview" / "proofs"
RULE_START = "<!-- make-preview:rule -->"
RULE_END = "<!-- /make-preview:rule -->"
RULE = """## Previews

A pull request that changes code gets a preview on the project's Sprite from `.preview/app.json` (see
`.preview/README.md`) when it asks for one. A change that adds or changes a runtime variable, a service, an install or
start command, a migration, or a page a feature needs updates `.preview/app.json` and the seed in the same pull request;
the `preview/boot` check fails the next pull request that boots when one forgets. Hold a design or content change that
matters for the owner's review with `land next --shot <path> [<selector>]` for each page that shows it, which boots a
preview; give everything else `--no-preview "<reason>"`, which boots nothing and merges on green."""


class Refused(Exception):
    pass


def _land_scripts() -> Path:
    for skill in (Path(os.path.abspath(__file__)).parent.parent, SKILL):
        for candidate in (skill.parent / "land" / "scripts", skill.parent.parent / "shared" / "land" / "scripts"):
            if (candidate / "land_lib" / "policy.py").is_file():
                return candidate
    raise SystemExit("make-preview: the land skill is not installed beside it")


sys.path.insert(0, str(_land_scripts()))
from land_lib import policy, preview_request, preview_runtime  # noqa: E402

PROVE_NUMBER = preview_runtime.PROOF_NUMBER


@dataclasses.dataclass(frozen=True)
class Install:
    root: Path
    assets: Path = ASSETS
    retired: Path = RETIRED
    test_values: Path = TEST_VALUES
    proofs: Path = PROOFS


def git(root: Path, *args: str, check: bool = True) -> subprocess.CompletedProcess:
    done = subprocess.run(["git", "-C", str(root), *args], capture_output=True)
    if check and done.returncode:
        raise Refused(f"git {' '.join(args[:2])}: {done.stderr.decode(errors='replace').strip()[:300]}")
    return done


def default_branch(root: Path) -> str:
    found = git(root, "symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD", check=False).stdout.decode().strip()
    return found.split("/", 1)[1] if found.startswith("origin/") else "main"


def on_default(root: Path, path: str) -> str | None:
    done = git(root, "show", f"refs/remotes/origin/{default_branch(root)}:{path}", check=False)
    return done.stdout.decode() if done.returncode == 0 else None


def repo_name(root: Path) -> str:
    """The repository's name as the preview runtime keys its test values: the origin URL's last part."""
    url = git(root, "remote", "get-url", "origin", check=False).stdout.decode().strip() or str(root)
    name = re.sub(r"\.git$", "", url.rstrip("/").rsplit("/", 1)[-1].rsplit(":", 1)[-1])
    if not REPO_NAME.fullmatch(name) or set(name) == {"."}:
        raise Refused(f"the origin's repository name {name!r} is not one the preview runtime can key")
    return name


def retired_workflows(retired: Path = RETIRED) -> tuple[str, ...]:
    return tuple(line.strip() for line in retired.read_text().splitlines() if line.strip() and not line.startswith("#"))


def read_app(root: Path) -> dict | None:
    path = root / APP
    if not path.is_file():
        return None
    try:
        data = json.loads(path.read_text())
    except ValueError as e:
        raise Refused(f"{APP} is not JSON: {e}") from None
    if not isinstance(data, dict):
        raise Refused(f"{APP} is not a JSON object")
    return data


def test_keys(app: dict | None) -> tuple[str, ...]:
    """Every test key the contract's targets name, in order of first mention."""
    keys: list[str] = []
    targets = (app or {}).get("targets")
    for target in targets if isinstance(targets, list) else ():
        environment = target.get("environment") if isinstance(target, dict) else None
        for value in (environment if isinstance(environment, dict) else {}).values():
            key = value.get("test_key") if isinstance(value, dict) else None
            if isinstance(key, str) and key not in keys:
                keys.append(key)
    return tuple(keys)


def read_env_file(path: Path) -> dict[str, str]:
    """`NAME=value` lines; blank lines and `#` comments skipped; a quoted value unquoted."""
    found: dict[str, str] = {}
    for number, line in enumerate(path.read_text().splitlines(), 1):
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        name, sep, value = line.partition("=")
        name = name.strip()
        if not sep or not KEY.fullmatch(name):
            raise Refused(f"{path.name}:{number} is not a NAME=value line")
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "'\"":
            value = value[1:-1]
        found[name] = value
    return found


def stored_values(install: Install) -> dict[str, str]:
    try:
        data = json.loads((install.test_values / f"{repo_name(install.root)}.json").read_text())
    except (OSError, ValueError):
        return {}
    return {k: v for k, v in data.items() if isinstance(v, str)} if isinstance(data, dict) else {}


def fly_files(root: Path) -> tuple[str, ...]:
    """What Fly previews needed: the fixed names, and each target's own Dockerfile and Caddyfile."""
    named = sorted({str(p.relative_to(root)) for pattern in FLY_FILE_PATTERNS for p in root.glob(pattern)
                    if p.is_file() or p.is_symlink()})
    return (*FLY_FILES, *named)


def fly_leftovers(install: Install) -> tuple[str, ...]:
    present = [path for path in (*retired_workflows(install.retired), *fly_files(install.root)) if (install.root / path).exists()]
    app = read_app(install.root)
    if app is not None and app.get("version") == 1:
        present.append(f"{APP} (version 1)")
    return tuple(present)


def has_rule(root: Path) -> bool:
    agents = root / "AGENTS.md"
    return agents.is_file() and f"{RULE_START}\n{RULE}\n{RULE_END}" in agents.read_text()


def readme_current(install: Install) -> bool:
    readme = install.root / README
    return readme.is_file() and readme.read_bytes() == (install.assets / README).read_bytes()


def vite_without_sprites(root: Path) -> tuple[str, ...]:
    configs = [p for p in root.rglob("vite.config.*") if p.name in VITE_CONFIGS and "node_modules" not in p.parts]
    return tuple(str(p.relative_to(root)) for p in sorted(configs) if ".sprites.app" not in p.read_text())


def status(install: Install) -> tuple[str, ...]:
    """What the repository lacks, in the order to fix it. Empty once previews are set up and current."""
    root, lines = install.root, []
    if on_default(root, policy.CONFIG_PATH) is None:
        return (f"no land gate: {policy.CONFIG_PATH} is not on the default branch. The owner runs `skit land setup` first",)
    leftovers = fly_leftovers(install)
    if leftovers:
        lines.append(f"still on Fly previews ({', '.join(leftovers)}): `make-preview write` migrates it")
    app = read_app(root)
    if app is None:
        lines.append(f"{APP} is missing: `make-preview write` scaffolds it")
    elif app.get("version") not in (1, 2):
        lines.append(f"{APP} says version {app.get('version')!r}; this skill writes version 2: fix it by hand")
    elif app.get("version") == 2:
        holes = sorted(set(PLACEHOLDER.findall((root / APP).read_text())))
        if holes:
            lines.append(f"{APP} still holds placeholders: {', '.join(holes)}")
    if not readme_current(install):
        lines.append(f"{README} is missing or not this skill's: `make-preview write` writes it")
    if not has_rule(root):
        lines.append("AGENTS.md lacks the previews rule: `make-preview write` adds it")
    for config in vite_without_sprites(root):
        lines.append(f"{config} does not allow the `.sprites.app` host: add `server.allowedHosts: ['.sprites.app']` "
                     "(Vite 6 and later refuse a host they do not know)")
    held = stored_values(install)
    missing = [key for key in test_keys(app) if key not in held]
    if missing:
        lines.append(f"this Sprite holds no test value for {', '.join(missing)}: fill {ENV_FILE} and run `make-preview "
                     "keys` (a key with no value runs its service switched off)")
    return tuple(lines)


def converted(app: dict) -> dict:
    """A version 1 contract as version 2: the image's fields go, and what only the old Dockerfile knew becomes a
    placeholder the agent fills."""
    targets = []
    for old in app.get("targets") or ():
        boot = old.get("boot")
        target = {"name": old["name"]}
        if old.get("context") not in (None, "."):
            target["dir"] = old["context"]
        target["install"] = INSTALL_PLACEHOLDER
        target["boot"] = dict(boot) if isinstance(boot, dict) else {"serve": SERVE_PLACEHOLDER}
        for key in ("health_path", "sign_in_path", "environment", "scenarios", "landing_scenario"):
            if old.get(key) not in (None, {}, []):
                target[key] = old[key]
        targets.append(target)
    return {"version": 2, "targets": targets}


def env_example(existing: str, keys) -> str:
    """The header, then one `NAME=` line per key under the comment lines right above it; an old `PREVIEW_TEST_NAME=`
    line is carried over as `NAME=`."""
    comments: dict[str, list[str]] = {}
    pending: list[str] = []
    header = set(ENV_HEADER.splitlines())
    for line in existing.splitlines():
        if line in header:
            continue
        if not line.strip():
            pending = []
            continue
        if line.startswith("#"):
            pending.append(line)
            continue
        found = OLD_KEY.match(line) or NEW_KEY.match(line)
        if found and found.group(1) not in comments:
            comments[found.group(1)], pending = pending, []
    for key in keys:
        comments.setdefault(key, [f"# Where the owner gets {key}'s test-mode value."])
    return "\n\n".join([ENV_HEADER, *("\n".join([*lines, f"{key}="]) for key, lines in comments.items())]) + "\n"


def with_rule(body: str) -> str:
    block = f"{RULE_START}\n{RULE}\n{RULE_END}"
    if RULE_START in body and RULE_END in body:
        start, end = body.index(RULE_START), body.index(RULE_END) + len(RULE_END)
        return body[:start] + block + body[end:]
    return (body.rstrip() + "\n\n" if body.strip() else "") + block + "\n"


def write(install: Install, extra_keys: tuple[str, ...]) -> tuple[str, ...]:
    """Migrate, scaffold, and write the rule; the repository paths it changed."""
    root, changed = install.root, []
    for key in extra_keys:
        if not KEY.fullmatch(key):
            raise Refused(f"--key {key} is not a variable name")
    inside = root.resolve()
    for path in (*retired_workflows(install.retired), *fly_files(root), *WRITTEN):
        if not (root / path).parent.resolve().is_relative_to(inside) or (path in WRITTEN and (root / path).is_symlink()):
            raise Refused(f"{path} is a symbolic link or lies outside the repository through one; nothing was changed")
    for path in (*retired_workflows(install.retired), *fly_files(root)):
        target = root / path
        if target.is_symlink():
            target.unlink()
        elif target.is_dir():
            shutil.rmtree(target)
        elif target.exists():
            target.unlink()
        else:
            continue
        changed.append(path)
    app = read_app(root)
    if app is None:
        (root / ".preview").mkdir(exist_ok=True)
        shutil.copyfile(install.assets / APP, root / APP)
        changed.append(APP)
    elif app.get("version") == 1:
        (root / APP).write_text(json.dumps(converted(app), indent=2) + "\n")
        changed.append(APP)
    if not readme_current(install):
        shutil.copyfile(install.assets / README, root / README)
        changed.append(README)
    agents = root / "AGENTS.md"
    body = agents.read_text() if agents.is_file() else ""
    if with_rule(body) != body:
        agents.write_text(with_rule(body))
        changed.append("AGENTS.md")
    wanted = (*test_keys(read_app(root)), *extra_keys)
    example = root / ENV_EXAMPLE
    old = example.read_text() if example.is_file() else ""
    if wanted or old:
        new = env_example(old, wanted)
        if new != old:
            example.write_text(new)
            changed.append(ENV_EXAMPLE)
    ignore = root / ".gitignore"
    ignored = ignore.read_text() if ignore.is_file() else ""
    if ENV_FILE not in ignored.splitlines():
        ignore.write_text(ignored + ("\n" if ignored and not ignored.endswith("\n") else "") + ENV_FILE + "\n")
        changed.append(".gitignore")
    return tuple(changed)


def keys(install: Install) -> tuple[tuple[str, ...], tuple[str, ...]]:
    """Keeps the values `.env.preview` gives for the keys `.preview/app.json` names in this Sprite's values file, mode
    600, replacing what it held. (kept, still empty): names only, never a value."""
    named = test_keys(read_app(install.root))
    source = install.root / ENV_FILE
    given = read_env_file(source) if source.is_file() else {}
    values = {key: given[key] for key in named if given.get(key)}
    install.test_values.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd, tmp = tempfile.mkstemp(dir=install.test_values, prefix=".values-")
    with os.fdopen(fd, "w") as out:
        json.dump(values, out, indent=2, sort_keys=True)
    os.replace(tmp, install.test_values / f"{repo_name(install.root)}.json")
    return tuple(sorted(values)), tuple(key for key in named if key not in values)


def prove(install: Install, shots: list[list[str]], signed_out: bool, runtime=None,
          say: Callable[[str], None] = print) -> int:
    """Boots the staged tree as pull request PROVE_NUMBER on this Sprite, photographs `shots` and every scenario, says
    each image's path, and takes the preview down whatever happened. 0 only when it booted and every page held."""
    runtime = runtime or preview_runtime.Runtime()
    request = preview_request.from_flags(shots, None, signed_out) if shots else None
    if request is None:
        raise Refused("prove needs at least one --shot <path> [<selector>]: the page that shows the app working")
    head = git(install.root, "rev-parse", "HEAD").stdout.decode().strip()
    root = str(install.root)
    with runtime.hold(f"make-preview:{repo_name(install.root).lower()}", PROVE_NUMBER), \
            tempfile.TemporaryDirectory(prefix="make-preview-") as tmp:
        tree = Path(tmp) / "tree"
        git(install.root, "checkout-index", "--all", f"--prefix={tree}/")
        runtime.down(root, PROVE_NUMBER)
        try:
            return _boot_and_shoot(install, runtime, root, head, tree, request, say)
        finally:
            runtime.down(root, PROVE_NUMBER)


def _boot_and_shoot(install: Install, runtime, root: str, head: str, tree: Path, request, say: Callable[[str], None]) -> int:
    booted = runtime.up(root, PROVE_NUMBER, head, str(tree))
    if isinstance(booted, preview_runtime.Unavailable):
        raise Refused(f"no preview runtime here ({booted.why}): run make-preview on the project's Sprite "
                      "(`ssh project-<name>`)")
    if isinstance(booted, preview_runtime.Failed):
        say(f"failed at {booted.stage}{f' ({booted.target})' if booted.target else ''}: {booted.summary}")
        for line in booted.log:
            say(f"  {line}")
        return 1
    say(f"booted the staged tree at {booted.targets[0].url} in {booted.ready_ms / 1000:.1f} s")
    for target in booted.targets:
        if target.waiting:
            say(f"{target.name} runs {', '.join(target.waiting)} switched off: this Sprite holds no value")
    shot = runtime.shoot(root, PROVE_NUMBER, head, request, str(tree))
    if isinstance(shot, preview_runtime.Unavailable):
        shot = preview_runtime.Failed("browser", None, shot.why)
    if isinstance(shot, preview_runtime.Failed):
        say(f"failed at {shot.stage}: {shot.summary}")
        return 1
    kept = install.proofs / repo_name(install.root)
    shutil.rmtree(kept, ignore_errors=True)
    kept.mkdir(parents=True, mode=0o700)
    for item in (*shot.named, *shot.smoke):
        copy = kept / Path(item.file).name
        shutil.copyfile(item.file, copy)
        say(f"{item.name}: {copy}")
    for failure in shot.failures:
        say(f"failed: {failure}")
    return 1 if shot.failures else 0


def parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="make-preview")
    p.add_argument("--repo", type=Path, default=Path.cwd())
    sub = p.add_subparsers(dest="command", required=True)
    sub.add_parser("status")
    sub.add_parser("write").add_argument("--key", action="append", default=[])
    sub.add_parser("keys")
    pr = sub.add_parser("prove")
    pr.add_argument("--shot", nargs="+", action="append", default=[], metavar="PATH [SELECTOR]")
    pr.add_argument("--signed-out", action="store_true")
    return p


def run_command(args: argparse.Namespace, install: Install, runtime=None) -> int:
    if args.command == "status":
        for line in status(install):
            print(line)
        return 0
    if args.command == "write":
        for path in write(install, tuple(args.key)):
            print(f"{'wrote' if (install.root / path).exists() else 'deleted'} {path}")
        return 0
    if args.command == "keys":
        kept, empty = keys(install)
        print(f"kept {', '.join(kept) or 'no value'} on this Sprite" + (f"; {', '.join(empty)} run switched off" if empty else ""))
        return 0
    return prove(install, args.shot, args.signed_out, runtime)


def main(argv: list[str] | None = None) -> int:
    args = parser().parse_args(argv)
    try:
        root = Path(git(args.repo, "rev-parse", "--show-toplevel").stdout.decode().strip())
        return run_command(args, Install(root))
    except (Refused, ValueError) as e:
        print(f"make-preview: {e}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
