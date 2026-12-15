"""The local runner: the owner's machine taking the land relay's inbox of work that needs an agent.

    relay inbox --long poll--> serve --> work(item): next --> done: ack
                                              |
                                              +--> a fix or a commit is asked: start the agent in the slot's clone,
                                                   then next again: done -> ack, still asked -> release

It holds no decision of its own: `steward.advance` decides what a pull request needs, as it does for a session, and
the agent it starts lands through `land.py next` under a session marker the runner writes first (`mode.start_runner`),
bound to the item's stack and never carrying a review waiver. An item is acked only when a `next` the runner ran
itself no longer asks for a fix, because an agent's exit code says nothing (0 even when a hook denied its push).

Each slot has its own clone under `~/.agents/land-runner/clones/`, made with `--reference` to the checkout the owner
mapped, so the runner never moves the owner's branches or trees and two slots never share a work tree.
"""
from __future__ import annotations

import contextlib
import dataclasses
import fcntl
import hashlib
import json
import re
import os
import pathlib
import shlex
import signal
import subprocess
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from typing import Callable, Optional

from . import by_hand, github, mode, model, paths, siblings, steward, workspace

SLOTS = 2
REPOS_LIMIT = 50   # the relay's cap on one take's repository filter
WAIT_S = 50
RENEW_S = 5 * 60
END_S = 10
LEASE_S = 15 * 60 - 60   # the relay's lease, less a minute for the clocks and the request that took it
BUSY_S = 60
LIMITED_S = 30 * 60
TRIES_PER_ASK = 2    # agents that ran to their end and left one ask as it was, before it is left for the owner
STOP_S = 3600        # how long a stop the runner could not close yet still applies
LIMIT = re.compile(r"you(?:'|\u2019)ve (?:hit|reached) your [^\n]{0,40}?limit|you(?:'|\u2019)re out of (?:usage )?credits"
                   r"|usage limit reached|limit resets at", re.I)
BACKOFF_MAX_S = 30
DRAIN_POLL_S = 5     # how often a drain with work in flight looks for more
AGENT = ("claude", "-p", "--session-id", "{session}", "{prompt}")
MERGED = "{pr} merged: {url}. Carry on with what waited on it."
LAND_SCRIPT = pathlib.Path(__file__).resolve().parent.parent / "land.py"
PROMPT = """/auto Land {url}. `land.py next` stopped on this:

{instruction}

Do what it asks in this checkout ({clone}), commit the whole change, and run
  python3 {land} --session claude:{session} next {ref}
until it no longer asks for a fix. Never approve a pull request and never waive a review."""


def home() -> pathlib.Path:
    return pathlib.Path(os.environ.get("LAND_RUNNER_HOME") or pathlib.Path.home() / ".agents" / "land-runner")


@dataclasses.dataclass(frozen=True)
class Config:
    """`~/.agents/land/runner.json`, written by `land.py runner install --apply` (the owner's act)."""

    relay: str                           # the land relay's URL
    repos: dict[str, str]                # "<owner>/<name>" -> the owner's checkout it clones from
    agent: tuple[str, ...] = AGENT       # argv with {session} and {prompt}
    slots: int = SLOTS

    def to_json(self) -> dict:
        return {"relay": self.relay, "repos": dict(sorted(self.repos.items())), "agent": list(self.agent), "slots": self.slots}


def config_path() -> pathlib.Path:
    from . import paths
    return paths.home() / "runner.json"


def decode(data: object) -> Config:
    """A Config from runner.json, or ValueError naming what is wrong: the one place the file is checked."""
    if not isinstance(data, dict):
        raise ValueError("runner.json is not a JSON object")
    relay, repos, agent, slots = data.get("relay"), data.get("repos"), data.get("agent", list(AGENT)), data.get("slots", SLOTS)
    if not (isinstance(relay, str) and safe_relay(relay)):
        raise ValueError("relay must be the land relay's https URL (or http://127.0.0.1:<port> for a local one)")
    if not (isinstance(repos, dict) and repos and all(isinstance(k, str) and "/" in k and isinstance(v, str) for k, v in repos.items())):
        raise ValueError('repos must map "<owner>/<name>" to a checkout path')
    if len(repos) > REPOS_LIMIT:
        raise ValueError(f"repos maps {len(repos)} repositories; one runner serves at most {REPOS_LIMIT}")
    if not (isinstance(agent, list) and agent and all(isinstance(a, str) for a in agent) and os.path.basename(agent[0]) == "claude"
            and "{prompt}" in agent and "{session}" in agent):
        raise ValueError("agent must be a claude argv holding {session} and {prompt}, so the runner's session marker is the "
                         "session the agent runs as")
    if not (isinstance(slots, int) and not isinstance(slots, bool) and 1 <= slots <= 8):
        raise ValueError("slots must be a whole number from 1 to 8")
    return Config(relay.rstrip("/"), dict(repos), tuple(agent), slots)


