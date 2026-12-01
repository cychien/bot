"""The `land/policy` verdict: may this pull request merge without the owner looking at it?

This one file runs in two places and must stay importable alone (stdlib only, no relative imports):
- on GitHub, pasted whole by `land.py setup` into `.github/workflows/land-policy.yml`, where it is the required check,
  and into `.github/workflows/land-refresh.yml`, which reruns that check. It lives inside workflow files because those
  are the paths the bot cannot push (the App has no workflows permission), so no agent can change the rule it is
  judged by;
- in the CLI, imported by land, so "is this PR held, and does it need a preview" is answered by the same function the
  server uses.

The verdict is a pure function of evidence bound to the head it judges: the PR's files, labels, and description now,
each reviewer's latest review with the commit it was given on, the commit the `## Preview` section was built from, and
`.github/land.json` on the base branch, all read live, including who pushed the head, from the repository's activity
log rather than the event's sender (the owner opening a PR on a branch the bot pushed is not the owner pushing it).
"""
from __future__ import annotations

import dataclasses
import hashlib
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Callable, Optional

CHECK_NAME = "land/policy"
REFRESH_NAME = "land/refresh"
LABEL_PARKED = "land:parked"
LABEL_NO_REVIEW = "land:no-review"
LABEL_DO_NOT_MERGE = "do not merge"
NOT_READY_HEADING = "Not ready to merge"
PREVIEW_HEADING = "Preview"
CONFIG_PATH = ".github/land.json"
WORKFLOW_PATH = ".github/workflows/land-policy.yml"
REFRESH_PATH = ".github/workflows/land-refresh.yml"
WORKFLOW_PATHS = (WORKFLOW_PATH, REFRESH_PATH)
GATE_PATHS = (CONFIG_PATH, ".github/workflows/**")
PREVIEW_MARK = "<!-- land:preview v1 "
MARK_END = " -->"
VERDICT_EVENT = "pull_request_target"
VERDICT_ACTIONS = ("opened", "synchronize", "reopened")
RUN_NAME_PREFIX = "land"
CONFIG_VERSION = 1
MODES = ("gated", "local-merge")
LIST_KEYS = ("design", "content", "checks", "reviewers")
FILE_META = ("new file mode", "deleted file mode", "old mode", "new mode", "rename from", "rename to", "copy from", "copy to")
BINARY = ("Binary files ", "GIT binary patch")
PUSHES = ("push", "force_push", "branch_creation")
PUSHER_ATTEMPTS = 4
RERUN_WAIT_S = 300
POLL_S = 5


@dataclasses.dataclass(frozen=True)
class Rules:
    """The part of `.github/land.json` the verdict uses. `unreadable` fails every PR, whatever else holds: a gate with
    no rules is closed, and no approval opens it."""

    design: tuple[str, ...] = ()
    content: tuple[str, ...] = ()
    reviewers: tuple[str, ...] = ()
    preview: bool = False
    unreadable: bool = False


@dataclasses.dataclass(frozen=True)
class Approval:
    """A reviewer's latest review, when it is APPROVED. `change_id` is that of the PR's diff against the base at
    `commit`, or None when GitHub would not give the diff, so the approval counts for its exact commit only."""

    login: str
    commit: str
    change_id: Optional[str]


@dataclasses.dataclass(frozen=True)
class Facts:
    """The pull request as it is now, bound to `head`."""

    head: str
    author: str
    head_pushed_by: Optional[str]         # who pushed `head` to the PR's branch, from the repository's activity log;
                                          # None when the log does not say (a fork, or no entry for this commit)
    files: tuple[str, ...]
    labels: frozenset[str]
    body: str
    change_id: Optional[str]
    approvals: tuple[Approval, ...]
    changes_requested_by: frozenset[str]
    preview_head: Optional[str]
    head_config_readable: bool            # True when the PR does not touch `.github/land.json`
    owner: str


@dataclasses.dataclass(frozen=True)
class Verdict:
    ok: bool
    reasons: tuple[str, ...]


