"""The local checkout: what is committed, which repository it is, the repo's land config, and the preview command.

`next` reads `.github/land.json` from `origin/<default>`, never the working tree: the review globs, the reviewers, and
above all the preview command it executes. An agent can edit the working tree; it cannot change what the default branch
holds without the owner approving a PR (the policy holds every change to that file).

Every git call here runs with the user's own login and identity. The bot's token never reaches this module: pushes as
the bot are `github.Bot.push`.
"""
from __future__ import annotations

import dataclasses
import os
import re
import shutil
import subprocess
import tempfile
from typing import Optional

from . import by_hand, model

GIT_TIMEOUT_S = 30
FETCH_TIMEOUT_S = 120
TAIL_CHARS = 2000
SLUG_CHARS = 40
BASE_TIPS = 50
REMOTE = re.compile(r"github\.com[:/]([^/\s]+)/([^/\s]+?)(?:\.git)?/?$")
URL = re.compile(r"https://[^\s<>\"'`)\]]+")
CONVENTIONAL = re.compile(r"^\w+(\([^)]*\))?!?:\s*")


class WorkspaceError(Exception):
    pass


def git(root: str, *args: str, check: bool = True, timeout: int = GIT_TIMEOUT_S, env: Optional[dict] = None) -> subprocess.CompletedProcess:
    try:
        done = subprocess.run(["git", "-C", root, *args], capture_output=True, text=True, timeout=timeout,
                              env={**os.environ, "GIT_TERMINAL_PROMPT": "0", **(env or {})})
    except subprocess.TimeoutExpired:
        raise WorkspaceError(f"git {' '.join(args[:2])} took over {timeout} s") from None
    if check and done.returncode:
        raise WorkspaceError(f"git {' '.join(args)}: {(done.stderr or done.stdout).strip()[:500]}")
    return done


def out(root: str, *args: str) -> str:
    return git(root, *args).stdout.strip()


def ok(root: str, *args: str) -> bool:
    return git(root, *args, check=False).returncode == 0


def is_ancestor(root: str, older: str, newer: str) -> bool:
    return ok(root, "merge-base", "--is-ancestor", older, newer)


def repo_of_url(url: str) -> Optional[model.Repo]:
    match = REMOTE.search(url.strip())
    return model.Repo(match.group(1), match.group(2)) if match else None


@dataclasses.dataclass(frozen=True)
class Local:
    """The checkout `next` runs in, read once per pass."""

    root: str
    repo: Optional[model.Repo]             # from the origin URL (https or ssh); None when origin is not on GitHub
    default_branch: Optional[str]          # None when there is no origin: then there is no default branch to land on
    branch: Optional[str]                  # None on a detached HEAD
    head: Optional[str]                    # None before the first commit
    dirty: bool                            # tracked changes or untracked files that are not ignored
    ahead: tuple[str, ...]                 # subjects of the commits on HEAD that origin/<default> lacks, oldest first
    config: Optional[model.RepoConfig]     # by_hand.config, else `.github/land.json` at origin/<default>, else by hand;
                                           # None only off GitHub or with no default branch

    @property
    def on_default(self) -> bool:
        return self.branch is not None and self.branch == self.default_branch


def default_branch(root: str) -> Optional[str]:
    if not ok(root, "remote", "get-url", "origin"):
        return None
    found = git(root, "symbolic-ref", "--short", "refs/remotes/origin/HEAD", check=False).stdout.strip()
    if found.startswith("origin/"):
        return found[len("origin/"):]
    listed = git(root, "ls-remote", "--symref", "origin", "HEAD", check=False, timeout=FETCH_TIMEOUT_S).stdout
    match = re.search(r"^ref: refs/heads/(\S+)\s+HEAD$", listed, re.M)
    return match.group(1) if match else None


def config_at_default(root: str, default: str) -> Optional[model.RepoConfig]:
    """`git show origin/<default>:.github/land.json`, parsed; None when the file is not there. A file that is present
    but invalid raises ConfigError: a broken opt-in is never read as "no gate"."""
    done = git(root, "show", f"refs/remotes/origin/{default}:{model.CONFIG_PATH}", check=False)
    if done.returncode:
        return None
    return model.RepoConfig.from_text(done.stdout)