def safe_relay(url: str) -> bool:
    """https to any host, or plain http to 127.0.0.1 exactly: the machine token travels in every request."""
    parsed = urllib.parse.urlsplit(url)
    if parsed.username or parsed.password or not parsed.hostname:
        return False
    return parsed.scheme == "https" or (parsed.scheme == "http" and parsed.hostname == "127.0.0.1")


def install_config(relay: Optional[str], pairs) -> Config:
    """The Config `runner install` writes, or ValueError naming what is wrong with the owner's arguments: each
    `<owner>/<name>=<path>` a repository's own checkout (a linked worktree cannot be a clone's `--reference`). A
    hand-set agent and slot count in the runner.json already there are kept."""
    repos = {}
    for pair in pairs:
        if "=" not in pair:
            raise ValueError(f"--repo {pair}: give it as <owner>/<name>=<path to its checkout>")
        name, path = pair.split("=", 1)
        if by_hand.config(model.Repo.parse(name)):
            raise ValueError(f"--repo {pair}: {name} is on {by_hand.KEY} in {paths.config()}; the runner lands only the bot's "
                             "pull requests, and that repository merges by hand")
        try:
            repos[name] = checkout_of(name, path)
        except ValueError as e:
            raise ValueError(f"--repo {pair}: {e}") from None
    if not relay:
        raise ValueError("--relay <the land relay's URL> is required")
    kept = {}
    try:
        before = load()
        kept = {"agent": list(before.agent), "slots": before.slots}
    except (OSError, ValueError):
        pass
    return decode({"relay": relay, "repos": repos, **kept})


def load() -> Config:
    return decode(json.loads(config_path().read_text()))


def checkout_of(name: str, path: str) -> str:
    """The resolved main checkout of `name` at `path`, or ValueError: a linked worktree cannot be a clone's `--reference`."""
    where = pathlib.Path(path).expanduser().resolve()
    if not (where / ".git").exists():
        raise ValueError(f"{where} is not a git checkout")
    if (where / ".git").is_file():
        raise ValueError(f"{where} is a linked worktree; name the main checkout of {name}, which a clone can reference")
    return str(where)


def add_repo(repo: model.Repo, path: str, relay: Optional[str] = None) -> Optional[str]:
    """Map `repo` to its checkout in an installed runner's runner.json; the line saying so, or None when no runner is
    installed or it maps `repo` already. The runner reads the map again for each item, so no restart is needed. With
    `relay`, the one runner.json a bot's Sprite has is made when it has none yet: the owner's `/land-setup` is the act
    that installs it, and the box tells the Desk of the repository as soon as the file changes."""
    try:
        config = load()
    except FileNotFoundError:
        if relay is None:
            return None
        config = Config(relay.rstrip("/"), {})
    if repo.slug in config.repos:
        return None
    save(dataclasses.replace(config, repos={**config.repos, repo.slug: checkout_of(repo.slug, path)}))
    return f"runner: lands {repo.slug} from {config_path()} now, cloning {path}"


def save(config: Config) -> None:
    """Write runner.json, or ValueError when `decode` would refuse it, so no writer leaves a file the runner cannot load."""
    decode(config.to_json())
    target = config_path()
    target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    tmp = target.with_name(f".{target.name}.{os.getpid()}.tmp")
    tmp.write_text(json.dumps(config.to_json(), indent=2) + "\n")
    os.replace(tmp, target)


# --- the relay's inbox ----------------------------------------------------------------------------------------------------


@dataclasses.dataclass(frozen=True)
class Item:
    id: str
    pr: model.PRRef
    reasons: tuple[str, ...]


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """The relay never redirects, and urllib would carry the machine token to wherever a redirect points."""

    def redirect_request(self, *args, **kwargs):
        return None


_OPENER = urllib.request.build_opener(_NoRedirect)