def config_problems(data: object) -> tuple[str, ...]:
    """Why a decoded `.github/land.json` is not a version 1 config; () when it is. The CLI and the verdict share it."""
    if not isinstance(data, dict):
        return ("the config is not a JSON object",)
    problems = []
    if data.get("version") != CONFIG_VERSION:
        problems.append(f"version must be {CONFIG_VERSION}")
    if data.get("mode") not in MODES:
        problems.append(f"mode must be one of {', '.join(MODES)}")
    for key in LIST_KEYS:
        value = data.get(key, [])
        if not isinstance(value, list) or not all(isinstance(item, str) and item for item in value):
            problems.append(f"{key} must be a list of non-empty strings")
    if data.get("preview") is not None and not (isinstance(data["preview"], str) and data["preview"].strip()):
        problems.append("preview must be a command or null")
    timeout = data.get("preview_timeout_s", 600)
    if not isinstance(timeout, int) or isinstance(timeout, bool) or timeout <= 0:
        problems.append("preview_timeout_s must be a positive whole number of seconds")
    unknown = sorted(set(data) - {"version", "mode", "preview", "preview_timeout_s", *LIST_KEYS})
    if unknown:
        problems.append(f"unknown keys: {', '.join(unknown)}")
    return tuple(problems)


def _glob_regex(glob: str) -> str:
    out, i = [], 0
    while i < len(glob):
        if glob.startswith("**/", i):
            out.append("(?:[^/]+/)*")
            i += 3
        elif glob.startswith("**", i):
            out.append(".*")
            i += 2
        elif glob[i] == "*":
            out.append("[^/]*")
            i += 1
        elif glob[i] == "?":
            out.append("[^/]")
            i += 1
        else:
            out.append(re.escape(glob[i]))
            i += 1
    return "".join(out)


def matches(path: str, glob: str) -> bool:
    """Whether a repo-relative POSIX path matches a glob where `*` and `?` stay inside one folder and `**` crosses
    folders (`a/**/b` also matches `a/b`)."""
    return re.fullmatch(_glob_regex(glob), path) is not None


def rules(config_text: Optional[str]) -> Rules:
    """Rules from the text of `.github/land.json`; `Rules(unreadable=True)` when it is missing, is not JSON, or is not a
    valid version 1 config."""
    if config_text is None:
        return Rules(unreadable=True)
    try:
        data = json.loads(config_text)
    except ValueError:
        return Rules(unreadable=True)
    if config_problems(data):
        return Rules(unreadable=True)
    return Rules(design=tuple(data.get("design", [])), content=tuple(data.get("content", [])),
                 reviewers=tuple(data.get("reviewers", [])), preview=bool(data.get("preview")))


def review_reasons(files: tuple[str, ...], r: Rules) -> tuple[str, ...]:
    """Why a person must look, one entry per matching file and kind: "gate: <path>", "design: <path>", "content: <path>".
    The CLI deploys a preview exactly when a design or content entry exists. A renamed file counts under both names,
    because `files` holds both."""
    reasons = []
    for kind, globs in (("gate", GATE_PATHS), ("design", r.design), ("content", r.content)):
        reasons += [f"{kind}: {path}" for path in files if any(matches(path, glob) for glob in globs)]
    return tuple(reasons)


def change_id(diff: str) -> str:
    """A digest of what a unified diff changes, blind to where the base has moved: sha256 over each file, in header
    order, of its `diff --git` header, its mode and rename lines, and each hunk's line ranges and lines exactly, context
    included. Merging base changes into other files, or below the PR's lines, keeps the id; any edit of the PR's own
    lines, the same edit made at another place, and a base change above or around them in the same file change it,
    which asks the reviewer again. A binary file has no lines, so its blob ids stand in for them."""
    files: list[list[str]] = []
    index: dict[int, str] = {}
    binary: set[int] = set()
    in_hunk = False
    for line in diff.split("\n"):
        if line.startswith("diff --git "):
            files.append([line])
            in_hunk = False
        elif not files:
            continue
        elif line.startswith("@@"):
            in_hunk = True
            files[-1].append(line.split(" @@", 1)[0] + " @@")
        elif in_hunk:
            if line[:1] in ("+", "-", " ", "\\"):
                files[-1].append(line)
        elif line.startswith(FILE_META):
            files[-1].append(line)
        elif line.startswith("index "):
            index[len(files) - 1] = line.split(" ")[1]
        elif line.startswith(BINARY):
            binary.add(len(files) - 1)
    for i in binary:
        files[i].append(f"binary {index.get(i, '')}")
    digest = hashlib.sha256()
    for block in sorted(files, key=lambda b: b[0]):
        digest.update(json.dumps(block, ensure_ascii=False).encode())
        digest.update(b"\n")
    return digest.hexdigest()


def marked_not_ready(body: str, labels) -> bool:
    return has_heading(body, NOT_READY_HEADING) or LABEL_DO_NOT_MERGE in labels


def has_heading(body: str, heading: str) -> bool:
    return re.search(rf"^##\s+{re.escape(heading)}\s*$", body or "", re.M | re.I) is not None


