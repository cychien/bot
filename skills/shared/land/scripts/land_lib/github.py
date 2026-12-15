"""All of land's traffic with GitHub as the App bot, and the only place a bot token exists.

`Bot` asks the gateway for an installation token for one repository and one access level, holds it in this
process's memory, and uses it for `api.github.com` calls and for `git push`. The token is never printed, logged, put on
a command line, or written to disk: `push` hands it to git through `GIT_CONFIG_*` environment variables of that child
alone, and every error text is scrubbed of it.

Callers get domain types back (`model.Snapshot`), never GraphQL nodes, and say what they want done (`arm`, `park`),
never which endpoint does it.

What the bot can do is fixed by the gateway, not here: `read` for probes; `write` (contents, pull requests, issues) only
for a repository whose default branch the gateway found behind the land ruleset. No token ever carries checks,
statuses write, deployments, workflows, actions write, or administration, so the bot cannot answer `land/policy`, edit a workflow, rerun a
run, or touch the ruleset. The one check land reports, `preview/boot`, is written by the gateway itself (`report_boot`):
the ruleset takes every CI check from any app, so a token that could write one check could forge them all. GitHub decides every merge; the bot only asks it to, through `arm`, which arms auto-merge, or
asks GitHub to merge at once when GitHub refuses to arm because the PR could merge right now.
"""
from __future__ import annotations

import base64
import dataclasses
import datetime
import json
import os
import re
import subprocess
import time
import types
import urllib.error
import urllib.parse
import urllib.request
from typing import Callable, Literal, Optional

from . import model, paths, policy, receipts, siblings

API = "https://api.github.com"
MINT_PATH = "/v1/github/installation-token"
BOOT_PATH = "/v1/github/preview-boot"
PREVIEW_MARK = "<!-- land:preview v1 -->"
PREVIEW_LINK_MARK = "<!-- land:preview-link -->"
ASSETS_REF = "refs/pr-assets/{number}/{head}/{tree}"
TIMEOUT_S = 20
PUSH_TIMEOUT_S = 120
USER_PUSH_TIMEOUT_S = 15 * 60
REUSE_MARGIN_S = 5 * 60
REFUSED = ("not_gated", "not_installed")
JOURNAL_MARK = "<!-- land:journal v1 "
LOG_MARK = "<!-- land:journal v2 "
LOG_TITLE = "**Land's log for this pull request**"
MARK_END = " -->"
MARKDOWN_ACTIVE = re.compile(r"([\\`*_\[\]<>#!|~&@])")
EXCERPT_CHARS = 400
LOG_TAIL_CHARS = 4000
ACTIONS_APP = "github-actions"
PASSED_CONCLUSIONS = ("SUCCESS", "NEUTRAL", "SKIPPED")
PENDING_STATES = ("PENDING", "EXPECTED")
LOG_STAMP = re.compile(r"^\d{4}-\d{2}-\d{2}T[\d:.]+Z ", re.M)
ANSI = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]")

Access = Literal["read", "write"]


class GitHubError(Exception):
    """GitHub or the gateway refused. `status` is the HTTP status; `transient` says a retry may work (5xx, timeout)."""

    def __init__(self, message: str, status: Optional[int] = None, transient: bool = False):
        super().__init__(message)
        self.status, self.transient = status, transient


class NotGated(GitHubError):
    """The gateway would not mint the token: `reason` is `not_installed` (the App is not on this repository) or
    `not_gated` (write asked, and the default branch is not behind the land ruleset)."""

    def __init__(self, message: str, status: int, reason: str):
        super().__init__(message, status)
        self.reason = reason


class StaleHead(GitHubError):
    """The gateway would not report `preview/boot`: the pull request's head is no longer the one named, or it is closed."""


@dataclasses.dataclass(frozen=True)
class Opened:
    ref: model.PRRef
    created: bool  # False when an open PR for the branch already existed and was adopted


@dataclasses.dataclass(frozen=True)
class Found:
    """The newest PR whose head is a branch, in any state."""

    ref: model.PRRef
    state: model.PRState
    head: str
    author: str = ""  # the login as REST names it, `<slug>[bot]` for an app; "" when GitHub names none


SILENT_TRACES = {name: "0" for name in ("GIT_TRACE", "GIT_TRACE2", "GIT_TRACE2_EVENT", "GIT_TRACE2_PERF", "GIT_TRACE_CURL",
                                        "GIT_TRACE_PACKET", "GIT_TRACE_SETUP", "GIT_TRACE_PERFORMANCE", "GIT_CURL_VERBOSE")}


def push_env(token: str) -> dict:
    """The environment of the one `git push` child that carries the token: the user's credential helper off, the token as
    an extraheader, and every git trace target off (the env overrides a trace2 target in the user's config), because a
    trace can record environment and config values verbatim into a file no scrub reaches."""
    header = "AUTHORIZATION: basic " + base64.b64encode(f"x-access-token:{token}".encode()).decode()
    return {**os.environ, **SILENT_TRACES, "GIT_TRACE_REDACT": "1", "GIT_TERMINAL_PROMPT": "0", "GIT_CONFIG_COUNT": "2",
            "GIT_CONFIG_KEY_0": "credential.helper", "GIT_CONFIG_VALUE_0": "", "GIT_CONFIG_KEY_1": "http.https://github.com/.extraheader",
            "GIT_CONFIG_VALUE_1": header}


def _expiry(text: str) -> float:
    return datetime.datetime.fromisoformat(text.replace("Z", "+00:00")).timestamp()


def plain(login: Optional[str]) -> str:
    """A login as GraphQL and REST both know it: REST says `cychien-land[bot]`, GraphQL says `cychien-land`."""
    login = login or ""
    return login[:-len("[bot]")] if login.endswith("[bot]") else login


# --- wire formats: pure ----------------------------------------------------------------------------------------------


def _entry_data(entry: model.JournalEntry) -> dict:
    if isinstance(entry, model.BypassRecorded):
        return {"kind": "bypass", "phrase": entry.phrase, "waives": entry.waives}
    if isinstance(entry, model.Replied):
        return {"kind": "replied", "to": list(entry.to)}
    if isinstance(entry, model.Round):
        return {"kind": "round", "head": entry.head, "receipt": receipts.data(entry.receipt)}
    return {"kind": "parked", "head": entry.head}


def _hidden(data) -> str:
    # A quoted `-->` would end the comment early and spill the rest onto the page.
    encoded = json.dumps(data, sort_keys=True, ensure_ascii=False)
    for char in "&<>":
        encoded = encoded.replace(char, f"\\u{ord(char):04x}")
    return encoded


def journal_text(entry: model.JournalEntry) -> str:
    return f"{JOURNAL_MARK}{_hidden(_entry_data(entry))}{MARK_END}"


def log_text(entries: tuple[model.JournalEntry, ...], lines: tuple[str, ...]) -> str:
    """The one comment that holds a PR's records: every entry in its mark, and a line for people per entry."""
    return "\n".join((f"{LOG_MARK}{_hidden([_entry_data(e) for e in entries])}{MARK_END}", LOG_TITLE, "",
                      *(f"- {' '.join(line.split())}" for line in lines)))


def log_lines(body: str) -> tuple[str, ...]:
    return tuple(line[2:] for line in (body or "").split("\n")[1:] if line.startswith("- "))


def literal(text: str) -> str:
    """Text someone else wrote, shown as typed on one line: none of its markup, HTML, mentions, or references act."""
    return MARKDOWN_ACTIVE.sub(r"\\\1", " ".join(text.split()))