class Inbox:
    """The relay's runner API under this machine's gateway token (the relay checks it with the gateway)."""

    def __init__(self, relay: str, token: Optional[str] = None, send: Optional[Callable] = None):
        self.relay = relay.rstrip("/")
        self.fixed_token = token
        self.send = send or self._urlopen

    def token(self) -> str:
        """This machine's gateway token, read again for every request, so a rotated token is picked up."""
        found = self.fixed_token or (siblings.gateway().config() or (None, None))[1]
        if not found:
            raise ConnectionError("this machine has no gateway token (guard.py gateway connect)")
        return found

    def _urlopen(self, method: str, url: str, body: Optional[bytes], timeout: float) -> tuple[int, str]:
        request = urllib.request.Request(url, data=body, method=method, headers={
            "Authorization": f"Bearer {self.token()}", "Content-Type": "application/json", "User-Agent": "land-runner"})
        try:
            with _OPENER.open(request, timeout=timeout) as response:
                return response.status, response.read().decode()
        except urllib.error.HTTPError as e:
            return e.code, e.read().decode(errors="replace")

    def take(self, wait_s: int, limit: int, repos: tuple[str, ...] = ()) -> list[Item]:
        """Up to `limit` items, waiting up to `wait_s` for one; with `repos`, only items of those repositories."""
        only = "".join(f"&repo={urllib.parse.quote(r, safe='/')}" for r in repos)
        status, text = self.send("GET", f"{self.relay}/v1/inbox?wait={wait_s}&limit={limit}{only}", None, wait_s + 15)
        if status == 401:
            raise ConnectionError("the relay refused this machine's gateway token: reconnect it with guard.py gateway connect")
        if status != 200:
            raise ConnectionError(f"the relay answered {status}: {text[:200]}")
        items = []
        for raw in json.loads(text).get("items", []):
            owner, name = raw["repo"].split("/", 1)
            items.append(Item(raw["id"], model.PRRef(model.Repo(owner, name), int(raw["number"])), tuple(raw.get("reasons", []))))
        return items

    def _post(self, item: Item, verb: str, body: Optional[dict] = None) -> int:
        url = f"{self.relay}/v1/inbox/{urllib.parse.quote(item.id, safe='')}/{verb}"
        status, _ = self.send("POST", url, json.dumps(body or {}).encode(), 30)
        return status

    def ack(self, item: Item) -> bool:
        return self._post(item, "ack") == 204

    def release(self, item: Item, not_before: float) -> bool:
        return self._post(item, "release", {"not_before": not_before}) == 204

    def renew(self, item: Item) -> Optional[bool]:
        """True when renewed; False once the relay says the lease ran out or another runner holds the item, when the
        work must stop writing for it; None when the relay could not be asked (asleep, offline), which is tried again."""
        try:
            status = self._post(item, "renew")
        except (OSError, ConnectionError):
            return None
        return True if status == 204 else False if status in (404, 409) else None


# --- slots -----------------------------------------------------------------------------------------------------------------


class Slots:
    """At most `size` items at once, and one per stack (or per PR, for one in no stack): a fix on one layer moves the
    layers above it, so two agents must never work one stack. Each held key owns a slot number, which names its clone."""

    def __init__(self, size: int):
        self.size, self.lock, self.held = size, threading.Lock(), {}

    def free(self) -> int:
        with self.lock:
            return self.size - len(self.held)

    def take(self, key: str) -> Optional[int]:
        with self.lock:
            if key in self.held or len(self.held) >= self.size:
                return None
            slot = min(set(range(self.size)) - set(self.held.values()))
            self.held[key] = slot
            return slot

    def give_back(self, key: str) -> None:
        with self.lock:
            self.held.pop(key, None)


def clone(config: Config, repo: model.Repo, slot: int) -> str:
    """The slot's own clone of `repo`, made once with `--reference` to the owner's checkout (objects shared, nothing of
    theirs moved) and fetched before each use. The checkout comes from runner.json as it is now, so a repository setup
    added since the runner started is found; `config`'s map when the file cannot be read."""
    try:
        repos = load().repos
    except (OSError, ValueError):
        repos = config.repos
    source = next((path for name, path in repos.items() if name.lower() == repo.slug.lower()), None)
    if source is None:
        raise steward.StewardError(f"runner.json maps no checkout for {repo.slug}")
    target = home() / "clones" / paths.segment(repo.owner) / paths.segment(repo.name) / str(slot)
    if not (target / ".git").exists():
        target.parent.mkdir(parents=True, exist_ok=True)
        url = workspace.out(source, "remote", "get-url", "origin")
        workspace.git(str(target.parent), "clone", "--quiet", "--reference", source, url, str(target), timeout=workspace.FETCH_TIMEOUT_S)
    workspace.git(str(target), "fetch", "--quiet", "--prune", "origin", timeout=workspace.FETCH_TIMEOUT_S)
    clean(str(target))
    return str(target)