def section(body: str, heading: str) -> Optional[str]:
    """The text under `## <heading>` up to the next `## `, or None when the body has no such section."""
    lines = (body or "").split("\n")
    for i, line in enumerate(lines):
        if re.fullmatch(rf"##\s+{re.escape(heading)}\s*", line.strip(), re.I):
            rest = []
            for following in lines[i + 1:]:
                if following.startswith("## "):
                    break
                rest.append(following)
            return "\n".join(rest)
    return None


def preview_head(body: str) -> Optional[str]:
    """The commit the `## Preview` section says it was built from: its first non-blank line is PREVIEW_MARK, one JSON
    object with a `head`, then MARK_END. Anything else is no preview."""
    text = section(body, PREVIEW_HEADING)
    if text is None:
        return None
    first = next((line.strip() for line in text.split("\n") if line.strip()), "")
    if not (first.startswith(PREVIEW_MARK) and first.endswith(MARK_END)):
        return None
    try:
        data = json.loads(first[len(PREVIEW_MARK):-len(MARK_END)])
    except ValueError:
        return None
    head = data.get("head") if isinstance(data, dict) else None
    return head if isinstance(head, str) and re.fullmatch(r"[0-9a-f]{40}", head) else None


def reviewed_by_owner(facts: Facts, r: Rules) -> Optional[str]:
    """The reviewer this head counts as reviewed by, or None.

    reviewers = r.reviewers or (facts.owner,)
    facts.author in reviewers and facts.head_pushed_by == facts.author
                                    -> facts.author: the owner opened it and pushed this head with their own login, as
                                       setup does for the workflow and the config. GitHub lets nobody approve their own
                                       PR, so authorship stands for the review. A head the bot pushed onto it does not.
    an Approval in facts.approvals with login in reviewers, not in changes_requested_by, and
      (approval.commit == facts.head or approval.change_id == facts.change_id, both known)
                                    -> that login
    else                            -> None
    """
    reviewers = r.reviewers or (facts.owner,)
    if facts.author in reviewers and facts.head_pushed_by == facts.author:
        return facts.author
    for approval in facts.approvals:
        if approval.login not in reviewers or approval.login in facts.changes_requested_by:
            continue
        same_change = approval.change_id is not None and approval.change_id == facts.change_id
        if approval.commit == facts.head or same_change:
            return approval.login
    return None


def verdict(facts: Facts, r: Rules) -> Verdict:
    """
    r.unreadable                    -> fail; no approval, label, or authorship releases it
    LABEL_PARKED in labels          -> fail
    a `## Not ready to merge` heading, or LABEL_DO_NOT_MERGE
                                    -> fail
    CONFIG_PATH in files and its head copy does not parse
                                    -> fail
    held = any "gate:" reason, or (any reason and LABEL_NO_REVIEW not in labels)
    not held                        -> pass
    by = reviewed_by_owner(facts, r)
    by is None                      -> fail, waits for a reviewer's approval of this head
    by is the author                -> pass
    r.preview and a design or content reason and preview_head != head
                                    -> fail, the steward deploys one for this head and the edit reruns the verdict
    else                            -> pass

    The ruleset does not dismiss stale approvals; this function is what binds an approval to a head.
    """
    if r.unreadable:
        return Verdict(False, ("the base branch's .github/land.json is missing or unreadable; no PR merges until the owner repairs it",))
    if LABEL_PARKED in facts.labels:
        return Verdict(False, ("parked: the steward gave up after two fix rounds; the owner decides",))
    if marked_not_ready(facts.body, facts.labels):
        return Verdict(False, ("the description lists a verification check that failed or could not run",))
    if CONFIG_PATH in facts.files and not facts.head_config_readable:
        return Verdict(False, (f"this PR's {CONFIG_PATH} is not a valid version {CONFIG_VERSION} config",))
    reasons = review_reasons(facts.files, r)
    gate = any(reason.startswith("gate:") for reason in reasons)
    if not (gate or (reasons and LABEL_NO_REVIEW not in facts.labels)):
        why = "the owner waived review of this PR" if reasons else "no design, content, or gate path changed"
        return Verdict(True, (f"passes: {why}",))
    reviewers = r.reviewers or (facts.owner,)
    by = reviewed_by_owner(facts, r)
    if by is None:
        return Verdict(False, (f"waits for {' or '.join(reviewers)} to approve {facts.head[:12]}", *reasons))
    if by == facts.author:
        return Verdict(True, (f"passes: {by} opened this PR and pushed its head",))
    if r.preview and any(not reason.startswith("gate:") for reason in reasons) and facts.preview_head != facts.head:
        built = facts.preview_head[:12] if facts.preview_head else "no commit"
        return Verdict(False, (f"approved by {by}, but the preview is for {built}, not {facts.head[:12]}",))
    return Verdict(True, (f"passes: approved by {by}",))