def fetch(root: str, branch: str) -> bool:
    """Bring `origin/<branch>` up to date with the user's own read access; False when the remote has no such branch."""
    return git(root, "fetch", "--quiet", "--no-tags", "origin", f"+refs/heads/{branch}:refs/remotes/origin/{branch}",
               check=False, timeout=FETCH_TIMEOUT_S).returncode == 0


def read_local(cwd: str, fetch_default: bool = True) -> Local:
    """The checkout at `cwd`. Fetches `origin <default>` first, so `ahead`, the config, and a conflict are judged
    against the default branch as it is now."""
    done = git(cwd, "rev-parse", "--show-toplevel", check=False)
    if done.returncode:
        raise WorkspaceError(f"{cwd} is not inside a git checkout")
    root = done.stdout.strip()
    url = git(root, "remote", "get-url", "origin", check=False).stdout.strip()
    default = default_branch(root)
    if default and fetch_default and not fetch(root, default):
        raise WorkspaceError(f"could not fetch {default} from origin")
    branch = git(root, "symbolic-ref", "--short", "-q", "HEAD", check=False).stdout.strip() or None
    head = git(root, "rev-parse", "-q", "--verify", "HEAD^{commit}", check=False).stdout.strip() or None
    dirty = bool(out(root, "status", "--porcelain", "--untracked-files=normal"))
    has_default = default is not None and ok(root, "rev-parse", "-q", "--verify", f"refs/remotes/origin/{default}")
    ahead: tuple[str, ...] = ()
    if head and has_default:
        listed = out(root, "log", "--reverse", "--format=%s", f"refs/remotes/origin/{default}..HEAD")
        ahead = tuple(line for line in listed.split("\n") if line)
    elif head:
        ahead = tuple(line for line in out(root, "log", "--reverse", "--format=%s", "HEAD").split("\n") if line)
    repo = repo_of_url(url) if url else None
    config = by_hand.config(repo) or (config_at_default(root, default) if has_default else None) or (
        by_hand.UNGATED if repo and has_default else None)
    return Local(root=root, repo=repo, default_branch=default, branch=branch, head=head, dirty=dirty, ahead=ahead, config=config)


@dataclasses.dataclass(frozen=True)
class Unpushed:
    sha: str
    subject: str
    message: str


@dataclasses.dataclass(frozen=True)
class Track:
    """How the checkout stands against the PR's branch at `remote_head`."""

    on_branch: bool
    has_remote: bool                  # the remote head is HEAD or an ancestor of it
    behind_remote: bool               # HEAD is a strict ancestor of the remote head: the remote moved on (update-branch)
    unpushed: tuple[Unpushed, ...]    # commits on HEAD the PR lacks, oldest first; () unless on the branch and has_remote or rewrote
    rewrote: bool = False             # this checkout rewrote the branch (a rebase to resolve a stacked layer's conflict): the
                                      # remote still holds where it left off, so `unpushed` runs from there


def own_commits(root: str, mine: str, theirs: str, base: Optional[str], also_not: tuple[str, ...] = ()) -> list[Unpushed]:
    """The commits of `mine` that `theirs` lacks, by patch, not by id (`--cherry-pick`), and that the base branch does
    not hold, now or at any tip this clone saw it at (a rewritten lower layer's old commits are not this layer's):
    this checkout's own work when the two sides rewrote the same branch. Oldest first."""
    argv = ["log", "--reverse", "--no-merges", "--right-only", "--cherry-pick", "--format=%H%x1f%s%x1f%B%x1e", f"{theirs}...{mine}"]
    known = tuple(c for c in also_not if ok(root, "cat-file", "-e", f"{c}^{{commit}}"))
    if base or known:
        argv += ["--not", *([f"refs/remotes/origin/{base}", *base_tips(root, base)] if base else ()), *known]
    listed = out(root, *argv)
    rows = [row.strip("\n").split("\x1f", 2) for row in listed.split("\x1e") if row.strip()]
    return [Unpushed(sha, subject, body) for sha, subject, body in rows]


def base_tips(root: str, base: str) -> tuple[str, ...]:
    """The tips `origin/<base>` had in this clone, newest first, from its reflog (at most BASE_TIPS)."""
    return tips(root, f"refs/remotes/origin/{base}")


def tips(root: str, ref: str) -> tuple[str, ...]:
    """The commits `ref` pointed at in this clone, newest first, from its reflog (at most BASE_TIPS)."""
    listed = git(root, "reflog", "show", "--format=%H", "-n", str(BASE_TIPS), ref, check=False)
    return tuple(dict.fromkeys(line for line in listed.stdout.split() if line)) if listed.returncode == 0 else ()