def journal_entry(body: str) -> Optional[model.JournalEntry]:
    first = (body or "").split("\n", 1)[0].strip()
    if not (first.startswith(JOURNAL_MARK) and first.endswith(MARK_END)):
        return None
    try:
        return _entry(json.loads(first[len(JOURNAL_MARK):-len(MARK_END)]))
    except ValueError:
        return None


def journal_entries(body: str) -> tuple[model.JournalEntry, ...]:
    """The entries a comment of the bot's holds: one for a v1 mark, every one for the log's v2 mark."""
    first = (body or "").split("\n", 1)[0].strip()
    if not (first.startswith(LOG_MARK) and first.endswith(MARK_END)):
        entry = journal_entry(body)
        return (entry,) if entry else ()
    try:
        data = json.loads(first[len(LOG_MARK):-len(MARK_END)])
    except ValueError:
        return ()
    return tuple(e for item in (data if isinstance(data, list) else []) if (e := _entry(item)))


def _entry(data) -> Optional[model.JournalEntry]:
    kind = data.get("kind") if isinstance(data, dict) else None
    if kind == "bypass" and isinstance(data.get("phrase"), str):
        return model.BypassRecorded(data["phrase"], "preview" if data.get("waives") == "preview" else "review")
    if kind == "replied" and isinstance(data.get("to"), list) and all(isinstance(i, str) for i in data["to"]):
        return model.Replied(tuple(data["to"]))
    if kind == "parked" and isinstance(data.get("head"), str):
        return model.Parked(data["head"])
    if kind == "round" and isinstance(data.get("head"), str):
        receipt = receipts.from_data(data.get("receipt"))
        return model.Round(receipt, data["head"]) if receipt else None
    return None


def _check_state(node: dict) -> model.CheckState:
    if node["__typename"] == "StatusContext":
        state = node.get("state")
        if state == "SUCCESS":
            return model.CheckState.PASSED
        return model.CheckState.PENDING if state in PENDING_STATES else model.CheckState.FAILED
    if node.get("status") != "COMPLETED":
        return model.CheckState.PENDING
    return model.CheckState.PASSED if node.get("conclusion") in PASSED_CONCLUSIONS else model.CheckState.FAILED


def nodes(connection: Optional[dict]) -> list[dict]:
    """A GraphQL connection's nodes, nulls dropped: GitHub answers null for a node the token may not see, such as
    another app's check suite."""
    return [node for node in ((connection or {}).get("nodes") or []) if node]


def _report(name: str, found: list[dict], head: Optional[str] = None) -> model.Check:
    states = [(_check_state(n), n) for n in found]
    pick = next((p for p in states if p[0] is model.CheckState.FAILED), None) or \
        next((p for p in states if p[0] is model.CheckState.PENDING), None) or states[-1]
    state, node = pick
    url = node.get("detailsUrl") or node.get("targetUrl")
    job = node.get("databaseId") if node["__typename"] == "CheckRun" and (node.get("checkSuite") or {}).get("workflowRun") else None
    wants = name == model.CHECK_NAME and state is model.CheckState.FAILED and bool(head) and any(
        a.get("title") == policy.REVIEW_WANTED and (a.get("message") or "").strip() == head for a in nodes(node.get("annotations")))
    external = node.get("externalId") if name == policy.PREVIEW_CHECK and policy.parse_boot_id(node.get("externalId")) else None
    return model.Check(name, state, url, job, wants_review=wants, external_id=external, at=node.get("startedAt"))


def parse_checks(commit: dict, required: Optional[tuple[str, ...]], land_app: Optional[str] = None) -> tuple[model.Check, ...]:
    """One Check per name in `required + (CHECK_NAME,)`, from the head commit's rollup. For land/policy only a check run
    from an Actions run on `pull_request_target` counts. A name reported more than once is FAILED when any report
    failed (a second green run does not release a red one, P5), else PENDING when any runs.
    preview/boot, like land/policy's read of it, is only the land App's newest report (`land_app`, its slug: a check
    run only that App's token writes, which only the gateway holds): a red one a newer report replaced is over. A name
    nobody reported is PENDING while any Actions run on the head is unfinished or land/policy has not reported, and
    FAILED once all have: a skipped required check would otherwise wait forever. `required` None, a repository merged
    by hand, which has no land/policy and whose required checks a user's token cannot read: one Check per name the head
    reports."""
    rollup = nodes((commit.get("statusCheckRollup") or {}).get("contexts"))
    if required is None:
        every: dict[str, list[dict]] = {}
        for node in rollup:
            every.setdefault(node.get("name") if node.get("__typename") == "CheckRun" else node.get("context"), []).append(node)
        return tuple(_report(name, found) for name, found in every.items() if name)
    suites = [s for s in nodes(commit.get("checkSuites")) if (s.get("app") or {}).get("slug") == ACTIONS_APP and s.get("workflowRun")]
    names = tuple(dict.fromkeys((*required, model.CHECK_NAME)))
    reports: dict[str, list[dict]] = {name: [] for name in names}
    for node in rollup:
        name = node.get("name") if node.get("__typename") == "CheckRun" else node.get("context")
        if name not in reports:
            continue
        suite = node.get("checkSuite") or {}
        slug = (suite.get("app") or {}).get("slug")
        if name == model.CHECK_NAME and not (slug == ACTIONS_APP and (suite.get("workflowRun") or {}).get("event") == policy.VERDICT_EVENT):
            continue
        if name == policy.PREVIEW_CHECK and (land_app is None or slug != land_app):
            continue
        reports[name].append(node)
    if reports.get(policy.PREVIEW_CHECK):
        reports[policy.PREVIEW_CHECK] = [max(reports[policy.PREVIEW_CHECK], key=lambda node: node.get("databaseId") or 0)]
    policy_done = bool(reports[model.CHECK_NAME]) and all(_check_state(n) is not model.CheckState.PENDING for n in reports[model.CHECK_NAME])
    runs_done = bool(suites) and all(s.get("status") == "COMPLETED" for s in suites)
    checks = []
    for name in names:
        found = reports[name]
        if not found:
            never = name != model.CHECK_NAME and policy_done and runs_done
            checks.append(model.Check(name, model.CheckState.FAILED if never else model.CheckState.PENDING, missing=True))
            continue
        checks.append(_report(name, found, commit.get("oid")))
    return tuple(checks)


def _excerpt(text: str) -> str:
    text = (text or "").strip()
    return text if len(text) <= EXCERPT_CHARS else text[:EXCERPT_CHARS - 3] + "..."


def identity(author: Optional[dict]) -> str:
    """A GraphQL author as REST names it: an app's bot is `<slug>[bot]`, which no person's login can be (brackets are
    not allowed in one), so a user who took the same slug never passes for the bot. A missing author is nobody."""
    login = (author or {}).get("login") or ""
    if login and author.get("__typename") == "Bot" and not login.endswith("[bot]"):
        return f"{login}[bot]"
    return login


def merge_commits(head: str, listed: list[dict], window: list[dict]) -> list[dict]:
    """The PR's commits up to and including `head`, from REST's list (GitHub stops at 250) and the snapshot's own window
    of the newest, so a commit pushed between the two requests is not counted against this head."""
    seen = {c["oid"] for c in listed}
    merged = listed + [c for c in window if c["oid"] not in seen]
    at = next((i for i, c in enumerate(merged) if c["oid"] == head), None)
    return merged[:at + 1] if at is not None else merged