# --- on the runner -------------------------------------------------------------------------------------------------------


def run_name(event: str, action: str, number: int, head_repo_id: int, head_sha: str) -> str:
    """`land/<event>/<action>/<pr>/<head repo id>/<head sha>`, the workflow's `run-name:` expression in Python."""
    return f"{RUN_NAME_PREFIX}/{event}/{action}/{number}/{head_repo_id}/{head_sha}"


class Api:
    """GitHub's REST API with the job's token. `send(method, url, accept) -> (status, text)` is the one place HTTP
    happens, so tests replace it."""

    def __init__(self, token: str, base: str = "https://api.github.com", send: Optional[Callable] = None):
        self.token, self.base = token, base.rstrip("/")
        self.send = send or self._urlopen

    def _urlopen(self, method: str, url: str, accept: str) -> tuple[int, str]:
        request = urllib.request.Request(url, method=method, headers={
            "Authorization": f"Bearer {self.token}", "Accept": accept, "User-Agent": "land-policy",
            "X-GitHub-Api-Version": "2022-11-28"})
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                return response.status, response.read().decode()
        except urllib.error.HTTPError as e:
            return e.code, e.read().decode(errors="replace")

    def call(self, method: str, path: str, accept: str = "application/vnd.github+json") -> tuple[int, str]:
        return self.send(method, f"{self.base}/{path}", accept)

    def json(self, path: str):
        status, text = self.call("GET", path)
        if status != 200:
            raise RuntimeError(f"GET {path.split('?')[0]}: HTTP {status}")
        return json.loads(text)

    def pages(self, path: str) -> list:
        joiner = "&" if "?" in path else "?"
        items, page = [], 1
        while True:
            batch = self.json(f"{path}{joiner}per_page=100&page={page}")
            items += batch
            if len(batch) < 100:
                return items
            page += 1

    def text_at(self, repo: str, path: str, ref: str) -> Optional[str]:
        status, text = self.call("GET", f"repos/{repo}/contents/{path}?ref={urllib.parse.quote(ref, safe='')}", "application/vnd.github.raw")
        if status == 404:
            return None
        if status != 200:
            raise RuntimeError(f"GET {path} at {ref}: HTTP {status}")
        return text

    def pusher(self, repo: str, branch: str, head: str, sleep: Callable = time.sleep) -> Optional[str]:
        """Who made `head` the tip of `branch`: the actor of the newest push, force push, or branch creation that left
        it there, unless someone else pushed the same commit to any branch lately (a branch made at the bot's commit
        is not the owner's work). An event can arrive before the log has the push, so it asks a few times."""
        ref = urllib.parse.quote(f"refs/heads/{branch}", safe="")
        for attempt in range(PUSHER_ATTEMPTS):
            found = [e for e in self.json(f"repos/{repo}/activity?ref={ref}&per_page=100")
                     if e.get("after") == head and e.get("activity_type") in PUSHES]
            if found:
                actor = (found[0].get("actor") or {}).get("login")
                others = {(e.get("actor") or {}).get("login") for e in self.json(f"repos/{repo}/activity?per_page=100")
                          if e.get("after") == head and e.get("activity_type") in PUSHES}
                return actor if others <= {actor} else None
            if attempt < PUSHER_ATTEMPTS - 1:
                sleep(POLL_S)
        return None

    def change_id(self, repo: str, base: str, commit: str) -> Optional[str]:
        status, text = self.call("GET", f"repos/{repo}/compare/{urllib.parse.quote(base, safe='')}...{commit}", "application/vnd.github.diff")
        return change_id(text) if status == 200 else None