def track(local: Local, branch: str, remote_head: str, base: Optional[str] = None) -> Track:
    """How the checkout stands against the PR's branch when the two diverged:
      the remote holds the base branch's tip and this checkout does not  -> GitHub rebased it: `plan` syncs
      the remote has commits this checkout lacks by patch, beyond every  -> someone else's commits: `plan` syncs, so
      tip the base had (and, once this checkout rebased onto the base,      they are never pushed over
      every tip this branch had here: its own work before a rebase
      that resolved a conflict)
      otherwise                                                          -> this checkout's own rewrite (a rebase onto
                                                                             the base, an amend): `rewrote`
    A rewrite is pushed with a lease even when no commit is new by patch (a clean rebase)."""
    if local.branch != branch or local.head is None:
        return Track(False, False, False, ())
    if not ok(local.root, "cat-file", "-e", f"{remote_head}^{{commit}}"):
        fetch(local.root, branch)
    known = ok(local.root, "cat-file", "-e", f"{remote_head}^{{commit}}")
    has_remote = known and is_ancestor(local.root, remote_head, local.head)
    behind = known and local.head != remote_head and is_ancestor(local.root, local.head, remote_head)
    unpushed: tuple[Unpushed, ...] = ()
    rewrote = False
    if has_remote and local.head != remote_head:
        listed = out(local.root, "log", "--reverse", "--format=%H%x1f%s%x1f%B%x1e", f"{remote_head}..{local.head}")
        rows = [row.strip("\n").split("\x1f", 2) for row in listed.split("\x1e") if row.strip()]
        unpushed = tuple(Unpushed(sha, subject, body) for sha, subject, body in rows)
    elif known and not has_remote and not behind and base and fetch(local.root, base):
        tip = f"refs/remotes/origin/{base}"
        remote_on, local_on = is_ancestor(local.root, tip, remote_head), is_ancestor(local.root, tip, local.head)
        rebased_here = local_on and not remote_on
        theirs = own_commits(local.root, remote_head, local.head, base, tips(local.root, f"refs/heads/{branch}") if rebased_here else ())
        rewrote = not theirs and not (remote_on and not local_on)
        if rewrote:
            unpushed = tuple(own_commits(local.root, local.head, remote_head, base))
    return Track(True, has_remote, behind, unpushed, rewrote)


def slug(text: str) -> str:
    words = re.sub(r"[^a-z0-9]+", "-", CONVENTIONAL.sub("", text.strip()).lower()).strip("-")
    return words[:SLUG_CHARS].rstrip("-") or "work"


def branch_name(local: Local, title: Optional[str]) -> str:
    """A new branch for work found on the default branch: `land/<slug of the title or of the first changed path>`,
    with a numeric suffix when taken."""
    if title:
        base = slug(title)
    else:
        changed = git(local.root, "status", "--porcelain", "--untracked-files=normal", check=False).stdout.split("\n")
        first = next((line[3:] for line in changed if len(line) > 3), "") or (local.ahead[0] if local.ahead else "")
        base = slug(first)
    taken = {line.strip() for line in out(local.root, "for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads").split("\n")}
    taken |= {line.strip()[len("origin/"):] for line in out(local.root, "for-each-ref", "--format=%(refname:lstrip=2)",
                                                             "refs/remotes/origin").split("\n")}
    name, n = f"land/{base}", 2
    while name in taken:
        name, n = f"land/{base}-{n}", n + 1
    return name


def move_to_branch(local: Local, branch: str) -> None:
    """`git switch -c <branch>`: the uncommitted tree and any local commits come along, file mtimes untouched (seo-page's
    review gate reads them). When the default branch had local commits, point it back at `origin/<default>`, so it never
    diverges from the remote."""
    git(local.root, "switch", "-c", branch)
    if local.ahead and local.default_branch:
        git(local.root, "branch", "-f", local.default_branch, f"refs/remotes/origin/{local.default_branch}")