def rounds_of(found: tuple[model.PushedReceipt, ...], journal: tuple[model.JournalEntry, ...],
              landed: Callable[[model.PushedReceipt], int] = lambda p: 0) -> tuple[model.PushedReceipt, ...]:
    """The PR's fix rounds: receipt commits an older land pushed, then `Round` journal entries as a PushedReceipt each
    (`commit` is the head its push lands), one per head a round answered, so two writers racing on one snapshot, or a
    receipt and its round, count once. Of two for one head, the one `landed` ranks surer on the PR is kept, since its
    push is the one that landed. An unreadable receipt always counts. Oldest first."""
    at: dict[str, int] = {}
    out: list[model.PushedReceipt] = []
    for pushed in (*found, *(model.PushedReceipt(e.head, e.receipt, journalled=True) for e in journal if isinstance(e, model.Round))):
        if pushed.receipt is not None:
            kept = at.get(pushed.receipt.prior)
            if kept is not None:
                if landed(pushed) > landed(out[kept]):
                    out[kept] = pushed
                continue
            at[pushed.receipt.prior] = len(out)
        out.append(pushed)
    return tuple(out)


def parse_snapshot(repo: model.Repo, pr: dict, required: Optional[tuple[str, ...]], bot: str, files: Optional[tuple[str, ...]] = None,
                   commits: Optional[list[dict]] = None, issue_comments: Optional[list[dict]] = None,
                   kept: tuple[model.JournalEntry, ...] = ()) -> model.Snapshot:
    """A Snapshot from the SNAPSHOT query's `pullRequest` node. `bot` is the bot's login (`<slug>[bot]`); `files` and
    `commits` replace the node's own when the caller listed them over REST (renames, or more than the query's window).
    `kept` is the journal `UserHands` keeps on this machine, after the one in the PR's comments.
    When the commits seen still fall short of the PR's count, receipts may be missing, so the count is padded up to
    the cap with unreadable receipts: an unknown round parks, it never buys another push."""
    me = bot
    if commits is None:
        commits = [n["commit"] for n in nodes(pr["commits"]) if n.get("commit")]
    head_nodes = [n for n in nodes(pr["head"]) if n.get("commit")]
    head_commit = head_nodes[-1]["commit"] if head_nodes else {}
    receipts_found = tuple(r for c in commits if (r := receipts.parse(c["oid"], c.get("message") or "")))
    if len(commits) < pr["commits"]["totalCount"]:
        receipts_found += (model.PushedReceipt("", None),) * max(0, model.MAX_FIX_ROUNDS - len(receipts_found))
    threads = []
    for node in nodes(pr["reviewThreads"]):
        comments = nodes(node.get("comments"))
        if not comments:
            continue
        last = comments[-1]
        author = identity(last.get("author"))
        threads.append(model.Thread(id=node["id"], path=node.get("path"), line=node.get("line"), resolved=node["isResolved"],
                                    last_id=last["id"], awaits="user" if author == me else "agent", last_author=author,
                                    excerpt=_excerpt(last.get("body"))))
    latest = {plain((r.get("author") or {}).get("login")): r for r in nodes(pr["latestOpinionatedReviews"])}
    reviews = tuple(model.Review(author, r["state"], (r.get("commit") or {}).get("oid"), r.get("submittedAt")) for author, r in latest.items())
    feedback = []
    comment_nodes = issue_comments if issue_comments is not None else nodes(pr["comments"])
    for node in comment_nodes:
        author = node.get("author") or {}
        if author.get("__typename") == "User" and identity(author) != me:
            feedback.append(model.Feedback(node["id"], author["login"], node["createdAt"], _excerpt(node.get("body"))))
    for node in nodes(pr["reviews"]):
        author = node.get("author") or {}
        login = plain(author.get("login"))
        if author.get("__typename") != "User" or identity(author) == me:
            continue
        asks = node["state"] == "CHANGES_REQUESTED" and (latest.get(login) or {}).get("id") == node["id"]
        if asks or (node["state"] in ("COMMENTED", "CHANGES_REQUESTED") and (node.get("body") or "").strip()):
            feedback.append(model.Feedback(node["id"], login, node.get("submittedAt") or "",
                                           _excerpt(node.get("body")) or "(changes requested, no comment)"))
    mine = [node for node in comment_nodes if identity(node.get("author")) == me]
    journal = tuple(entry for node in mine for entry in journal_entries(node.get("body"))) + kept
    log = next((node.get("databaseId") for node in mine if (node.get("body") or "").startswith(LOG_MARK)), None)
    state = {"OPEN": model.PRState.OPEN, "MERGED": model.PRState.MERGED}.get(pr["state"], model.PRState.CLOSED)
    subjects = frozenset((c.get("message") or "").split("\n", 1)[0] for c in commits)
    oids = frozenset(c["oid"] for c in commits if c.get("oid"))
    return model.Snapshot(
        ref=model.PRRef(repo, pr["number"]), state=state, title=pr["title"], body=pr.get("body") or "", branch=pr["headRefName"],
        base=pr["baseRefName"], author=identity(pr.get("author")), head=pr["headRefOid"],
        receipts=rounds_of(receipts_found, journal, lambda p: model.landed(p, oids, subjects)), conflicting=pr.get("mergeable") == "CONFLICTING", behind=pr.get("mergeStateStatus") == "BEHIND",
        armed=pr.get("autoMergeRequest") is not None, labels=frozenset(n["name"] for n in nodes(pr["labels"])),
        files=files if files is not None else tuple(n["path"] for n in nodes(pr["files"])),
        checks=parse_checks(head_commit, required, plain(bot) if bot.endswith("[bot]") else None), threads=tuple(threads),
        feedback=tuple(sorted(feedback, key=lambda f: f.at)), reviews=reviews,
        review_requested=frozenset(plain((n.get("requestedReviewer") or {}).get("login")) for n in nodes(pr["reviewRequests"])
                                   if (n.get("requestedReviewer") or {}).get("login")),
        journal=journal, merged_at=pr.get("mergedAt"), stack=stack_of(pr), journal_log=log,
        subjects=subjects, oids=oids)


def stack_of(pr: dict) -> Optional[model.Stack]:
    """The PR's native stack from the SNAPSHOT node, or None when it is in none."""
    stack, entry = pr.get("stack"), pr.get("stackEntry")
    if not stack or not entry:
        return None
    states = {"OPEN": model.PRState.OPEN, "MERGED": model.PRState.MERGED}
    layers = tuple(sorted((model.StackLayer(n["position"], n["pullRequest"]["number"], n["pullRequest"]["headRefName"],
                                            n["pullRequest"]["headRefOid"], states.get(n["pullRequest"]["state"], model.PRState.CLOSED),
                                            identity(n["pullRequest"].get("author")))
                           for n in nodes(stack.get("entries")) if n.get("pullRequest")), key=lambda layer: layer.position))
    return model.Stack(stack["number"], entry["position"], stack["baseRefName"], layers)


SNAPSHOT = """
query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      id number state title body mergedAt
      author { login __typename }
      headRefName baseRefName headRefOid
      mergeable mergeStateStatus
      autoMergeRequest { enabledAt }
      labels(first: 50) { nodes { name } }
      files(first: 100) { totalCount nodes { path changeType } }
      commits(last: 100) { totalCount nodes { commit { oid message } } }
      head: commits(last: 1) { nodes { commit { oid
        checkSuites(first: 50) { nodes { status app { slug } workflowRun { event } } }
        statusCheckRollup { contexts(first: 100) { nodes {
          __typename
          ... on CheckRun { name status conclusion startedAt databaseId detailsUrl externalId checkSuite { app { slug } workflowRun { event } }
            annotations(first: 10) { nodes { title message } } }
          ... on StatusContext { context state targetUrl }
        } } }
      } } }
      reviewThreads(first: 100) { nodes { id isResolved path line comments(last: 1) { nodes { id author { login __typename } body } } } }
      latestOpinionatedReviews(first: 50) { nodes { id author { login } state submittedAt commit { oid } } }
      reviews(last: 50) { nodes { id author { login __typename } state body submittedAt } }
      reviewRequests(first: 20) { nodes { requestedReviewer { ... on User { login } } } }
      comments(last: 100) { totalCount nodes { id databaseId author { login __typename } body createdAt } }
      stack { number baseRefName entries(first: 50) { nodes { position pullRequest { number headRefName headRefOid state author { login __typename } } } } }
      stackEntry { position }
    }
  }
}
"""
NODE_ID = "query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { id } } }"
ARM = ("mutation($id: ID!, $head: GitObjectID) { enablePullRequestAutoMerge(input: {pullRequestId: $id, mergeMethod: SQUASH, "
       "expectedHeadOid: $head}) { clientMutationId } }")