def read_facts(api: Api, repo: str, number: int, payload: dict) -> tuple[Facts, Rules]:
    """The PR's facts and the base branch's rules, read live. No checkout, so no code from the PR reaches the runner.
    Raises RuntimeError when the head moved since the event (a newer head has its own run) or a list is incomplete.
    Diffs are taken against the base branch, not a base commit, so a base that moved since the PR was opened does not
    leak its own changes into `change_id`."""
    pr = api.json(f"repos/{repo}/pulls/{number}")
    head = pr["head"]["sha"]
    if head != payload["pull_request"]["head"]["sha"]:
        raise RuntimeError(f"stale head: the PR moved to {head[:12]}, whose own run decides")
    base = pr["base"]["ref"]
    listed = api.pages(f"repos/{repo}/pulls/{number}/files")
    if len(listed) < pr["changed_files"]:
        raise RuntimeError(f"GitHub listed {len(listed)} of {pr['changed_files']} changed files")
    files = [name for f in listed for name in (f["filename"], f.get("previous_filename")) if name]
    latest: dict[str, dict] = {}
    for review in api.pages(f"repos/{repo}/pulls/{number}/reviews"):
        if review.get("user") and review["state"] in ("APPROVED", "CHANGES_REQUESTED", "DISMISSED"):
            latest[review["user"]["login"]] = review
    approved = sorted((login, review["commit_id"]) for login, review in latest.items() if review["state"] == "APPROVED")
    ids = {commit: api.change_id(repo, base, commit) for commit in {head, *(commit for _, commit in approved)}}
    head_config_readable = CONFIG_PATH not in files or not rules(api.text_at(repo, CONFIG_PATH, head)).unreadable
    same_repo = (pr["head"].get("repo") or {}).get("full_name") == repo
    try:
        pusher = api.pusher(repo, pr["head"]["ref"], head) if same_repo else None
    except RuntimeError:
        pusher = None
    body = pr.get("body") or ""
    facts = Facts(
        head=head, author=pr["user"]["login"], head_pushed_by=pusher, files=tuple(files),
        labels=frozenset(label["name"] for label in pr.get("labels", [])), body=body, change_id=ids[head],
        approvals=tuple(Approval(login, commit, ids[commit]) for login, commit in approved),
        changes_requested_by=frozenset(login for login, review in latest.items() if review["state"] == "CHANGES_REQUESTED"),
        preview_head=preview_head(body), head_config_readable=head_config_readable,
        owner=payload["repository"]["owner"]["login"])
    return facts, rules(api.text_at(repo, CONFIG_PATH, base))


def rerun_verdicts(api: Api, repo: str, number: int, head_repo_id: int, head_sha: str, sleep: Callable = time.sleep) -> int:
    """Rerun this PR's verdict runs for `head_sha` (one, or two after a reopen) and return how many it reran. A run still
    going read the PR before this event, so it waits for it to finish first, and stops early when the PR's head moved.
    A second run's green check does not release a PR while the first run's red check stands (prototype P5), so the only
    way a review, a label, or an edit changes the verdict is to run the same check again."""
    titles = {run_name(VERDICT_EVENT, action, number, head_repo_id, head_sha) for action in VERDICT_ACTIONS}
    workflow = WORKFLOW_PATH.rsplit("/", 1)[1]
    listing = api.json(f"repos/{repo}/actions/workflows/{workflow}/runs?event={VERDICT_EVENT}&head_sha={head_sha}&per_page=100")
    reran = 0
    for run in sorted((r for r in listing["workflow_runs"] if r["display_title"] in titles), key=lambda r: r["id"]):
        waited = 0
        while api.json(f"repos/{repo}/actions/runs/{run['id']}")["status"] != "completed":
            if waited >= RERUN_WAIT_S or api.json(f"repos/{repo}/pulls/{number}")["head"]["sha"] != head_sha:
                return reran
            sleep(POLL_S)
            waited += POLL_S
        status, _ = api.call("POST", f"repos/{repo}/actions/runs/{run['id']}/rerun")
        if status not in (201, 204):
            raise RuntimeError(f"rerun of run {run['id']}: HTTP {status}")
        print(f"reran verdict run {run['id']}")
        reran += 1
    return reran


def main(environ: Optional[dict] = None, api: Optional[Api] = None) -> int:
    """The workflow's one step: the verdict on a new head, else a refresh that reruns that head's verdict run."""
    environ = os.environ if environ is None else environ
    with open(environ["GITHUB_EVENT_PATH"], encoding="utf-8") as f:
        payload = json.load(f)
    api = api or Api(environ["GH_TOKEN"], environ.get("GITHUB_API_URL", "https://api.github.com"))
    repo, pr = environ["GITHUB_REPOSITORY"], payload["pull_request"]
    if environ["GITHUB_EVENT_NAME"] == VERDICT_EVENT and payload.get("action") in VERDICT_ACTIONS:
        try:
            result = verdict(*read_facts(api, repo, pr["number"], payload))
        except (RuntimeError, ValueError, KeyError) as e:
            result = Verdict(False, (f"could not read the pull request: {e}",))
        for reason in result.reasons:
            print(reason)
        return 0 if result.ok else 1
    reran = rerun_verdicts(api, repo, pr["number"], pr["head"]["repo"]["id"], pr["head"]["sha"])
    print(f"reran {reran} verdict run(s) for {pr['head']['sha'][:12]}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