def checkout(local: Local, branch: str, head: str) -> None:
    """Switch a clean checkout to the PR's branch, created at `head` or fast-forwarded to it."""
    if local.dirty:
        raise WorkspaceError("the working tree has uncommitted changes")
    fetch(local.root, branch)
    if ok(local.root, "rev-parse", "-q", "--verify", f"refs/heads/{branch}"):
        git(local.root, "switch", branch)
        if is_ancestor(local.root, "HEAD", head):
            git(local.root, "merge", "--ff-only", "--quiet", head)
    else:
        git(local.root, "switch", "-c", branch, head)
        git(local.root, "branch", "--quiet", f"--set-upstream-to=origin/{branch}", check=False)


def sync(local: Local, head: str) -> bool:
    """Fast-forward the clean local branch to a remote head the loop produced (`update_branch`). False when local commits
    are in the way, which `plan` turns into a merge instruction."""
    if local.dirty or local.head is None:
        return False
    if not ok(local.root, "cat-file", "-e", f"{head}^{{commit}}") and local.branch:
        fetch(local.root, local.branch)
    if not is_ancestor(local.root, local.head, head):
        return False
    git(local.root, "merge", "--ff-only", "--quiet", head)
    return True


def fork_point(root: str, upstream: str, commit: str) -> Optional[str]:
    """Where `commit` left `upstream` as this clone last saw it move (`git merge-base --fork-point`, which reads the
    remote-tracking branch's reflog): the old tip a rewritten base was at. None when the reflog cannot say."""
    done = git(root, "merge-base", "--fork-point", upstream, commit, check=False)
    return done.stdout.strip() or None if done.returncode == 0 else None


def sync_rewritten(local: Local, branch: str, head: str, base: Optional[str] = None, old_tips: tuple[str, ...] = ()) -> Optional[str]:
    """Bring the clean checkout of `branch` onto `head` after GitHub rebased it: its own commits (by patch, beyond the
    base) are replayed onto `head`, or, when it has none, the branch is reset to `head`. None when done, else why not
    (a conflict puts the branch back where it was)."""
    if local.dirty or local.head is None:
        return "the checkout has uncommitted changes"
    fetch(local.root, branch)
    if base:
        fetch(local.root, base)
    mine = own_commits(local.root, local.head, head, base, old_tips)
    git(local.root, "reset", "--quiet", "--hard", head)
    for commit in mine:
        if git(local.root, "cherry-pick", "--allow-empty", commit.sha, check=False).returncode:
            git(local.root, "cherry-pick", "--abort", check=False)
            git(local.root, "reset", "--quiet", "--hard", local.head)
            return f"this checkout's own commit {commit.sha[:12]} ({commit.subject}) conflicts with {head[:12]}"
    return None


def restack(root: str, head: str, onto: str, upstream: str) -> Optional[str]:
    """The commits of `head` after `upstream`, replayed onto `onto` in a scratch worktree, so the checkout's own branch
    and tree never move. The new head, or None when they conflict (the rebase is aborted)."""
    scratch = tempfile.mkdtemp(prefix="land-restack-")
    try:
        git(root, "worktree", "add", "--quiet", "--detach", scratch, head)
        if git(scratch, "rebase", "--quiet", "--onto", onto, upstream, check=False).returncode:
            git(scratch, "rebase", "--abort", check=False)
            return None
        return out(scratch, "rev-parse", "HEAD")
    finally:
        git(root, "worktree", "remove", "--force", scratch, check=False)
        shutil.rmtree(scratch, ignore_errors=True)


def worktree_of(root: str, branch: str) -> Optional[str]:
    """The worktree that has `branch` checked out, if any."""
    path = None
    for line in out(root, "worktree", "list", "--porcelain").split("\n"):
        if line.startswith("worktree "):
            path = line[len("worktree "):]
        elif line == f"branch refs/heads/{branch}":
            return path
    return None


def fast_forward_default(local: Local, push: bool) -> None:
    """RepoMode.LOCAL_MERGE: move the default branch to `local.head` only if that is a fast-forward of both the local
    and the remote default branch, in the worktree that has it checked out (or as a ref when none does), then push it
    with the user's own login when `push`. Raises when it is not a fast-forward; the agent merges the default branch in
    and runs `next` again."""
    default, head = local.default_branch, local.head
    if not (default and head):
        raise WorkspaceError("no default branch or no commit to land")
    remote = f"refs/remotes/origin/{default}"
    mine = git(local.root, "rev-parse", "-q", "--verify", f"refs/heads/{default}", check=False).stdout.strip()
    for name, ref in ((f"origin/{default}", remote), (default, mine)):
        if ref and not is_ancestor(local.root, ref, head):
            raise WorkspaceError(f"{head[:12]} is not a fast-forward of {name}; merge {name} into {local.branch or 'HEAD'} and run next again")
    if mine != head:
        holder = worktree_of(local.root, default)
        if holder:
            git(holder, "merge", "--ff-only", "--quiet", head)
        else:
            git(local.root, "update-ref", f"refs/heads/{default}", head, *([mine] if mine else []))
    if push:
        git(local.root, "push", "--quiet", "origin", f"{head}:refs/heads/{default}", timeout=FETCH_TIMEOUT_S)


