"""Where skills come from: a git repository skit keeps a checkout of, or a local folder (a working tree under development)."""
import os
import re
import pathlib
import shutil
import subprocess

from . import state

DEFAULT_REPO = "https://github.com/cychien/bot.git"
DEFAULT_REF = "main"


def describe(source):
    if source["kind"] == "path":
        return f"{source['location']} ({'linked' if source.get('link') else 'copied'})"
    return f"{source['location']} at {source['ref']}"


def from_argument(location, ref, link):
    """The source a `--source` argument names: an existing folder is a local source, anything else a git URL."""
    if location and os.path.isdir(os.path.expanduser(location)):
        return {"kind": "path", "location": os.path.realpath(os.path.expanduser(location)), "link": bool(link)}
    if link:
        raise SystemExit("skit: --link needs --source <local folder>; a git source is always copied.")
    return {"kind": "git", "location": location or os.environ.get("SKIT_REPO") or DEFAULT_REPO,
            "ref": ref or os.environ.get("SKIT_REF") or DEFAULT_REF}


def checkout():
    return state.home() / "source"


def root(source):
    return pathlib.Path(source["location"]) if source["kind"] == "path" else checkout()


def _git(*args, cwd=None):
    if not shutil.which("git"):
        raise SystemExit("skit: git is not installed; skit fetches skills with git.")
    r = subprocess.run(["git", *args], cwd=cwd, capture_output=True, text=True)
    if r.returncode != 0:
        raise SystemExit(f"skit: git {' '.join(args)} failed:\n{(r.stderr or r.stdout).strip()}")
    return r.stdout.strip()


def ensure(source):
    """Make the source readable: clone a git source on first use, or switch the checkout to a new repository."""
    if source["kind"] == "path":
        if not root(source).is_dir():
            raise SystemExit(f"skit: the source folder {source['location']} does not exist.")
        return
    target = checkout()
    if (target / ".git").is_dir():
        if _git("remote", "get-url", "origin", cwd=target) == source["location"]:
            return
        shutil.rmtree(target)
    target.parent.mkdir(parents=True, exist_ok=True)
    _git("clone", "--quiet", "--branch", source["ref"], source["location"], str(target))


def pull(source):
    """Move a git checkout to the newest commit of its ref. A local source is already current."""
    if source["kind"] == "path":
        return
    ensure(source)
    target = checkout()
    if _git("status", "--porcelain", "--untracked-files=no", cwd=target):
        raise SystemExit(f"skit: the checkout {target} has local edits; skit only reads it. Remove them "
                         f"(`git -C {target} stash` or delete the folder), then update again.")
    _git("fetch", "--quiet", "origin", source["ref"], cwd=target)
    _git("checkout", "--quiet", "--detach", "FETCH_HEAD", cwd=target)


def restore(commit):
    _git("checkout", "--quiet", "--detach", commit, cwd=checkout())


def commit(source):
    folder = root(source)
    if not (folder / ".git").exists():
        return None
    r = subprocess.run(["git", "rev-parse", "HEAD"], cwd=folder, capture_output=True, text=True)
    return r.stdout.strip() if r.returncode == 0 else None


def contains(source, commit):
    """Whether the source's checkout already holds `commit`, at its head or before it."""
    folder = root(source)
    if not re.fullmatch(r"[0-9a-f]{7,40}", commit or "") or not (folder / ".git").exists():
        return False
    return subprocess.run(["git", "merge-base", "--is-ancestor", commit, "HEAD"], cwd=folder, capture_output=True).returncode == 0