def clean(where: str) -> None:
    """Leave nothing of the last item: no operation in progress, no other worktree, no tree changes, no untracked files,
    no local branch (so work an agent made and the owner stopped is never pushed by a later `next`), on a detached HEAD."""
    for operation in ("rebase", "cherry-pick", "merge", "am"):
        workspace.git(where, operation, "--abort", check=False)
    listed = workspace.out(where, "worktree", "list", "--porcelain").split("\n")
    for other in [line[len("worktree "):] for line in listed if line.startswith("worktree ")][1:]:
        workspace.git(where, "worktree", "remove", "--force", "--force", other, check=False)
    workspace.git(where, "worktree", "prune")
    workspace.git(where, "checkout", "--quiet", "--detach", check=False)
    workspace.git(where, "reset", "--quiet", "--hard")
    workspace.git(where, "clean", "-qfdx")
    branches = [b for b in workspace.out(where, "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n") if b]
    if branches:
        workspace.git(where, "branch", "--quiet", "-D", *branches)


class LeaseLost(Exception):
    """The relay said the item's lease is gone while the runner worked on it: nothing more is written for it."""


def needs_agent(plan: model.Plan) -> bool:
    return isinstance(plan.instruction, (model.Fix, model.Commit))


def stop_path(pr: model.PRRef) -> pathlib.Path:
    """Under land's state folder, which the hooks keep every agent's tools from writing: only `runner stop` does."""
    return paths.home() / "runner-stop" / paths.segment(pr.repo.owner) / paths.segment(pr.repo.name) / str(pr.number)


@contextlib.contextmanager
def only_runner():
    """Hold the machine's one runner lock while serving: two runners would hand one slot clone to two agents. OSError
    names the one already running."""
    home().mkdir(parents=True, exist_ok=True)
    with open(home() / "runner.lock", "a+") as handle:
        try:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            handle.seek(0)
            raise OSError(f"another runner already serves this machine (pid {handle.read().strip() or 'unknown'}); "
                          "stop it before running a second") from None
        handle.seek(0)
        handle.truncate()
        handle.write(str(os.getpid()))
        handle.flush()
        try:
            yield
        finally:
            fcntl.flock(handle, fcntl.LOCK_UN)


@dataclasses.dataclass(frozen=True)
class Ask:
    """What `next` asked an agent: on which pull request, at which head, and a digest of the instruction there. A new
    head, a new failure, or a new comment is a new ask."""

    pr: str
    head: str
    digest: str


def ask(result: steward.Result) -> Optional[Ask]:
    if not needs_agent(result.plan):
        return None
    where, head = (result.snap.ref.text, result.snap.head) if result.snap else ("", "")
    return Ask(where, head, hashlib.sha256(f"{head}\n{result.plan.instruction!r}".encode()).hexdigest()[:16])


def tries(asked: Ask) -> int:
    """Agents that ran to their end on `asked` and left its pull request's head where it was, from the runner's record."""
    entry = _tries_record().get(asked.pr) or {}
    return entry.get("count", 0) if entry.get("ask") == asked.digest else 0


def add_try(asked: Ask) -> int:
    """Count one more agent that left `asked`'s head where it was; the new count. Slot threads share the file."""
    with _tries_lock():
        record = _tries_record()
        count = tries(asked) + 1
        record[asked.pr] = {"ask": asked.digest, "count": count}
        target = home() / "tries.json"
        tmp = target.with_name(f".tries.{os.getpid()}.{threading.get_ident()}.tmp")
        tmp.write_text(json.dumps(record, indent=2) + "\n")
        os.replace(tmp, target)
        return count


def _tries_record() -> dict:
    try:
        found = json.loads((home() / "tries.json").read_text())
        return found if isinstance(found, dict) else {}
    except (OSError, ValueError):
        return {}


