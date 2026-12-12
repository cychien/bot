"""Land's whole view of the preview runtime: the `skit preview` command and the one JSON line each call prints.

The runtime is the box's TypeScript (`services/box/src/preview/`); its `wire.ts` is this module's other half, and one
fixture both suites parse holds the two equal. Land never reads `.preview/app.json`, the runtime's state files, or a path
under /srv/preview: it asks here and gets domain types back.
"""
from __future__ import annotations

import contextlib
import dataclasses
import fcntl
import hashlib
import json
import pathlib
import shutil
import subprocess
from typing import Callable, Iterator, Literal, Optional, Union

from . import preview_request

COMMAND = ("skit", "preview")
EXIT_FAILED, EXIT_USAGE, EXIT_UNAVAILABLE = 1, 2, 3
UP_TIMEOUT_S = 20 * 60     # a cold `npm ci` and the runtime's own 180 s wait for health
SHOOT_TIMEOUT_S = 10 * 60
PROOF_NUMBER = 900_000_000
SWEEP_TIMEOUT_S = 5 * 60
LOCKS = pathlib.Path.home() / ".agents" / "preview" / "locks"
Stage = Literal["contract", "export", "install", "boot", "health", "browser"]


class RuntimeBroken(Exception):
    """The runtime ran and answered something this module cannot read, or ran past its time: a bug or a hung Sprite,
    never a preview that failed."""


@dataclasses.dataclass(frozen=True)
class Target:
    name: str
    service: str
    url: str
    waiting: tuple[str, ...] = ()  # test keys with no value on this Sprite: their services ran switched off


@dataclasses.dataclass(frozen=True)
class Booted:
    """Every target of the head healthy at its revision. `targets[0]` is the one a bare shot path means."""

    head: str
    targets: tuple[Target, ...]
    ready_ms: int


@dataclasses.dataclass(frozen=True)
class Failed:
    stage: Stage
    target: Optional[str]
    summary: str
    log: tuple[str, ...] = ()  # for the agent's terminal only: it may hold a test value, so it is never posted


@dataclasses.dataclass(frozen=True)
class Unavailable:
    """This machine serves no previews: `skit` or the box is not here (a laptop), or the Sprite lacks its `preview` user."""

    why: str


@dataclasses.dataclass(frozen=True)
class Shot:
    name: str
    path: str
    file: pathlib.Path  # a PNG the runtime's own side wrote under ~/.agents/preview/shots


@dataclasses.dataclass(frozen=True)
class Photographed:
    head: str
    landing_url: str
    named: tuple[Shot, ...]
    smoke: tuple[Shot, ...]
    failures: tuple[str, ...] = ()


Up = Union[Booted, Failed, Unavailable]
Shoot = Union[Photographed, Failed, Unavailable]


def _failed(answer: dict) -> Failed:
    try:
        failed = answer["failed"]
        return Failed(failed["stage"], failed.get("target"), str(failed["summary"]), tuple(map(str, failed.get("log") or ())))
    except (KeyError, TypeError) as e:
        raise RuntimeBroken(f"the preview runtime answered an unreadable failure: {e}") from None


