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

import dataclasses
import json
import os
import pathlib
import shlex
import subprocess
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from typing import Callable, Optional

from . import github, mode, model, siblings, steward, workspace

SLOTS = 2
WAIT_S = 50
RENEW_S = 5 * 60
BUSY_S = 60
LIMITED_S = 30 * 60
BACKOFF_MAX_S = 30
AGENT = ("claude", "-p", "--session-id", "{session}", "{prompt}")
LAND_SCRIPT = pathlib.Path(__file__).resolve().parent.parent / "land.py"
PROMPT = """/auto Land {url}. `land.py next` stopped on this:

{instruction}

Do what it asks in this checkout ({clone}), commit the whole change, and run
  python3 {land} next {ref} --session claude:{session}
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
    if not (isinstance(relay, str) and (relay.startswith("https://") or relay.startswith("http://127.0.0.1"))):
        raise ValueError("relay must be the land relay's https URL (or a local one on 127.0.0.1)")
    if not (isinstance(repos, dict) and repos and all(isinstance(k, str) and "/" in k and isinstance(v, str) for k, v in repos.items())):
        raise ValueError('repos must map "<owner>/<name>" to a checkout path')
    if not (isinstance(agent, list) and agent and all(isinstance(a, str) for a in agent) and any("{prompt}" in a for a in agent)):
        raise ValueError("agent must be an argv list holding {prompt}")
    if not (isinstance(slots, int) and not isinstance(slots, bool) and 1 <= slots <= 8):
        raise ValueError("slots must be a whole number from 1 to 8")
    return Config(relay.rstrip("/"), dict(repos), tuple(agent), slots)


def load() -> Config:
    return decode(json.loads(config_path().read_text()))


def save(config: Config) -> None:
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


class Inbox:
    """The relay's runner API under this machine's gateway token (the relay checks it with the gateway)."""

    def __init__(self, relay: str, token: Optional[str] = None, send: Optional[Callable] = None):
        self.relay = relay.rstrip("/")
        self.token = token or (siblings.gateway().config() or (None, None))[1]
        self.send = send or self._urlopen

    def _urlopen(self, method: str, url: str, body: Optional[bytes], timeout: float) -> tuple[int, str]:
        request = urllib.request.Request(url, data=body, method=method, headers={
            "Authorization": f"Bearer {self.token}", "Content-Type": "application/json", "User-Agent": "land-runner"})
        try:
            with urllib.request.urlopen(request, timeout=timeout) as response:
                return response.status, response.read().decode()
        except urllib.error.HTTPError as e:
            return e.code, e.read().decode(errors="replace")

    def take(self, wait_s: int, limit: int) -> list[Item]:
        status, text = self.send("GET", f"{self.relay}/v1/inbox?wait={wait_s}&limit={limit}", None, wait_s + 15)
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

    def renew(self, item: Item) -> bool:
        """False once the lease ran out or another runner holds the item: the work must stop writing for it."""
        return self._post(item, "renew") == 204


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
    theirs moved) and fetched before each use."""
    source = config.repos.get(repo.slug)
    if source is None:
        raise steward.StewardError(f"runner.json maps no checkout for {repo.slug}")
    target = home() / "clones" / f"{repo.owner}-{repo.name}-{slot}"
    if not (target / ".git").exists():
        target.parent.mkdir(parents=True, exist_ok=True)
        url = workspace.out(source, "remote", "get-url", "origin")
        workspace.git(str(target.parent), "clone", "--quiet", "--reference", source, url, str(target), timeout=workspace.FETCH_TIMEOUT_S)
    workspace.git(str(target), "fetch", "--quiet", "--prune", "origin", timeout=workspace.FETCH_TIMEOUT_S)
    return str(target)


def needs_agent(plan: model.Plan) -> bool:
    return isinstance(plan.instruction, (model.Fix, model.Commit))


def stop_path(pr: model.PRRef) -> pathlib.Path:
    return home() / "stop" / f"{pr.repo.owner}-{pr.repo.name}-{pr.number}"