@dataclasses.dataclass(frozen=True)
class Deployed:
    ok: bool
    url: Optional[str]  # the last https URL the command printed
    tail: str           # the last 2000 characters of its output, for the `## Preview` section when it failed


def _run_repo_command(local: Local, command: str, pr: model.PRRef, branch: str, head: str) -> tuple[Optional[int], str, str]:
    """(exit code or None on timeout, stdout, stdout and stderr) of a command from the config, run with the shell in the
    checkout with `LAND_PR`, `LAND_BRANCH`, and `LAND_HEAD` set and `config.preview_timeout_s` to finish."""
    assert local.config is not None
    env = {**os.environ, "LAND_PR": str(pr.number), "LAND_BRANCH": branch, "LAND_HEAD": head}
    try:
        done = subprocess.run(command, shell=True, cwd=local.root, env=env, capture_output=True, text=True,
                              timeout=local.config.preview_timeout_s)
        return done.returncode, done.stdout, done.stdout + done.stderr
    except subprocess.TimeoutExpired as e:
        partial = "".join(part.decode(errors="replace") if isinstance(part, bytes) else part for part in (e.stdout or "", e.stderr or ""))
        return None, "", f"{partial}\n(timed out after {local.config.preview_timeout_s} s)"


@dataclasses.dataclass(frozen=True)
class Removed:
    ok: bool
    tail: str  # the last 2000 characters of its output, for the caller alone


def remove_preview(local: Local, pr: model.PRRef, branch: str, head: str) -> Removed:
    """Run `config.preview_cleanup` for a closed PR from whatever the checkout holds: it takes down a deployed preview
    and needs none of the PR's code. Exit 0 means the preview is gone, already gone included."""
    config = local.config
    if not (config and config.preview_cleanup):
        raise WorkspaceError("this repository's config names no preview_cleanup command")
    code, _, output = _run_repo_command(local, config.preview_cleanup, pr, branch, head)
    return Removed(code == 0, output[-TAIL_CHARS:] if code == 0 else f"{output[-TAIL_CHARS:]}\n(exit {code})" if code is not None else output[-TAIL_CHARS:])


def deploy_preview(local: Local, pr: model.PRRef, branch: str, head: str) -> Deployed:
    """Run `config.preview` (from the default branch, never the working tree) with the shell in `root`, the env
    `LAND_PR`, `LAND_BRANCH`, and `LAND_HEAD` set, and `config.preview_timeout_s` to finish. HEAD and a clean tree are
    read from git right before the command, not taken from `local`, which is a pass old, and again right after it: HEAD
    still `head` and no tracked file changed, so neither another process nor the command itself built something else.
    Untracked output the command leaves (a build folder) is allowed."""
    config = local.config
    if not (config and config.preview):
        raise WorkspaceError("this repository's config names no preview command")

    def at_head(untracked: str) -> bool:
        now = git(local.root, "rev-parse", "-q", "--verify", "HEAD^{commit}", check=False).stdout.strip()
        return now == head and not out(local.root, "status", "--porcelain", f"--untracked-files={untracked}")

    if not at_head(untracked="normal"):
        raise WorkspaceError(f"the preview must be built from a clean checkout of {head[:12]}")
    code, stdout, output = _run_repo_command(local, config.preview, pr, branch, head)
    urls = URL.findall(stdout) or URL.findall(output)
    if not at_head(untracked="no"):
        raise WorkspaceError(f"the checkout moved off a clean {head[:12]} while the preview built; it is not a preview of that commit")
    tail = output[-TAIL_CHARS:]
    if code == 0 and urls:
        return Deployed(True, urls[-1], tail)
    return Deployed(False, None, tail if code == 0 else f"{tail}\n(exit {code})" if code is not None else tail)
