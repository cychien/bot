"""What `land.py setup` installs for previews, read from the owner's checkout of the repository.

make-preview proves a branch and records the tree it passed on; setup carries that branch's changes onto the default
branch in its own commit or pull request, and stores the secrets the previews need. The changes come from a three-way
merge of the branch onto `origin/<default>` that touches no checkout, so a branch cut before the default branch moved
lands without dropping what moved, and a branch already squash-merged carries nothing.
"""
from __future__ import annotations

import dataclasses
import pathlib
import subprocess
from typing import Callable, Optional

from . import model, policy

ZERO = "0" * 40
SUBMODULE = "160000"


@dataclasses.dataclass(frozen=True)
class Entry:
    path: str
    mode: str
    sha: Optional[str]  # None deletes the path


@dataclasses.dataclass(frozen=True)
class Previews:
    """`branch` is the proved branch whose `entries` are not on the default branch yet, or None when nothing is carried.
    `secrets` are the names the previews need; `value` makes one, asked only while applying, and never printed."""

    branch: Optional[str]
    entries: tuple[Entry, ...]
    contents: tuple[tuple[str, bytes], ...]
    org: str
    secrets: tuple[str, ...]
    value: Callable[[str], str] = dataclasses.field(compare=False, repr=False)

    def content(self, sha: str) -> bytes:
        return dict(self.contents)[sha]


@dataclasses.dataclass(frozen=True)
class Gathered:
    previews: Optional[Previews]
    refusals: tuple[str, ...] = ()
    notes: tuple[str, ...] = ()


class GitError(Exception):
    pass


class SecretError(Exception):
    pass


def _git(root: pathlib.Path, *args: str, check: bool = True) -> subprocess.CompletedProcess:
    done = subprocess.run(["git", "-C", str(root), *args], capture_output=True)
    if check and done.returncode:
        raise GitError(f"git {' '.join(args[:2])}: {done.stderr.decode(errors='replace').strip()[:300]}")
    return done


def _entries(root: pathlib.Path, base: str, tree: str) -> tuple[Entry, ...]:
    raw = _git(root, "diff-tree", "-r", "-z", "--no-renames", base, tree).stdout.decode()
    fields = raw.split("\0")
    entries = []
    for i in range(0, len(fields) - 1, 2):
        old_mode, new_mode, _, new_sha, _ = fields[i].lstrip(":").split(" ")
        deleted = new_sha == ZERO
        entries.append(Entry(fields[i + 1], old_mode if deleted else new_mode, None if deleted else new_sha))
    return tuple(entries)


def carried(root: pathlib.Path, default: str, base: str, branch: str, commit: str) -> tuple[str, tuple[Entry, ...]]:
    """(the merged tree, its changes to `base`): `commit` merged three ways onto `base`, the default branch's head; no
    change when the default branch already holds it. GitError on a conflict, naming the paths."""
    merged = _git(root, "merge-tree", "--write-tree", "--name-only", "--no-messages", base, commit, check=False)
    lines = merged.stdout.decode().split("\n")
    if merged.returncode == 1:
        paths = sorted({line for line in lines[1:] if line})
        raise GitError(f"{branch} conflicts with {default} at {', '.join(paths)}: merge {default} into it, prove it again, "
                       "and run setup again")
    if merged.returncode:
        raise GitError(f"git merge-tree: {merged.stderr.decode(errors='replace').strip()[:300]} (setup needs git 2.38 or later)")
    return lines[0], _entries(root, base, lines[0])


def gather(root: pathlib.Path, found, make_preview, env: dict, run: Callable = subprocess.run, carry: bool = True) -> Gathered:
    """The previews setup installs on `found` from the checkout at `root`, with what stops it and what the owner should
    know. `make_preview` is make-preview's install module, or None when it is not installed beside land. Without
    `carry`, no branch is carried: a later round of the same setup installs only what the owner agreed to."""
    present = policy.PREVIEW_WORKFLOW_PATH in dict(found.workflows)
    if make_preview is None:
        return Gathered(None, notes=() if not present else (
            "make-preview is not installed beside land, so setup stores no preview secrets",))
    default = found.default_branch
    try:
        _git(root, "fetch", "--quiet", "origin", default)
        origin = _git(root, "rev-parse", f"origin/{default}").stdout.decode().strip()
        if origin != found.head:
            return Gathered(None, refusals=(f"origin/{default} is at {origin[:12]} here, but GitHub's {default} is at "
                                            f"{found.head[:12]}: run setup again",))
        proved = make_preview.proved_branch(root) if carry else None
        merged, entries = carried(root, default, found.head, proved.name, proved.commit) if proved else (found.head, ())
    except GitError as e:
        return Gathered(None, refusals=(str(e),))
    branch = proved.name if proved else None
    if branch is None and not present:
        note = ("the tree `make-preview prove` last passed on is no branch's head: commit it, or prove the branch again"
                if make_preview.proof_exists(root) else
                "no previews: run /make-preview in this repository for a preview of each pull request that asks for one, "
                "then run setup again")
        return Gathered(None, notes=(note,) if carry else ())
    if any(e.mode == SUBMODULE for e in entries):
        return Gathered(None, refusals=(f"{branch} changes a submodule, which setup cannot carry",))
    ref = merged
    try:
        needs = make_preview.owner_needs(root, ref)
    except make_preview.Refused as e:
        return Gathered(None, refusals=(str(e),))
    contents = tuple((e.sha, _git(root, "cat-file", "blob", e.sha).stdout) for e in entries if e.sha)

    def value(name: str) -> str:
        try:
            return make_preview.secret_value(name, needs, found.repo.slug, env, run)
        except make_preview.Refused as e:
            raise SecretError(str(e)) from None

    previews = Previews(branch if entries else None, entries, contents, needs.org, needs.secrets, value=value)
    if found.secrets is None:
        return Gathered(previews, notes=("GitHub would not list the repository's Actions secrets, so setup stores none; "
                                         f"check {', '.join(needs.secrets)} by hand",))
    missing = [name for name in needs.secrets if name not in found.secrets]
    refusals = []
    if "PREVIEW_FLY_TOKEN" in missing:
        refusals.append(make_preview.token_ready(env, run))
    if "PREVIEW_TEST_VALUES" in missing:
        refusals.append(make_preview.test_values_problem(root, ref, found.repo.slug, env))
    return Gathered(previews, refusals=tuple(r for r in refusals if r))


def missing_secrets(found, previews: Optional[Previews]) -> tuple[str, ...]:
    if previews is None or found.secrets is None:
        return ()
    return tuple(name for name in previews.secrets if name not in found.secrets)


def checkout_of(repo: model.Repo, cwd: str) -> Optional[pathlib.Path]:
    """The checkout at `cwd` when its origin is `repo`, else None: previews are carried only from the repository's own."""
    from . import workspace
    try:
        root = workspace.out(cwd, "rev-parse", "--show-toplevel")
        return pathlib.Path(root) if workspace.repo_of_url(workspace.out(root, "remote", "get-url", "origin")) == repo else None
    except workspace.WorkspaceError:
        return None