@dataclasses.dataclass
class Runner:
    """One runner process. Every seam a test replaces is a field: the inbox, `next`, the agent's process, the clock."""

    config: Config
    inbox: Inbox
    log: Callable[[str], None] = print
    advance: Callable = steward.advance
    spawn: Callable = subprocess.Popen
    clock: Callable[[], float] = time.time
    sleep: Callable[[float], None] = time.sleep
    stack_of: Optional[Callable[[model.PRRef], tuple[str, tuple[int, ...]]]] = None

    def __post_init__(self):
        self.slots = Slots(self.config.slots)

    def key(self, pr: model.PRRef) -> tuple[str, tuple[int, ...]]:
        """(the slot key, the PR numbers of its stack): one GitHub read, for the stack this item's PR is a layer of."""
        if self.stack_of:
            return self.stack_of(pr)
        snap = github.Bot(pr.repo).snapshot(pr.number, ())
        if snap.stack is None:
            return f"{pr.repo.slug}#{pr.number}", (pr.number,)
        return f"{pr.repo.slug}/stack/{snap.stack.number}", tuple(layer.number for layer in snap.stack.layers)

    def next(self, where: str, pr: model.PRRef, restack: bool = False, caller=None) -> model.Plan:
        result = self.advance(where, steward.Request(pr=pr, restack=restack), caller, say=lambda line: self.log(f"{pr.text}: {line}"))
        return result.plan

    def work(self, item: Item) -> None:
        """One item, start to end: its stack's slot, `next`, and an agent only when `next` asks for a fix or a commit."""
        key, scope = self.key(item.pr)
        slot = self.slots.take(key)
        if slot is None:
            self.inbox.release(item, self.clock() + BUSY_S)
            return
        try:
            self._work(item, slot, scope)
        except (steward.StewardError, github.GitHubError, workspace.WorkspaceError, OSError) as e:
            self.log(f"{item.pr.text}: {e}; handed back for a later try")
            self.inbox.release(item, self.clock() + BUSY_S)
        finally:
            self.slots.give_back(key)

    def _work(self, item: Item, slot: int, scope: tuple[int, ...]) -> None:
        where = clone(self.config, item.pr.repo, slot)
        plan = self.next(where, item.pr, restack="restack" in item.reasons)
        if not needs_agent(plan):
            self.inbox.ack(item)
            return
        session = str(uuid.uuid4())
        mode.start_runner("claude", session, item.pr, scope)
        prompt = PROMPT.format(url=item.pr.url, instruction=steward.render(steward.Result(plan, [])), clone=where, land=LAND_SCRIPT,
                               ref=item.pr.text, session=session)
        argv = [part.format(session=session, prompt=prompt) for part in self.config.agent]
        self.log(f"{item.pr.text}: starting {shlex.join(argv[:3])} ... in {where}")
        output = self._run_agent(item, argv, where)
        if output is None:
            return
        if "usage limit" in output.lower():
            self.log(f"{item.pr.text}: the agent hit its usage limit; handed back for after it resets")
            self.inbox.release(item, self.clock() + LIMITED_S)
            return
        after = self.next(where, item.pr, caller=("claude", session))
        if needs_agent(after):
            self.inbox.release(item, self.clock() + BUSY_S)
        else:
            self.inbox.ack(item)

    def _run_agent(self, item: Item, argv: list[str], where: str) -> Optional[str]:
        """The agent's output, or None when the lease was lost or the owner stopped it (`runner stop`), which ends it."""
        stop = stop_path(item.pr)
        stop.unlink(missing_ok=True)
        process = self.spawn(argv, cwd=where, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        chunks: list[str] = []
        reader = threading.Thread(target=lambda: chunks.append(process.stdout.read() if process.stdout else ""), daemon=True)
        reader.start()
        renewed = self.clock()
        while process.poll() is None:
            self.sleep(1)
            if stop.exists():
                process.terminate()
                stop.unlink(missing_ok=True)
                self.inbox.ack(item)
                self.log(f"{item.pr.text}: stopped by the owner")
                return None
            if self.clock() - renewed >= RENEW_S:
                renewed = self.clock()
                if not self.inbox.renew(item):
                    process.terminate()
                    self.log(f"{item.pr.text}: the lease was lost; the agent stopped so it writes nothing more")
                    return None
        reader.join(timeout=5)
        return "".join(chunks)

    def serve(self, rounds: Optional[int] = None) -> None:
        """Long-poll the inbox for as many items as there are free slots, and work each in its own thread. A poll that
        fails (a sleep cut the connection, the relay is down) waits with backoff up to BACKOFF_MAX_S and polls again."""
        backoff, done = 1.0, 0
        while rounds is None or done < rounds:
            done += 1
            free = self.slots.free()
            if free <= 0:
                self.sleep(1)
                continue
            try:
                items = self.inbox.take(WAIT_S, free)
                backoff = 1.0
            except (OSError, ConnectionError, ValueError) as e:
                self.log(f"the inbox did not answer ({e}); polling again in {backoff:.0f} s")
                self.sleep(backoff)
                backoff = min(backoff * 2, BACKOFF_MAX_S)
                continue
            for item in items:
                threading.Thread(target=self.work, args=(item,), daemon=True).start()
