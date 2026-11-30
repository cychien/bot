#!/usr/bin/env python3
"""Install skit, then install skills with it. Needs only python3 (3.9+) and git.

  curl -fsSL https://raw.githubusercontent.com/cychien/skills/main/install.py | python3 - [TARGET ...] [skit install options]

It keeps a checkout of the skills repository in ~/.agents/skit/source, puts a `skit` command in ~/.local/bin, and runs
`skit install` with the arguments given. From a local checkout, `python3 install.py --source . --link all` installs that
working tree by link, for skill development. SKIT_REPO and SKIT_REF pick another repository or branch.
"""
import os
import pathlib
import shutil
import subprocess
import sys

DEFAULT_REPO = "https://github.com/cychien/skills.git"


def fail(message):
    sys.exit(f"skit install: {message}")


def option(args, name):
    for i, arg in enumerate(args):
        if arg == name and i + 1 < len(args):
            return args[i + 1]
        if arg.startswith(name + "="):
            return arg.split("=", 1)[1]
    return None


def skit_home():
    return pathlib.Path(os.environ.get("SKIT_HOME") or pathlib.Path.home() / ".agents" / "skit")


def checkout(repo, ref):
    target = skit_home() / "source"
    if (target / ".git").is_dir():
        current = subprocess.run(["git", "remote", "get-url", "origin"], cwd=target, capture_output=True, text=True).stdout.strip()
        if current == repo:
            return target
        shutil.rmtree(target)
    target.parent.mkdir(parents=True, exist_ok=True)
    r = subprocess.run(["git", "clone", "--quiet", "--branch", ref, repo, str(target)], capture_output=True, text=True)
    if r.returncode != 0:
        fail(f"could not clone {repo} ({ref}):\n{r.stderr.strip()}")
    return target


def write_launcher(script):
    folder = pathlib.Path(os.environ.get("SKIT_BIN") or pathlib.Path.home() / ".local" / "bin")
    folder.mkdir(parents=True, exist_ok=True)
    launcher = folder / "skit"
    launcher.write_text(f"#!/bin/sh\nexec python3 '{script}' \"$@\"\n")
    launcher.chmod(0o755)
    on_path = str(folder) in os.environ.get("PATH", "").split(os.pathsep)
    print(f"skit: installed {launcher}" + ("" if on_path else f"; add {folder} to your PATH to run `skit`"))


def main():
    if sys.version_info < (3, 9):
        fail("skit needs Python 3.9 or newer.")
    if not shutil.which("git"):
        fail("skit needs git; install it and run this again.")
    args = sys.argv[1:]
    local = option(args, "--source")
    if local and os.path.isdir(os.path.expanduser(local)):
        root = pathlib.Path(os.path.realpath(os.path.expanduser(local)))
    else:
        repo = local or os.environ.get("SKIT_REPO") or DEFAULT_REPO
        ref = option(args, "--ref") or os.environ.get("SKIT_REF") or "main"
        root = checkout(repo, ref)
        if not local:
            args = [*args, "--source", repo]
    script = root / "skit" / "skit.py"
    if not script.is_file():
        fail(f"{root} has no skit/skit.py; is it the skills repository?")
    write_launcher(script)
    sys.stdout.flush()
    os.execv(sys.executable, [sys.executable, str(script), "install", *args])


if __name__ == "__main__":
    main()