MERGE = ("mutation($id: ID!, $head: GitObjectID) { mergePullRequest(input: {pullRequestId: $id, mergeMethod: SQUASH, "
         "expectedHeadOid: $head}) { pullRequest { merged } } }")
DISARM = "mutation($id: ID!) { disablePullRequestAutoMerge(input: {pullRequestId: $id}) { clientMutationId } }"
THREAD_REPLY = ("mutation($id: ID!, $body: String!) { addPullRequestReviewThreadReply(input: {pullRequestReviewThreadId: $id, "
                "body: $body}) { clientMutationId } }")
RESOLVE = "mutation($id: ID!) { resolveReviewThread(input: {threadId: $id}) { clientMutationId } }"
ADD_REACTION = "mutation($id: ID!, $content: ReactionContent!) { addReaction(input: {subjectId: $id, content: $content}) { clientMutationId } }"
REMOVE_REACTION = ("mutation($id: ID!, $content: ReactionContent!) { removeReaction(input: {subjectId: $id, content: $content}) "
                   "{ clientMutationId } }")


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def _urlopen(method: str, url: str, headers: dict, data: Optional[bytes], timeout: float) -> tuple[int, dict, str]:
    """(status, headers, text) of one HTTP exchange, redirects not followed: a log's redirect must not carry the token."""
    request = urllib.request.Request(url, data=data, method=method, headers=headers)
    opener = urllib.request.build_opener(_NoRedirect)
    try:
        with opener.open(request, timeout=timeout) as response:
            return response.status, dict(response.headers), response.read().decode(errors="replace")
    except urllib.error.HTTPError as e:
        return e.code, dict(e.headers or {}), e.read().decode(errors="replace")
    except (urllib.error.URLError, TimeoutError, OSError) as e:
        raise GitHubError(f"{method} {url.split('?')[0]}: {getattr(e, 'reason', e)}", transient=True) from None