class Runtime:
    """`run` and `which` are subprocess.run and shutil.which, replaced in tests."""

    def __init__(self, run: Callable = subprocess.run, which: Callable = shutil.which, locks: pathlib.Path = LOCKS):
        self._run, self._which, self._locks = run, which, locks

    @contextlib.contextmanager
    def hold(self, repo_dir: str, pr: int) -> Iterator[None]:
        """One pull request's preview work at a time on this machine, so an older head's boot never lands after a newer
        one's."""
        self._locks.mkdir(parents=True, exist_ok=True, mode=0o700)
        name = f"land-{hashlib.sha256(repo_dir.encode()).hexdigest()[:12]}-{int(pr)}.lock"
        with open(self._locks / name, "a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            yield

    def _call(self, args: tuple[str, ...], timeout: float, stdin: Optional[str] = None) -> Union[dict, Unavailable]:
        """The JSON object one `skit preview <args>` printed, whatever its exit code among 0, 1, and 3.

        `skit` not on PATH, or exit EXIT_UNAVAILABLE   -> Unavailable(the runtime's own words)
        a timeout, EXIT_USAGE, any other exit code, or a last stdout line that is not a JSON object -> RuntimeBroken
        stderr goes to this process's stderr as it comes: it is the runtime talking to the person at the terminal."""
        if self._which(COMMAND[0]) is None:
            return Unavailable(f"`{COMMAND[0]}` is not on this machine's PATH, so it serves no previews")
        try:
            done = self._run([*COMMAND, *args], input=stdin, capture_output=False, stdout=subprocess.PIPE, text=True,
                             timeout=timeout)
        except subprocess.TimeoutExpired:
            raise RuntimeBroken(f"`{' '.join((*COMMAND, args[0]))}` ran past {int(timeout)} s") from None
        except OSError as e:
            return Unavailable(f"`{COMMAND[0]}` could not start: {e}")
        lines = [line for line in (done.stdout or "").split("\n") if line.strip()]
        try:
            answer = json.loads(lines[-1]) if lines else None
        except ValueError:
            answer = None
        if done.returncode not in (0, EXIT_FAILED, EXIT_UNAVAILABLE) or not isinstance(answer, dict):
            raise RuntimeBroken(f"`{' '.join((*COMMAND, args[0]))}` exited {done.returncode} with "
                                f"{'no JSON object' if not isinstance(answer, dict) else 'a usage error'}")
        if done.returncode == EXIT_UNAVAILABLE:
            return Unavailable(str(answer.get("unavailable") or "this machine serves no previews"))
        return answer

    def up(self, repo_dir: str, pr: int, head: str, tree: Optional[str] = None) -> Up:
        """`skit preview up <repo_dir> <pr> --head <head> [--tree <tree>]`: every target the head declares (or the folder
        `tree`, make-preview's proof of a staged tree), booted and public. Idempotent in the runtime: a head already live
        answers at once."""
        answer = self._call(("up", repo_dir, str(pr), "--head", head, *(("--tree", tree) if tree else ())), UP_TIMEOUT_S)
        if isinstance(answer, Unavailable):
            return answer
        if "failed" in answer:
            return _failed(answer)
        try:
            targets = tuple(Target(str(t["name"]), str(t["service"]), str(t["url"]), tuple(map(str, t.get("waiting") or ())))
                            for t in answer["targets"])
            booted = Booted(str(answer["head"]), targets, int(answer["ready_ms"]))
        except (KeyError, TypeError, ValueError) as e:
            raise RuntimeBroken(f"`skit preview up` answered an unreadable result: {e}") from None
        if booted.head != head or not targets:
            raise RuntimeBroken(f"`skit preview up` booted {booted.head[:12]} with {len(targets)} target(s), not {head[:12]}")
        return booted

    def shoot(self, repo_dir: str, pr: int, head: str, request: preview_request.PreviewRequest, tree: Optional[str] = None) -> Shoot:
        """`skit preview shoot <repo_dir> <pr> --head <head> [--tree <tree>]` with the request's shots and session as JSON
        on stdin (the codec's block never leaves land). The contract comes from `tree` when given, as `up` booted it. The
        runtime adds every scenario's smoke page itself."""
        asked = {"session": request.session,
                 "shots": [{"target": s.target, "path": s.path, "selector": s.selector} for s in preview_request.shots_of(request)]}
        answer = self._call(("shoot", repo_dir, str(pr), "--head", head, *(("--tree", tree) if tree else ())), SHOOT_TIMEOUT_S,
                            json.dumps(asked))
        if isinstance(answer, Unavailable):
            return answer
        if "failed" in answer:
            return _failed(answer)
        try:
            def shots(key: str) -> tuple[Shot, ...]:
                return tuple(Shot(str(s["name"]), str(s["path"]), pathlib.Path(str(s["file"]))) for s in answer[key])
            return Photographed(str(answer["head"]), str(answer["landing_url"]), shots("named"), shots("smoke"),
                                tuple(map(str, answer.get("failures") or ())))
        except (KeyError, TypeError, ValueError) as e:
            raise RuntimeBroken(f"`skit preview shoot` answered an unreadable result: {e}") from None

    def down(self, repo_dir: str, pr: int) -> Optional[Unavailable]:
        """`skit preview down <repo_dir> <pr>`: the pull request's services, files, and state gone."""
        answer = self._call(("down", repo_dir, str(pr)), SWEEP_TIMEOUT_S)
        return answer if isinstance(answer, Unavailable) else None

    def sweep(self, repo_dir: str, keep: frozenset[int]) -> Union[tuple[int, ...], Unavailable]:
        """`skit preview sweep <repo_dir> --keep <n,...>`: the pull requests whose previews it took down. make-preview's
        proof is always kept: it takes itself down."""
        kept = keep | {PROOF_NUMBER}
        answer = self._call(("sweep", repo_dir, "--keep", ",".join(str(n) for n in sorted(kept))), SWEEP_TIMEOUT_S)
        if isinstance(answer, Unavailable):
            return answer
        try:
            return tuple(sorted({int(row["pr"]) for row in answer["down"]}))
        except (KeyError, TypeError, ValueError) as e:
            raise RuntimeBroken(f"`skit preview sweep` answered an unreadable result: {e}") from None