@contextlib.contextmanager
def _tries_lock():
    home().mkdir(parents=True, exist_ok=True)
    with open(home() / "tries.lock", "a") as handle:
        fcntl.flock(handle, fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(handle, fcntl.LOCK_UN)


def headline(instruction: str) -> str:
    """The line of `next`'s instruction that says what the agent is asked to do, for the owner's chat."""
    lines = [line.strip() for line in instruction.splitlines() if line.strip()]
    asked = next((line for line in lines if line.startswith(("Fix round", "Commit needed"))), lines[-1] if lines else "a fix")
    return asked if len(asked) <= 300 else asked[:299] + "…"


def print_event(event: dict) -> None:
    """One owner-visible event as a JSON line on stdout, which the box carries to the bot's chat. A box that
    already exited loses it, as it would lose any frame it had not journaled."""
    try:
        print(json.dumps({"land": event}), flush=True)
    except BrokenPipeError:
        pass


@dataclasses.dataclass
class Runner:
    """One runner process. Every seam a test replaces is a field: the inbox, `next`, the agent's process, the clock, and
    where owner-visible events go (nowhere, unless `--events` prints them for the box)."""

    config: Config
    inbox: Inbox
    log: Callable[[str], None] = print
    advance: Callable = steward.advance
    spawn: Callable = subprocess.Popen
    clock: Callable[[], float] = time.time
    sleep: Callable[[float], None] = time.sleep
    stack_of: Optional[Callable[[model.PRRef], tuple[str, tuple[model.PRRef, ...]]]] = None
    event: Callable[[dict], None] = lambda event: None
    halt: threading.Event = dataclasses.field(default_factory=threading.Event)
    sweep: Callable[[dict], int] = lambda repos: 0   # previews.sweep on a Sprite: closed pull requests lose their previews

    def __post_init__(self):
        self.slots = Slots(self.config.slots)
        self.started: set[str] = set()
        self.agents: set = set()

    def shut_down(self) -> None:
        """SIGTERM's handler: take nothing more, and SIGTERM each running agent's group now, even while its thread waits
        on the relay. Each thread then hands its item back."""
        self.halt.set()
        for process in list(self.agents):
            self._signal(process, signal.SIGTERM)

    def tell(self, kind: str, pr: model.PRRef, text: str) -> None:
        (self.started.add if kind == "started" else self.started.discard)(pr.text)
        self.event({"id": str(uuid.uuid4()), "kind": kind, "pr": pr.text, "text": text})

    def repos(self) -> tuple[str, ...]:
        """The repositories this runner has a checkout for, from runner.json as it is now (`config`'s when unreadable)."""
        try:
            return tuple(sorted(load().repos))
        except (OSError, ValueError):
            return tuple(sorted(self.config.repos))

    def key(self, pr: model.PRRef) -> tuple[str, tuple[model.PRRef, ...]]:
        """(the slot key, the PR numbers of its stack): one GitHub read, for the stack this item's PR is a layer of."""
        if self.stack_of:
            return self.stack_of(pr)
        snap = github.Bot(pr.repo).snapshot(pr.number, ())
        if snap.stack is None:
            return f"{pr.repo.slug}#{pr.number}", (pr,)
        return f"{pr.repo.slug}/stack/{snap.stack.number}", tuple(model.PRRef(pr.repo, layer.number) for layer in snap.stack.layers)

    def work(self, item: Item) -> None:
        """One item, start to end: its stack's slot, `next`, and an agent only when `next` asks for a fix or a commit.
        Any failure hands the item back for a later try; nothing is left leased for the lease's whole length."""
        key = None
        try:
            if "merged" in item.reasons:
                self._merged(item)
                return
            key, scope = self.key(item.pr)
            slot = self.slots.take(key)
            if slot is None:
                key = None
                self.inbox.release(item, self.clock() + BUSY_S)
                return
            self._work(item, slot, scope)
        except LeaseLost as e:
            self.log(f"{e}; nothing more is written for it")
        except Exception as e:
            self.log(f"{item.pr.text}: {type(e).__name__}: {e}; handed back for a later try")
            try:
                self.inbox.release(item, self.clock() + BUSY_S)
            except Exception as again:
                self.log(f"{item.pr.text}: could not hand it back ({again}); its lease runs out by itself")
        finally:
            if item.pr.text in self.started:
                self._interrupted(item, "its run ended early")
            if key is not None:
                self.slots.give_back(key)

    def _merged(self, item: Item) -> None:
        """A merged pull request needs no agent. Each chat session that landed it and ended its turn to wait is told, so
        the bot's chat resumes it; the event id is the same for every handout, so the chat tells a session once."""
        for session in mode.waiting_on("claude", item.pr):
            self.event({"id": f"merged:{item.pr.text}:{session}", "kind": "merged", "pr": item.pr.text, "session": session,
                        "text": MERGED.format(pr=item.pr.text, url=item.pr.url)})
        self.inbox.ack(item)

    def _next(self, where: str, item: Item, caller: Optional[tuple[str, str]], restack: bool) -> tuple[Optional[str], Optional[Ask]]:
        """(the instruction for an agent, its ask), or (None, None) when `next` asks no agent. A stacked layer the
        runner cannot rebase by itself is asked of an agent like a fix. The lease is renewed while it runs (a fix
        can take minutes); a lease the relay says is gone raises LeaseLost."""
        say = lambda line: self.log(f"{item.pr.text}: {line}")
        with self._renewing(item) as lost:
            try:
                result = self.advance(where, steward.Request(pr=item.pr, restack=restack), caller, say=say)
            except steward.RestackConflict as e:
                return str(e), Ask(item.pr.text, e.head, hashlib.sha256(f"{e.head}\n{e}".encode()).hexdigest()[:16])
            finally:
                if lost.is_set():
                    raise LeaseLost(f"{item.pr.text}: the relay took the lease back while next ran")
        asked = ask(result)
        return (steward.render(result) if asked else None), asked

    @contextlib.contextmanager
    def _renewing(self, item: Item):
        """Renew the item's lease every RENEW_S in the background; the event is set once the relay says it is gone."""
        lost, done = threading.Event(), threading.Event()

        def renew() -> None:
            while not done.wait(RENEW_S):
                if self.inbox.renew(item) is False:
                    lost.set()
                    return

        thread = threading.Thread(target=renew, daemon=True)
        thread.start()
        try:
            yield lost
        finally:
            done.set()

    def _work(self, item: Item, slot: int, scope: tuple[model.PRRef, ...]) -> None:
        where = clone(self.config, item.pr.repo, slot)
        started = self.clock()
        instruction, before = self._next(where, item, None, "restack" in item.reasons)
        if before is None:
            self.inbox.ack(item)
            return
        if tries(before) >= TRIES_PER_ASK:
            self._leave(item, before)
            return
        mark = self.stopped(scope, started)
        if mark is not None:
            self._close_stopped(item, mark)
            return
        if self.halt.is_set():
            self.inbox.release(item, self.clock())
            return
        session = str(uuid.uuid4())
        self.tell("started", item.pr, f"{item.pr.text}: {headline(instruction)} An agent is working on it (attempt "
                                      f"{tries(before) + 1} of {TRIES_PER_ASK}). {item.pr.url}")
        mode.start_runner("claude", session, item.pr, scope)
        prompt = PROMPT.format(url=item.pr.url, instruction=instruction, clone=where, land=LAND_SCRIPT,
                               ref=item.pr.text, session=session)
        argv = [part.format(session=session, prompt=prompt) for part in self.config.agent]
        self.log(f"{item.pr.text}: starting {shlex.join(argv[:3])} ... in {where}")
        try:
            output = self._run_agent(item, scope, argv, where, started)
        except OSError as e:
            self.log(f"{item.pr.text}: the agent could not start ({e}); handed back for {LIMITED_S // 60} minutes")
            self.tell("no-start", item.pr, f"{item.pr.text}: the agent could not start ({e}); it is tried again in "
                                           f"{LIMITED_S // 60} minutes.")
            self.inbox.release(item, self.clock() + LIMITED_S)
            return
        if output is None:
            return
        if LIMIT.search(output[-2000:]):
            self.log(f"{item.pr.text}: the agent hit its usage limit; handed back for after it resets")
            self.tell("limited", item.pr, f"{item.pr.text}: the agent hit the usage limit; it is tried again in "
                                          f"{LIMITED_S // 60} minutes.")
            self.inbox.release(item, self.clock() + LIMITED_S)
            return
        if self.inbox.renew(item) is not True:
            self.log(f"{item.pr.text}: the relay did not renew the lease after the agent; nothing more is written for it")
            self._interrupted(item, "its hold on this work ran out")
            return
        _, after = self._next(where, item, ("claude", session), False)
        if after is None:
            self.tell("fixed", item.pr, f"{item.pr.text}: the agent's fix is pushed, and land watches the pull request again. "
                                        f"{item.pr.url}")
            self.inbox.ack(item)
        elif after.head == before.head and add_try(before) >= TRIES_PER_ASK:
            self.tell("left", item.pr, f"{item.pr.text}: {TRIES_PER_ASK} agents could not move it, so it is left for you "
                                       f"until GitHub shows something new. {item.pr.url}")
            self._leave(item, before)
        else:
            done = "pushed a change, and the pull request still needs work" if after.head != before.head else "left it unchanged"
            self.tell("again", item.pr, f"{item.pr.text}: the agent {done}; another agent takes it next.")
            self.inbox.release(item, self.clock() + BUSY_S)

    def _leave(self, item: Item, asked: Ask) -> None:
        """Close the item: the relay offers the pull request again on its next event, and only a new ask starts an agent."""
        self.log(f"{item.pr.text}: {TRIES_PER_ASK} agents left {asked.pr} at {asked.head[:12]} with what next asks; left for "
                 f"the owner until GitHub shows something new")
        self.inbox.ack(item)

    def stopped(self, scope: tuple[model.PRRef, ...], since: float) -> Optional[pathlib.Path]:
        """The stop file the owner left with `runner stop` on a PR of this item's stack since its work began, or in the
        last STOP_S (one whose item could not be closed then). An older one is removed."""
        for pr in scope:
            path = stop_path(pr)
            try:
                if path.stat().st_mtime >= min(since, self.clock() - STOP_S):
                    return path
                path.unlink(missing_ok=True)
            except OSError:
                continue
        return None

    def _close_stopped(self, item: Item, mark: pathlib.Path) -> None:
        """The owner's stop closes the item; the stop file stays until the relay took the close, so a stop is never
        spent on an item that comes back."""
        try:
            closed = self.inbox.ack(item)
        except (OSError, ConnectionError):
            closed = False
        self.tell("stopped", item.pr, f"{item.pr.text}: stopped by you; it is left for you. {item.pr.url}")
        if closed:
            mark.unlink(missing_ok=True)
            self.log(f"{item.pr.text}: stopped by the owner")
        else:
            self.log(f"{item.pr.text}: stopped by the owner; the relay did not take the close, so the stop holds for its next handout")

    def _run_agent(self, item: Item, scope: tuple[model.PRRef, ...], argv: list[str], where: str, started: float) -> Optional[str]:
        """The agent's output, or None when the lease was lost or the owner stopped it, which ends the agent and waits
        for it to exit before the slot is given back. A renew the relay could not answer (a wake before the network
        is back) is tried again a minute later; only the relay saying the lease is gone stops the agent."""
        held_until = started + LEASE_S
        if self.clock() >= held_until:
            self.log(f"{item.pr.text}: the lease ran out before the agent could start; the relay hands it out again")
            self._interrupted(item, "its hold on this work ran out before it began")
            return None
        env = {k: v for k, v in os.environ.items() if k not in ("AUTORUN_DELEGATE", "AUTORUN_RUN")}
        env["AUTORUN_BOUNDARY_PID"] = str(os.getpid())
        process = self.spawn(argv, cwd=where, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, start_new_session=True,
                             env=env)
        self.agents.add(process)
        chunks: list[str] = []
        reader = threading.Thread(target=lambda: chunks.append(process.stdout.read() if process.stdout else ""), daemon=True)
        reader.start()
        renewed = self.clock()
        try:
            while process.poll() is None:
                self.sleep(1)
                if self.halt.is_set():
                    break
                if self.clock() >= held_until:
                    self._end(process)
                    self.log(f"{item.pr.text}: the relay renewed no lease in time; the agent stopped so it writes nothing more")
                    self._interrupted(item, "its hold on this work ran out")
                    return None
                mark = self.stopped(scope, started)
                if mark is not None:
                    self._end(process)
                    self._close_stopped(item, mark)
                    return None
                if self.clock() - renewed >= RENEW_S:
                    answer = self.inbox.renew(item)
                    if answer is False:
                        self._end(process)
                        self.log(f"{item.pr.text}: the lease was lost; the agent stopped so it writes nothing more")
                        self._interrupted(item, "its hold on this work ran out")
                        return None
                    if answer:
                        renewed, held_until = self.clock(), self.clock() + LEASE_S
                    else:
                        renewed += 60
        except BaseException:
            self._end(process)
            raise
        finally:
            self.agents.discard(process)
        self._end(process)
        reader.join(timeout=5)
        if self.halt.is_set():
            self.log(f"{item.pr.text}: this runner is stopping; the agent stopped and the item is handed back")
            self.inbox.release(item, self.clock())
            self._interrupted(item, "this machine stopped its runner")
            return None
        return "".join(chunks)

    def _interrupted(self, item: Item, why: str) -> None:
        self.tell("interrupted", item.pr, f"{item.pr.text}: the agent stopped because {why}; it is tried again.")

    def _end(self, process) -> None:
        """End the agent and everything it started (its own process group): SIGTERM, up to END_S for the group to go,
        then SIGKILL to what is left, so nothing of it outlives the slot."""
        self._signal(process, signal.SIGTERM)
        try:
            process.wait(timeout=END_S)
        except subprocess.TimeoutExpired:
            pass
        deadline = time.monotonic() + END_S
        while self._group_alive(process) and time.monotonic() < deadline:
            time.sleep(0.1)
        self._signal(process, signal.SIGKILL)
        process.wait()

    @staticmethod
    def _group_alive(process) -> bool:
        pid = getattr(process, "pid", None)
        if not isinstance(pid, int):
            return False
        try:
            os.killpg(pid, 0)
            return True
        except (ProcessLookupError, PermissionError):
            return False

    @staticmethod
    def _signal(process, sig: int) -> None:
        pid = getattr(process, "pid", None)
        try:
            if isinstance(pid, int):
                os.killpg(pid, sig)
                return
        except (ProcessLookupError, PermissionError):
            return
        if process.poll() is None:
            (process.kill if sig == signal.SIGKILL else process.terminate)()

    def serve(self, rounds: Optional[int] = None) -> None:
        """Long-poll the inbox for as many items as there are free slots, and work each in its own thread. A poll that
        fails (a sleep cut the connection, the relay is down) waits with backoff up to BACKOFF_MAX_S and polls again.
        Once halted, it takes nothing more and returns when the work in hand has ended its agents."""
        backoff, done, working = 1.0, 0, []
        while (rounds is None or done < rounds) and not self.halt.is_set():
            done += 1
            working = [t for t in working if t.is_alive()]
            free = self.slots.free()
            if free <= 0:
                self.sleep(1)
                continue
            try:
                items = self.inbox.take(WAIT_S, free, self.repos())
                backoff = 1.0
            except (OSError, ConnectionError, ValueError) as e:
                self.log(f"the inbox did not answer ({e}); polling again in {backoff:.0f} s")
                self.sleep(backoff)
                backoff = min(backoff * 2, BACKOFF_MAX_S)
                continue
            working += [self._start(item) for item in items]
        if self.halt.is_set():
            for thread in working:
                thread.join()

    def drain(self) -> None:
        """Work what the inbox holds for this runner's repositories now, and return once nothing is available and no
        item is in work: the box runs this when the relay says there is work, so the Sprite sleeps between drains. An
        inbox that does not answer, or a halt, ends the drain once its items in work end."""
        working: list[threading.Thread] = []
        ending = False
        while True:
            working = [t for t in working if t.is_alive()]
            free = self.slots.free()
            items: list[Item] = []
            if free > 0 and not (ending or self.halt.is_set()):
                try:
                    items = self.inbox.take(0, free, self.repos())
                except (OSError, ConnectionError, ValueError) as e:
                    self.log(f"the inbox did not answer ({e}); this drain ends once its work does")
                    ending = True
            working += [self._start(item) for item in items]
            if ending or self.halt.is_set() or not (items or working):
                for thread in working:
                    thread.join()
                if not self.halt.is_set():
                    self.sweep_previews()
                return
            self.sleep(DRAIN_POLL_S)

    def sweep_previews(self) -> None:
        """`self.sweep` over runner.json's repositories as they are now; a failure is logged and never fails a drain."""
        try:
            repos = dict(load().repos)
        except (OSError, ValueError):
            repos = dict(self.config.repos)
        try:
            gone = self.sweep(repos)
        except Exception as e:
            self.log(f"the preview sweep failed ({type(e).__name__}: {e}); the next drain or box start sweeps again")
            return
        if gone:
            self.log(f"took down the previews of {gone} closed pull request(s)")

    def _start(self, item: Item) -> threading.Thread:
        thread = threading.Thread(target=self.work, args=(item,), daemon=True)
        thread.start()
        return thread