class Bot:
    """The App bot's hands on one repository. One instance per CLI process.

    `deadline_s` bounds the whole life of the instance (the `watch` probe): each call gets what is left of it, and a
    call that would start past it raises a transient GitHubError."""

    def __init__(self, repo: model.Repo, gateway: Optional[types.ModuleType] = None, clock: Callable[[], float] = time.time,
                 send: Callable = _urlopen, run: Callable = subprocess.run, deadline_s: Optional[float] = None):
        self.repo = repo
        self._gateway = gateway
        self._clock = clock
        self._send = send
        self._run = run
        self._tokens: dict[str, tuple[str, float]] = {}
        self._login: Optional[str] = None
        self._nodes: dict[int, str] = {}
        self._end = time.monotonic() + deadline_s if deadline_s else None

    # --- credentials -----------------------------------------------------------------------------------------------------

    def _timeout(self, cap: float = TIMEOUT_S) -> float:
        if self._end is None:
            return cap
        left = self._end - time.monotonic()
        if left <= 0.5:
            raise GitHubError("the probe ran past its deadline", transient=True)
        return min(cap, left)

    def _client(self) -> types.ModuleType:
        if self._gateway is None:
            self._gateway = siblings.gateway()
        return self._gateway

    def _token(self, access: Access) -> str:
        """POST MINT_PATH {"repo": "<owner>/<name>", "access": access} through the gateway client, reused from memory
        until 5 minutes before it expires."""
        held = self._tokens.get(access)
        if held and held[1] - REUSE_MARGIN_S > self._clock():
            return held[0]
        client = self._client()
        try:
            answer = client.call("POST", MINT_PATH, {"repo": self.repo.slug, "access": access}, run=None, timeout=self._timeout(),
                                 attempts=1 if self._end else 2)
        except client.GatewayError as e:
            reason = (e.body or {}).get("error")
            if reason in REFUSED:
                raise NotGated(str(e), e.status, reason) from None
            if reason == "not_found":
                raise GitHubError("the connected gateway has no GitHub token route yet; deploy the gateway from this "
                                  "skills version", e.status) from None
            raise GitHubError(str(e), e.status, transient=e.status is None or e.status >= 500) from None
        token, expires, bot = (answer or {}).get("token"), (answer or {}).get("expires_at"), (answer or {}).get("bot")
        if not (isinstance(token, str) and isinstance(expires, str) and isinstance(bot, str)):
            raise GitHubError("the gateway's token answer lacks token, expires_at, or bot")
        self._tokens[access] = (token, _expiry(expires))
        self._login = bot
        return token

    def read_token(self) -> str:
        """A read token for this repository, for git's credential helper."""
        return self._token("read")

    @property
    def login(self) -> str:
        """The bot's login, `<app slug>[bot]`, from the mint answer."""
        if self._login is None:
            self._token("read")
        return self._login

    def _scrub(self, text: str) -> str:
        for token, _ in self._tokens.values():
            text = text.replace(token, "<token>").replace(base64.b64encode(f"x-access-token:{token}".encode()).decode(), "<token>")
        return text

    # --- HTTP --------------------------------------------------------------------------------------------------------------

    def _request(self, access: Access, method: str, path: str, body: object = None, accept: str = "application/vnd.github+json",
                 ok: tuple[int, ...] = ()) -> tuple[int, object, dict]:
        url = path if path.startswith("https://") else f"{API}/{path.lstrip('/')}"
        headers = {"Authorization": f"Bearer {self._token(access)}", "Accept": accept, "User-Agent": "land",
                   "X-GitHub-Api-Version": "2022-11-28"}
        data = None
        if body is not None:
            data = json.dumps(body).encode()
            headers["Content-Type"] = "application/json"
        status, response_headers, text = self._send(method, url, headers, data, self._timeout())
        try:
            parsed: object = json.loads(text) if text and "json" in str(response_headers.get("Content-Type", "json")).lower() else text
        except ValueError:
            parsed = text
        if status >= 400 and status not in ok:
            message = parsed.get("message") if isinstance(parsed, dict) else str(parsed)[:300]
            limited = status == 429 or (status == 403 and "rate limit" in str(message).lower())
            raise GitHubError(self._scrub(f"{method} {path.split('?')[0]}: HTTP {status}: {message}"), status, transient=status >= 500 or limited)
        return status, parsed, response_headers

    def rest(self, access: Access, method: str, path: str, body: object = None, ok: tuple[int, ...] = ()) -> tuple[int, object]:
        status, parsed, _ = self._request(access, method, f"repos/{self.repo.slug}/{path}", body, ok=ok)
        return status, parsed

    def app_id(self) -> Optional[int]:
        """The land App's id. Its own installation token reads it: `apps/<slug>` answers 404 to a person for a private App."""
        _, app, _ = self._request("read", "GET", f"apps/{urllib.parse.quote(plain(self.login))}")
        found = app.get("id") if isinstance(app, dict) else None
        return found if isinstance(found, int) and found > 0 else None

    def default_branch(self) -> str:
        """The repository's default branch as GitHub names it now, with a read token."""
        _, parsed, _ = self._request("read", "GET", f"repos/{self.repo.slug}")
        if not isinstance(parsed, dict) or not isinstance(parsed.get("default_branch"), str):
            raise GitHubError(f"GET repos/{self.repo.slug} named no default branch", 0)
        return parsed["default_branch"]

    def graphql(self, access: Access, query: str, variables: dict) -> dict:
        _, answer, _ = self._request(access, "POST", "graphql", {"query": query, "variables": variables})
        if not isinstance(answer, dict):
            raise GitHubError("GraphQL answered something that is not JSON", transient=True)
        if answer.get("errors"):
            limited = any(e.get("type") == "RATE_LIMITED" or "rate limit" in str(e.get("message", "")).lower() for e in answer["errors"])
            raise GitHubError(self._scrub("GraphQL: " + "; ".join(e.get("message", "") for e in answer["errors"])), transient=limited)
        return answer.get("data") or {}

    def _vars(self, number: int) -> dict:
        return {"owner": self.repo.owner, "name": self.repo.name, "number": number}

    def _node(self, number: int) -> str:
        if number not in self._nodes:
            pr = self.graphql("read", NODE_ID, self._vars(number))["repository"]["pullRequest"]
            if not pr:
                raise GitHubError(f"{self.repo.slug} has no pull request {number}")
            self._nodes[number] = pr["id"]
        return self._nodes[number]

    # --- reads -------------------------------------------------------------------------------------------------------------

    def snapshot(self, number: int, required: Optional[tuple[str, ...]]) -> model.Snapshot:
        """The PR, from one GraphQL query with a read token (`parse_snapshot` has every parsing decision). A PR with
        more than 100 files or a renamed file also lists its files over REST, so a rename counts under both names."""
        pr = self.graphql("read", SNAPSHOT, self._vars(number))["repository"]["pullRequest"]
        if not pr:
            raise GitHubError(f"{self.repo.slug} has no pull request {number}")
        self._nodes[number] = pr["id"]
        files = commits = None
        listed = pr["files"]
        if listed["totalCount"] > len(nodes(listed)) or any(n.get("changeType") == "RENAMED" for n in nodes(listed)):
            files = self.files(number)
        window = [n["commit"] for n in nodes(pr["commits"]) if n.get("commit")]
        if pr["commits"]["totalCount"] > len(window):
            commits = merge_commits(pr["headRefOid"], self.commits(number), window)
        comments = self.comments(number) if (pr["comments"].get("totalCount") or 0) > len(nodes(pr["comments"])) else None
        return parse_snapshot(self.repo, pr, required, self.login, files, commits, comments, self._kept(number))

    def _kept(self, number: int) -> tuple[model.JournalEntry, ...]:
        return ()

    def comments(self, number: int) -> list[dict]:
        """Every comment of the PR, oldest first, in the snapshot's node shape: the journal is read whole, so a
        hundred-and-first comment never hides a round."""
        found, page = [], 1
        while True:
            _, batch = self.rest("read", "GET", f"issues/{number}/comments?per_page=100&page={page}")
            found += [{"id": c["node_id"], "databaseId": c["id"], "author": {"login": (c.get("user") or {}).get("login"),
                                                      "__typename": "Bot" if (c.get("user") or {}).get("type") == "Bot" else "User"},
                       "body": c.get("body") or "", "createdAt": c.get("created_at") or ""} for c in batch]
            if len(batch) < 100:
                return found
            page += 1

    def commits(self, number: int) -> list[dict]:
        """The PR's commits, oldest first, as {"oid", "message"}; GitHub lists at most 250 (`merge_commits` joins them
        with the snapshot's window and `parse_snapshot` parks when they still fall short)."""
        found, page = [], 1
        while True:
            _, batch = self.rest("read", "GET", f"pulls/{number}/commits?per_page=100&page={page}")
            found += [{"oid": c["sha"], "message": c["commit"]["message"]} for c in batch]
            if len(batch) < 100:
                return found
            page += 1

    def head(self, number: int) -> str:
        _, pr = self.rest("read", "GET", f"pulls/{number}")
        return pr["head"]["sha"]

    def files(self, number: int) -> tuple[str, ...]:
        names, page = [], 1
        while True:
            _, batch = self.rest("read", "GET", f"pulls/{number}/files?per_page=100&page={page}")
            names += [name for f in batch for name in (f["filename"], f.get("previous_filename")) if name]
            if len(batch) < 100:
                return tuple(names)
            page += 1

    def find(self, branch: str) -> Optional[Found]:
        """The newest PR whose head is `branch` in this repository, open or not."""
        head = urllib.parse.quote(f"{self.repo.owner}:{branch}", safe="")
        _, pulls = self.rest("read", "GET", f"pulls?state=all&head={head}&sort=created&direction=desc&per_page=5")
        if not pulls:
            return None
        newest = pulls[0]
        state = model.PRState.MERGED if newest.get("merged_at") else model.PRState(newest["state"])
        return Found(model.PRRef(self.repo, newest["number"]), state, newest["head"]["sha"], (newest.get("user") or {}).get("login") or "")

    def open_under(self, root: str, head: str, branch: Optional[str]) -> Optional[model.PRRef]:
        """An open PR of the bot that `head` builds on, other than one for `branch`: the earlier phase this work was built
        on. Built on it means its head is in `head`'s history, or, once GitHub moved that head (a branch update), one of
        its own commits is. One list call, then local ancestry checks, and one commits call per PR the first misses."""
        _, pulls = self.rest("read", "GET", "pulls?state=open&per_page=100")
        def contains(sha: str) -> bool:
            known = subprocess.run(["git", "-C", root, "cat-file", "-e", f"{sha}^{{commit}}"], capture_output=True).returncode == 0
            return known and subprocess.run(["git", "-C", root, "merge-base", "--is-ancestor", sha, head], capture_output=True).returncode == 0
        mine = [pr for pr in pulls if (pr.get("user") or {}).get("login") == self.login and pr["head"]["ref"] != branch]
        for pr in mine:
            if contains(pr["head"]["sha"]):
                return model.PRRef(self.repo, pr["number"])
        for pr in mine:
            if any(contains(c["oid"]) for c in self.commits(pr["number"])):
                return model.PRRef(self.repo, pr["number"])
        for pr in mine:
            if self._contains_by_patch(root, head, pr["head"]["ref"]):
                return model.PRRef(self.repo, pr["number"])
        return None

    @staticmethod
    def _contains_by_patch(root: str, head: str, branch: str) -> bool:
        """Every commit of the PR's branch beyond the default branch is in `head`'s history by patch: what is left of
        a phase built on that PR after GitHub rebased it, which changes every commit id but no patch."""
        git = lambda *a: subprocess.run(["git", "-C", root, *a], capture_output=True, text=True)
        if git("fetch", "--quiet", "--no-tags", "origin", f"+refs/heads/{branch}:refs/remotes/origin/{branch}").returncode:
            return False
        default = git("symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD").stdout.strip() or "origin/main"
        theirs = git("rev-list", "--right-only", "--cherry-pick", "--no-merges", f"{head}...refs/remotes/origin/{branch}", "--not", default)
        own = git("rev-list", "--no-merges", f"refs/remotes/origin/{branch}", "--not", default)
        return theirs.returncode == 0 and own.returncode == 0 and bool(own.stdout.strip()) and not theirs.stdout.strip()

    def failed_log(self, check: model.Check, limit: int = LOG_TAIL_CHARS) -> str:
        """The tail of a red check's job log (actions: read), timestamps and colours dropped; "" when there is none."""
        if not check.job_id:
            return ""
        try:
            status, _, headers = self._request("read", "GET", f"repos/{self.repo.slug}/actions/jobs/{check.job_id}/logs", ok=(302,))
            location = headers.get("Location") or headers.get("location")
            if status != 302 or not location:
                return ""
            status, _, text = self._send("GET", location, {"User-Agent": "land"}, None, self._timeout(60))
        except GitHubError:
            return ""
        if status != 200:
            return ""
        return ANSI.sub("", LOG_STAMP.sub("", text))[-limit:]

    # --- writes: each one idempotent ---------------------------------------------------------------------------------------

    def push(self, cwd: str, branch: str, head: str, default_branch: Optional[str], lease: Optional[str] = None) -> None:
        """`git push https://github.com/<repo>.git <head>:refs/heads/<branch>` as the bot. Never the default branch
        (refused here before git runs), no project hooks. Pushing a head the remote already has is a no-op. With `lease`,
        a stacked layer's rewritten history replaces the remote only while the remote still holds `lease`
        (`--force-with-lease`), so a head someone else pushed meanwhile is never lost. The refspec carries no `+`:
        that is `--force` for the ref, which turns the lease check off.

        The token travels in the child's environment only, as an `http.extraheader` through `GIT_CONFIG_*`, with the
        user's credential helper switched off: not in argv (visible to `ps`), not in `.git/config`."""
        if not branch or branch == default_branch or branch.startswith("refs/"):
            raise GitHubError(f"land never pushes {branch or 'no branch'}: only a pull request's own branch")
        argv = ["git", "-C", cwd, "push", "--quiet", "--no-verify", f"https://github.com/{self.repo.slug}.git", f"{head}:refs/heads/{branch}"]
        if lease:
            argv[6:6] = [f"--force-with-lease=refs/heads/{branch}:{lease}"]
        try:
            done = self._run(argv, env=push_env(self._token("write")), capture_output=True, text=True, timeout=PUSH_TIMEOUT_S)
        except subprocess.TimeoutExpired:
            raise GitHubError(f"git push of {branch} took over {PUSH_TIMEOUT_S} s", transient=True) from None
        if done.returncode:
            raise GitHubError(self._scrub(f"git push of {branch}: {(done.stderr or done.stdout).strip()[:500]}"))

    def open(self, branch: str, base: str, title: str, body: str) -> Opened:
        """Create the PR, ready and never a draft, or adopt the open PR of `branch` and set its title and body."""
        status, pr = self.rest("write", "POST", "pulls", {"title": title, "head": branch, "base": base, "body": body, "draft": False}, ok=(422,))
        if status == 201:
            self._nodes[pr["number"]] = pr["node_id"]
            return Opened(model.PRRef(self.repo, pr["number"]), True)
        found = self.find(branch)
        if not found or found.state is not model.PRState.OPEN:
            message = pr.get("message") if isinstance(pr, dict) else pr
            errors = "; ".join(e.get("message", "") for e in pr.get("errors", [])) if isinstance(pr, dict) else ""
            raise GitHubError(f"GitHub would not open a pull request from {branch}: {message} {errors}".strip(), 422)
        if found.author != self.login:
            raise GitHubError(f"{found.ref.url} from {branch} was opened by {found.author}, not by {self.login}; land adopts only its own")
        self.edit(found.ref.number, title, body)
        return Opened(found.ref, False)

    def link_stack(self, below: int, above: int) -> Optional[str]:
        """Make `above` the layer over `below`: `POST stacks/<n>/add` when `below` is in a stack, else `POST stacks` with
        both. GitHub will not make a stack of a PR with auto-merge on, so an unstacked `below` that `next` armed is
        disarmed first; the relay arms the stack's frontier once it is one. None when linked or already linked, else
        GitHub's refusal (stacks off, a fork, `below` not a top)."""
        _, pr = self.rest("read", "GET", f"pulls/{below}")
        stack = (pr or {}).get("stack") if isinstance(pr, dict) else None
        if stack:
            status, answer = self.rest("write", "POST", f"stacks/{stack['number']}/add", {"pull_requests": [above]}, ok=(404, 409, 422))
        else:
            disarmed = isinstance(pr, dict) and bool(pr.get("auto_merge"))
            if disarmed:
                self.disarm(below)
            status, answer = 0, {}
            try:
                status, answer = self.rest("write", "POST", "stacks", {"pull_requests": [below, above]}, ok=(404, 409, 422))
            finally:
                if status not in (200, 201) and disarmed:
                    try:
                        _, now = self.rest("read", "GET", f"pulls/{below}")
                        now = now if isinstance(now, dict) else pr
                        labels = frozenset(label.get("name", "") for label in now.get("labels") or ())
                        self.arm(below, now["head"]["sha"], merge_if_clean=not policy.marked_not_ready(now.get("body") or "", labels))
                    except GitHubError:
                        pass
        if status in (200, 201):
            return None
        message = answer.get("message", "") if isinstance(answer, dict) else str(answer)
        if "already part of a stack" in message.lower():
            return None
        return f"HTTP {status}: {message}"[:300]

    def base_before(self, number: int) -> tuple[str, ...]:
        """The base branch's tips before each of its force pushes, newest first, from GitHub's own timeline of the PR:
        the commit a stacked layer's own commits start after is the newest one still in its history."""
        query = ("query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) {"
                 " timelineItems(last: 20, itemTypes: [BASE_REF_FORCE_PUSHED_EVENT]) { nodes { ... on BaseRefForcePushedEvent { beforeCommit { oid } } } } } } }")
        found = nodes(self.graphql("read", query, self._vars(number))["repository"]["pullRequest"]["timelineItems"])
        return tuple(oid for n in reversed(found) if (oid := (n.get("beforeCommit") or {}).get("oid")))

    def edit(self, number: int, title: Optional[str] = None, body: Optional[str] = None) -> None:
        fields = {key: value for key, value in (("title", title), ("body", body)) if value is not None}
        if fields:
            self.rest("write", "PATCH", f"pulls/{number}", fields)

    def arm(self, number: int, expected_head: str, merge_if_clean: bool) -> Literal["armed", "merged"]:
        """`enablePullRequestAutoMerge(mergeMethod: SQUASH, expectedHeadOid)`. GitHub refuses to arm a PR it could merge
        right now ("clean status"); then, and only then, and only with `merge_if_clean`, `mergePullRequest` with the same
        method and expected head, once, which the ruleset decides exactly as auto-merge would have. GitHub's refusal of
        that merge is raised, never retried."""
        node = self._node(number)
        try:
            self.graphql("write", ARM, {"id": node, "head": expected_head})
            return "armed"
        except GitHubError as e:
            if "clean status" not in str(e).lower():
                raise
            if not merge_if_clean:
                raise GitHubError(f"GitHub will not arm auto-merge on pull request {number} because it could merge right now, and "
                                  "its description or a label says it is not ready to merge, so land asks for no merge; run next "
                                  "again once land/policy has judged it") from None
        try:
            merged = self.graphql("write", MERGE, {"id": node, "head": expected_head})["mergePullRequest"]["pullRequest"]["merged"]
        except GitHubError as e:
            raise GitHubError(f"GitHub would not arm auto-merge on pull request {number} because it could merge right now, "
                              f"and refused to merge {expected_head[:12]}: {e}", e.status, e.transient) from None
        if not merged:
            raise GitHubError(f"GitHub accepted the merge of pull request {number} at {expected_head[:12]} but reports it not merged")
        return "merged"

    def merge(self, number: int, expected_head: str) -> Optional[str]:
        """`mergePullRequest(SQUASH, expectedHeadOid)` for a pull request whose auto-merge is armed but has not fired; None
        once merged, else why not, which the caller reports rather than raises: the armed request still stands."""
        try:
            merged = self.graphql("write", MERGE, {"id": self._node(number), "head": expected_head})["mergePullRequest"]["pullRequest"]["merged"]
        except GitHubError as e:
            if isinstance(e, NotGated):
                raise
            return str(e)
        return None if merged else "GitHub reports it not merged"

    def disarm(self, number: int) -> None:
        try:
            self.graphql("write", DISARM, {"id": self._node(number)})
        except GitHubError as e:
            if "not enabled" not in str(e).lower():
                raise

    def update_branch(self, number: int, expected_head: str) -> None:
        """`PUT pulls/<n>/update-branch` with `expected_head_sha`: GitHub merges the base in. A head that moved since
        the snapshot answers 422, which is success here: the next snapshot decides again."""
        self.rest("write", "PUT", f"pulls/{number}/update-branch", {"expected_head_sha": expected_head}, ok=(422,))

    def journal(self, snap: model.Snapshot, entry: model.JournalEntry, text: str) -> bool:
        """Record `entry` with `text` for people. A round or a waiver joins the PR's one log comment, edited in place so
        the conversation does not fill up; a reply or a parking, which its reader must be told of, is its own comment.
        Skipped, returning False, when the journal already holds an equal entry, so a retried `next` writes it once."""
        if entry in snap.journal:
            return False
        number = snap.ref.number
        if not isinstance(entry, (model.Round, model.BypassRecorded)):
            self.rest("write", "POST", f"issues/{number}/comments", {"body": f"{journal_text(entry)}\n{text}"})
            return True
        if snap.journal_log is None:
            self.rest("write", "POST", f"issues/{number}/comments", {"body": log_text((entry,), (text,))})
            return True
        _, current = self.rest("read", "GET", f"issues/comments/{snap.journal_log}")
        entries = journal_entries(current.get("body") or "")
        if entry in entries:
            return False
        self.rest("write", "PATCH", f"issues/comments/{snap.journal_log}",
                  {"body": log_text((*entries, entry), (*log_lines(current.get("body") or ""), text))})
        return True

    def react(self, ids: tuple[str, ...], add: str, remove: Optional[str] = None) -> None:
        """Mark people's comments with the bot's reaction: GitHub keeps one of each per account, so it is safe to repeat."""
        for subject in ids:
            self.graphql("write", ADD_REACTION, {"id": subject, "content": add})
            if remove:
                self.graphql("write", REMOVE_REACTION, {"id": subject, "content": remove})

    def resolve_threads(self, threads: tuple[str, ...], fixed_in: str) -> None:
        """Resolve first, then say where: a crash between the two leaves a resolved thread without its note, never an
        open thread whose last word is the bot's."""
        for thread in threads:
            self.graphql("write", RESOLVE, {"id": thread})
            self.graphql("write", THREAD_REPLY, {"id": thread, "body": f"Fixed in {fixed_in}."})

    def reply_threads(self, replies: tuple[tuple[str, str], ...]) -> None:
        for thread, text in replies:
            self.graphql("write", THREAD_REPLY, {"id": thread, "body": text})

    def label(self, number: int, add: tuple[str, ...] = (), remove: tuple[str, ...] = ()) -> None:
        for name in remove:
            self.rest("write", "DELETE", f"issues/{number}/labels/{urllib.parse.quote(name, safe='')}", ok=(404,))
        if add:
            self.rest("write", "POST", f"issues/{number}/labels", {"labels": list(add)})

    def request_review(self, number: int, reviewers: tuple[str, ...]) -> None:
        if reviewers:
            self.rest("write", "POST", f"pulls/{number}/requested_reviewers", {"reviewers": list(reviewers)})

    # --- previews ----------------------------------------------------------------------------------------------------------

    def report_boot(self, number: int, head: str, outcome: model.BootOutcome, key: str, url: Optional[str], summary: str) -> None:
        """Have the gateway write `preview/boot` on `head` as the land App: the only way a machine reports a check.

        POST BOOT_PATH {"repo", "pr": number, "head", "outcome", "key", "url", "summary"} through the gateway client. The
        request can name neither the check nor its conclusion nor a permission: the gateway fixes the name, derives the
        conclusion from `outcome` (only "failed" fails), writes `policy.boot_id(outcome, key)` as the external id, and
        refuses a pull request that is closed or whose head moved (StaleHead: the new head has its own report), a
        repository off the gate (NotGated), and a "ready" `url` that is not that pull request's preview in the owner's
        Sprites organization. Each call writes a new check run and the newest wins, so a retry or a later waiver needs
        no lookup. `summary` is one line for people: a stage and a reason, never a log line."""
        client = self._client()
        body = {"repo": self.repo.slug, "pr": number, "head": head, "outcome": outcome, "key": key, "url": url,
                "summary": summary[:200]}
        try:
            client.call("POST", BOOT_PATH, body, run=None, timeout=self._timeout(), attempts=1 if self._end else 2)
        except client.GatewayError as e:
            reason = (e.body or {}).get("error")
            if reason in ("stale_head", "closed"):
                raise StaleHead(str(e), e.status) from None
            if reason in REFUSED:
                raise NotGated(str(e), e.status, reason) from None
            if reason == "not_found":
                raise GitHubError("the connected gateway has no preview-boot route yet; deploy the gateway from this "
                                  "skills version", e.status) from None
            raise GitHubError(str(e), e.status, transient=e.status is None or e.status >= 500) from None

    def preview_comment(self, number: int, body: str) -> None:
        """The sticky `## Preview` comment: the bot's own comment that starts with PREVIEW_MARK, written when there is
        none and edited only when `body` differs, so a rerun writes nothing."""
        found = self._preview_comment(number)
        if found is None:
            self.rest("write", "POST", f"issues/{number}/comments", {"body": body})
        elif found.get("body") != body:
            self.rest("write", "PATCH", f"issues/comments/{found['id']}", {"body": body})

    def close_preview_comment(self, number: int) -> None:
        """After a sweep: the comment's PREVIEW_LINK_MARK line says the preview went with the pull request; the
        screenshots below it stay. Nothing to do without a comment or a link line."""
        found = self._preview_comment(number)
        if found is None:
            return
        closed = "The preview went down when this pull request closed; the screenshots below stay."
        body = "\n".join(closed if PREVIEW_LINK_MARK in line else line for line in str(found.get("body") or "").split("\n"))
        if body != found.get("body"):
            self.rest("write", "PATCH", f"issues/comments/{found['id']}", {"body": body})

    def store_images(self, number: int, head: str, files: dict[str, bytes]) -> str:
        """The parentless commit that holds exactly `files`, under ASSETS_REF with the tree's own id as the last
        segment, which no clone of a branch fetches. Content-addressed, so a retry that photographed the same pixels
        finds its ref and one that did not gets a new one: nothing is ever overwritten. (blobs, tree, commit, ref with
        a write token, as `.preview/control/post.py` did with the workflow's.)"""
        entries = []
        for name, data in sorted(files.items()):
            _, blob = self.rest("write", "POST", "git/blobs", {"content": base64.b64encode(data).decode(), "encoding": "base64"})
            entries.append({"path": name, "mode": "100644", "type": "blob", "sha": blob["sha"]})
        _, tree = self.rest("write", "POST", "git/trees", {"tree": entries})
        ref = ASSETS_REF.format(number=number, head=head, tree=tree["sha"])
        status, found = self.rest("read", "GET", f"git/ref/{ref[len('refs/'):]}", ok=(404,))
        if status == 200 and isinstance(found, dict):
            return found["object"]["sha"]
        _, commit = self.rest("write", "POST", "git/commits", {"message": f"Preview screenshots of #{number} at {head[:12]}",
                                                               "tree": tree["sha"], "parents": []})
        status, _ = self.rest("write", "POST", "git/refs", {"ref": ref, "sha": commit["sha"]}, ok=(422,))
        if status == 422:
            status, found = self.rest("read", "GET", f"git/ref/{ref[len('refs/'):]}", ok=(404,))
            if status != 200 or not isinstance(found, dict):
                raise GitHubError(f"could not write {ref}")
            return found["object"]["sha"]
        return commit["sha"]

    def open_pulls(self) -> frozenset[int]:
        """Every open pull request's number, from one paged `GET pulls?state=open` with a read token: what a sweep keeps."""
        found, page = set(), 1
        while True:
            _, batch = self.rest("read", "GET", f"pulls?state=open&per_page=100&page={page}")
            found |= {int(pr["number"]) for pr in batch}
            if len(batch) < 100:
                return frozenset(found)
            page += 1

    def _preview_comment(self, number: int) -> Optional[dict]:
        login, page = self.login, 1
        while True:
            _, batch = self.rest("read", "GET", f"issues/{number}/comments?per_page=100&page={page}")
            for item in batch:
                if (item.get("user") or {}).get("login") == login and str(item.get("body") or "").startswith(PREVIEW_MARK):
                    return item
            if len(batch) < 100:
                return None
            page += 1

    def park(self, snap: model.Snapshot, action: model.Park) -> Optional[str]:
        """The safety state first: disarm, the comment (journaled for this head), the review waiver taken off (it ended
        with this landing), and the parked label, after which land/policy fails the PR and the class is terminal. Each
        is a no-op the second time, and a failure before the label leaves the PR to be parked again. Then the review
        request, best-effort: a reviewer GitHub refuses never keeps a PR unparked, and `plan` asks again on a parked PR
        until the request stands. Returns why the request failed, or None."""
        if snap.armed:
            self.disarm(snap.ref.number)
        self.journal(snap, model.Parked(snap.head), park_text(snap, action))
        self.label(snap.ref.number, remove=tuple(n for n in model.OWNER_NO_PREVIEW if n in snap.labels),
                   add=() if model.LABEL_PARKED in snap.labels else (model.LABEL_PARKED,))
        try:
            self.request_review(snap.ref.number, tuple(r for r in action.reviewers if plain(r) not in snap.review_requested))
        except GitHubError as e:
            return str(e)
        return None


class UserHands(Bot):
    """The user's own hands on a repository they merge by hand (`by_hand`): `gh`'s token for the API, and their own git,
    remote, and pre-push hooks for the push. It never arms or merges, and keeps land's journal on this machine, so the
    pull request carries nothing its author would not have written: no journal comment, no label, no receipt."""

    def _token(self, access: Access) -> str:
        held = self._tokens.get("user")
        if held:
            return held[0]
        try:
            done = self._run(["gh", "auth", "token", "--hostname", "github.com"], capture_output=True, text=True, timeout=self._timeout())
        except (OSError, subprocess.TimeoutExpired) as e:
            raise GitHubError(f"gh gave no token for github.com ({e}); the user runs `gh auth login`") from None
        token = (done.stdout or "").strip()
        if done.returncode or not token:
            raise GitHubError("gh is not logged in to github.com; the user runs `gh auth login`")
        self._tokens["user"] = (token, float("inf"))
        return token

    @property
    def login(self) -> str:
        if self._login is None:
            _, me, _ = self._request("read", "GET", "user")
            if not isinstance(me, dict) or not isinstance(me.get("login"), str):
                raise GitHubError("GET user named no login")
            self._login = me["login"]
        return self._login

    def push(self, cwd: str, branch: str, head: str, default_branch: Optional[str], lease: Optional[str] = None) -> None:
        """`git push origin <head>:refs/heads/<branch>` as the user would type it, their hooks included. Never the
        default branch."""
        if not branch or branch == default_branch or branch.startswith("refs/"):
            raise GitHubError(f"land never pushes {branch or 'no branch'}: only a pull request's own branch")
        argv = ["git", "-C", cwd, "push", "--quiet", "origin", f"{head}:refs/heads/{branch}"]
        if lease:
            argv[5:5] = [f"--force-with-lease=refs/heads/{branch}:{lease}"]
        try:
            done = self._run(argv, env={**os.environ, "GIT_TERMINAL_PROMPT": "0"}, capture_output=True, text=True,
                             timeout=USER_PUSH_TIMEOUT_S)
        except subprocess.TimeoutExpired:
            raise GitHubError(f"git push of {branch} took over {USER_PUSH_TIMEOUT_S} s", transient=True) from None
        if done.returncode:
            raise GitHubError(self._scrub(f"git push of {branch}: {(done.stderr or done.stdout).strip()[:500]}"))

    def arm(self, number: int, expected_head: str, merge_if_clean: bool) -> Literal["armed", "merged"]:
        raise GitHubError(f"{self.repo.slug} merges by hand: land never arms or merges pull request {number}")

    def link_stack(self, below: int, above: int) -> Optional[str]:
        raise GitHubError(f"{self.repo.slug} merges by hand: land stacks none of its pull requests")

    def react(self, ids: tuple[str, ...], add: str, remove: Optional[str] = None) -> None:
        return None

    def journal(self, snap: model.Snapshot, entry: model.JournalEntry, text: str) -> bool:
        """An answer in words is posted as the comment a person writes, `text` alone; every entry is kept on this
        machine, after the post, so a retry may post an answer twice but never drops one."""
        if entry in snap.journal:
            return False
        if isinstance(entry, model.Replied):
            self.rest("write", "POST", f"issues/{snap.ref.number}/comments", {"body": text})
        path = self._journal_path(snap.ref.number)
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("a", encoding="utf-8") as f:
            f.write(json.dumps(journal_text(entry), ensure_ascii=False) + "\n")
        return True

    def _kept(self, number: int) -> tuple[model.JournalEntry, ...]:
        try:
            lines = self._journal_path(number).read_text(encoding="utf-8").splitlines()
        except FileNotFoundError:
            return ()
        return tuple(entry for line in lines if line.strip() and (entry := journal_entry(json.loads(line))))

    def _journal_path(self, number: int):
        return paths.home() / "by-hand" / paths.segment(self.repo.owner) / paths.segment(self.repo.name) / f"{number}.jsonl"

    def park(self, snap: model.Snapshot, action: model.Park) -> Optional[str]:
        """Parked for this head, on this machine, then the review request: a person's next push unparks it."""
        self.journal(snap, model.Parked(snap.head), "")
        try:
            self.request_review(snap.ref.number, tuple(r for r in action.reviewers if plain(r) not in snap.review_requested))
        except GitHubError as e:
            return str(e)
        return None


def hands_for(config: model.RepoConfig) -> type:
    """The user's hands on a repository merged by hand, else the bot's."""
    return UserHands if config.mode is model.RepoMode.BY_HAND else Bot


def park_text(snap: model.Snapshot, action: model.Park) -> str:
    lines = [f"Parked: {model.MAX_FIX_ROUNDS} fix rounds did not get this pull request through, so land stops here and pushes "
             "nothing more.", "", f"Still failing on {snap.head[:12]}: {literal('; '.join(action.failed)) or 'unknown'}", ""]
    for pushed in action.rounds:
        r = pushed.receipt
        if r is None:
            lines.append(f"- {pushed.commit[:12]}: a receipt that does not parse, counted as a round")
            continue
        tried = literal("; ".join(r.tried)) or "no commit subjects"
        lines.append(f"- Round {r.round} ({r.cause}, answering {r.prior[:12]}): {literal('; '.join(r.failed)) or 'unknown'}. Tried: {tried}")
    lines += ["", f"Auto-merge is off. To hand it back to land, remove the `{model.LABEL_PARKED}` label and run "
                  f"`land.py next {snap.ref.text}`; or take it over by hand."]
    return "\n".join(lines)
