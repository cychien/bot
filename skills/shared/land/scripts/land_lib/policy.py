"""The `land/policy` verdict: may this pull request merge without the owner looking at it?

This one file runs in two places and must stay importable alone (stdlib only, no relative imports):
- on GitHub, pasted whole by `land.py setup` into `.github/workflows/land-policy.yml`, where it is the required check,
  and into `.github/workflows/land-refresh.yml`, which reruns that check. It lives inside workflow files because those
  are the paths the bot cannot push (the App has no workflows permission), so no agent can change the rule it is
  judged by;
- in the CLI, imported by land, so "is this PR held, and does it need a preview" is answered by the same function the
  server uses.

The verdict is a pure function of evidence bound to the head it judges: the PR's files, labels, and description now,
each reviewer's latest review with the commit it was given on, the head's preview (the land App's `preview/boot` check
run and the public URL it links, where `.preview/app.json` version 2 is on the base; the Deployment and the
land-preview job, where land-preview.yml still is), and
`.github/land.json` on the default branch (a stacked PR's stack base, never a lower layer's branch), all read live,
including who pushed the head, from the repository's activity log rather than the event's sender (the owner opening a
PR on a branch the bot pushed is not the owner pushing it).

An approval given on an older commit counts for the head only when the head's diff is, byte for byte, the diff GitHub
showed the reviewer. That diff is the commit against the PR's `base.sha` at the moment of the review, which the
review's land-refresh run records in its run-name, written by GitHub from the review event.
"""
from __future__ import annotations

import base64
import binascii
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
from typing import Callable, Literal, Optional

CHECK_NAME = "land/policy"
REFRESH_NAME = "land/refresh"
LABEL_PARKED = "land:parked"
LABEL_NO_REVIEW = "land:no-review"
LABEL_NO_PREVIEW = "land:no-preview"
OWNER_NO_PREVIEW = (LABEL_NO_REVIEW, LABEL_NO_PREVIEW)
LABEL_DO_NOT_MERGE = "do not merge"
NOT_READY_HEADING = "Not ready to merge"
CONFIG_PATH = ".github/land.json"
WORKFLOW_PATH = ".github/workflows/land-policy.yml"
REFRESH_PATH = ".github/workflows/land-refresh.yml"
WORKFLOW_PATHS = (WORKFLOW_PATH, REFRESH_PATH)
REVIEW_EVENT = "pull_request_review"
PREVIEW_WORKFLOW = "land-preview"
PREVIEW_WORKFLOW_PATH = ".github/workflows/land-preview.yml"
PREVIEW_CHECK = "preview/boot"
PREVIEW_CONTROL = ".preview/control/**"
GATE_PATHS = (CONFIG_PATH, ".github/workflows/**", PREVIEW_CONTROL)
PREVIEW_ENVIRONMENT_PREFIX = "land-preview/pr-"
PREVIEW_TASK = "land-preview"
PREVIEW_RUN_PREFIX = "preview"
PREVIEW_ACTIONS = ("opened", "synchronize", "reopened")
PREVIEW_SKIP_REASONS = ("fork", "missing-secret")
PREVIEW_APP_PATH = ".preview/app.json"
SPRITE_PREVIEWS_VERSION = 2
LAND_APP_ENV = "LAND_APP_ID"  # setup writes the land App's id into both workflows' env: only the owner can push a workflow
BOOT_ID_PREFIX = "land-boot/v1"
BOOT_OUTCOMES = ("ready", "failed", "no-sprite", "not-requested", "waived", "docs")
REVISION_HEADER = "X-Preview-Revision"
PREVIEW_FETCH_S = 90  # a Sprite woken from cold answers well inside it
PREVIEW_FETCH_EVERY_S = 3
SPRITE_PREVIEW_URL = (r"https://(?P<key>[a-z0-9](?:-?[a-z0-9])*)-pr-{number}(?:-[a-z][a-z0-9-]{{0,15}})?"
                      r"--(?P<tail>[a-z0-9-]+--default--[a-z0-9-]+)\.sprites\.app(?:/[^\s<>\"'`]*)?")
HOST_LABEL_MAX = 63
TARGET_MAX = 16
REQUEST_MARKER = "<!-- land:preview-request v1 "
ASKED_REASON = "asked: the author asked the owner to see this change"
OWNER_REVIEWS_REASON = "owner: the owner reviews it without a preview"
PREVIEW_SWITCH_REASON = f"gate: {PREVIEW_APP_PATH} changes what serves this repository's previews"
ACTIONS_LOGIN = "github-actions[bot]"
DOCS_ROOT_FILE = re.compile(r"(?:README|CONTRIBUTING|CHANGELOG|LICENSE|AGENTS)(?:\.(?:md|markdown|rst|txt))?")
LEGACY_PREVIEW_KEYS = ("preview", "preview_cleanup", "preview_timeout_s")
VERDICT_EVENT = "pull_request_target"
# The annotation a verdict that waits for a review leaves on its check run, with the head as its message: GitHub moves
# an approval to the new head when it rebases a stacked layer, so the reviews list cannot tell whether one counts.
REVIEW_WANTED = "land/policy waits for a review"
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


PreviewKind = Literal["fly", "sprite"]
BootOutcome = Literal["ready", "failed", "no-sprite", "not-requested", "waived", "docs"]


@dataclasses.dataclass(frozen=True)
class Rules:
    """The part of `.github/land.json` the verdict uses. `unreadable` fails every PR, whatever else holds: a gate with
    no rules is closed, and no approval opens it."""

    design: tuple[str, ...] = ()
    content: tuple[str, ...] = ()
    reviewers: tuple[str, ...] = ()
    previews: Optional[PreviewKind] = None  # what serves the base's previews: `preview_kind`
    unreadable: bool = False


@dataclasses.dataclass(frozen=True)
class Approval:
    """A reviewer's latest review, when it is APPROVED, given on `commit`. `change_ids` are the diffs it covers: the
    commit against the base GitHub showed the reviewer when its review run recorded that base, else, for a PR on the
    default branch only, the commit against that branch now. `exact` says the approval also counts for `commit` itself
    with no diff to compare: true only on the default branch, which no one rewrites, so the same commit there is the
    same change. A stacked layer's base is a branch that can be rewritten under an unchanged head."""

    login: str
    commit: str
    change_ids: frozenset[str]
    exact: bool = True
    void: Optional[str] = None  # why this approval cannot count, said in the verdict instead of a bare "waits"


@dataclasses.dataclass(frozen=True)
class PreviewMissing:
    pass


@dataclasses.dataclass(frozen=True)
class PreviewReady:
    url: str


@dataclasses.dataclass(frozen=True)
class PreviewFailed:
    reason: str


@dataclasses.dataclass(frozen=True)
class PreviewUnavailable:
    reason: Literal["fork", "missing-secret", "no-sprite"]  # "missing-secret" goes with the Fly previews


PreviewEvidence = PreviewMissing | PreviewReady | PreviewFailed | PreviewUnavailable


@dataclasses.dataclass(frozen=True)
class Boot:
    """The head's `preview/boot`: the land App's newest check run of that name, or the job of the newest land-preview run."""

    state: Literal["success", "failure", "pending"]
    url: str = ""


@dataclasses.dataclass(frozen=True)
class BootReport:
    """The land App's newest `preview/boot` check run on a head, as the gateway wrote it for a machine: the only writer
    of that App's check runs. `key` names what the report answered, so land can tell a report that is still owed."""

    outcome: BootOutcome
    key: str
    state: Literal["success", "failure", "pending"]
    url: str = ""      # details_url: the preview's landing page for "ready"
    summary: str = ""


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
    head_config_readable: bool            # True when the PR does not touch `.github/land.json`
    owner: str
    base_problem: Optional[str] = None    # why the PR's base cannot be judged: not the default branch, and no stack on it
    preview_switch: bool = False          # the head's preview_kind differs from the base's: merging it turns previews on or off
    preview: PreviewEvidence = dataclasses.field(default_factory=PreviewMissing)
    boot: Optional[Boot] = None


@dataclasses.dataclass(frozen=True)
class Verdict:
    ok: bool
    reasons: tuple[str, ...]
    wants_review: bool = False  # it waits for a reviewer's approval of this head, whatever approvals GitHub lists on it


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
    unknown = sorted(set(data) - {"version", "mode", *LIST_KEYS, *LEGACY_PREVIEW_KEYS})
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


def preview_kind(app_json: Optional[str], workflow: bool) -> Optional[PreviewKind]:
    """What serves a repository's previews, from its default branch: "fly" while land-preview.yml is there, else
    "sprite" when `.preview/app.json` says version 2 or does not parse (the runtime then reports why each boot fails),
    else None. Only the version is read here; the contract itself has one parser, the preview runtime. The CLI and the
    verdict share this, so they cannot disagree about a repository."""
    if workflow:
        return "fly"
    if app_json is None:
        return None
    try:
        data = json.loads(app_json)
    except ValueError:
        return "sprite"
    if not isinstance(data, dict):
        return "sprite"
    return "sprite" if data.get("version") == SPRITE_PREVIEWS_VERSION else None


def request_key(body: str, labels: frozenset[str]) -> str:
    """What a boot report answers: sha256 over the description's request block lines and the waiver labels present,
    16 hex characters. The head is not in it: a check run already sits on one commit."""
    blocks = [line.strip() for line in (body or "").split("\n") if line.strip().startswith(REQUEST_MARKER.strip())]
    asked = {"request": blocks, "waived": sorted(labels & frozenset(OWNER_NO_PREVIEW))}
    return hashlib.sha256(json.dumps(asked, sort_keys=True).encode()).hexdigest()[:16]


def boot_id(outcome: str, key: str) -> str:
    """A boot report's `external_id`: `land-boot/v1/<outcome>/<key>`."""
    return f"{BOOT_ID_PREFIX}/{outcome}/{key}"


def parse_boot_id(external_id: object) -> Optional[tuple[str, str]]:
    """(outcome, key) of a boot report's `external_id`, or None for anything else."""
    found = re.fullmatch(rf"{re.escape(BOOT_ID_PREFIX)}/([a-z-]+)/([0-9a-f]{{16}})", str(external_id or ""))
    return (found.group(1), found.group(2)) if found and found.group(1) in BOOT_OUTCOMES else None


def rules(config_text: Optional[str], previews: Optional[PreviewKind] = None) -> Rules:
    """Rules from the text of `.github/land.json`, with what serves its previews (`preview_kind`);
    `Rules(unreadable=True)` when it is missing, is not JSON, or is not a valid version 1 config."""
    if config_text is None:
        return Rules(unreadable=True)
    try:
        data = json.loads(config_text)
    except ValueError:
        return Rules(unreadable=True)
    if config_problems(data):
        return Rules(unreadable=True)
    return Rules(design=tuple(data.get("design", [])), content=tuple(data.get("content", [])),
                 reviewers=tuple(data.get("reviewers", [])), previews=previews)


def review_reasons(files: tuple[str, ...], r: Rules) -> tuple[str, ...]:
    """Why a person must look, one entry per matching file and kind: "gate: <path>", "design: <path>", "content: <path>".
    A renamed file counts under both names,
    because `files` holds both."""
    reasons = []
    for kind, globs in (("gate", GATE_PATHS), ("design", r.design), ("content", r.content)):
        reasons += [f"{kind}: {path}" for path in files if any(matches(path, glob) for glob in globs)]
    return tuple(reasons)


def asks_owner(body: str) -> bool:
    """The description's preview request asks for shots, the author's word that the owner sees this change. Only one
    block, in the canonical encoding the codec writes, of a no-preview request whose reason is one non-blank line of at
    most 300 characters, lets a change go unseen; any other block asks."""
    blocks = [line.strip() for line in (body or "").split("\n") if line.strip().startswith(REQUEST_MARKER.strip())]
    if not blocks:
        return False
    if len(blocks) > 1 or not blocks[0].startswith(REQUEST_MARKER) or not blocks[0].endswith(" -->"):
        return True
    encoded = blocks[0][len(REQUEST_MARKER):-len(" -->")]
    try:
        data = json.loads(base64.urlsafe_b64decode(encoded + "=" * (-len(encoded) % 4)).decode())
    except (binascii.Error, UnicodeDecodeError, ValueError):
        return True
    if not (isinstance(data, dict) and set(data) == {"evidence", "session"} and data["session"] in ("reviewer", "signed-out")
            and isinstance(data["evidence"], dict) and set(data["evidence"]) == {"no_shot"}):
        return True
    reason = data["evidence"]["no_shot"]
    try:
        canonical = base64.urlsafe_b64encode(json.dumps(data, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()).decode()
    except UnicodeEncodeError:
        return True
    return not (isinstance(reason, str) and reason.strip() and len(reason) <= 300 and not re.search(r"[\x00-\x1f\x7f]", reason)
                and canonical.rstrip("=") == encoded)


def has_request(body: str) -> bool:
    return any(line.strip().startswith(REQUEST_MARKER.strip()) for line in (body or "").split("\n"))


def held_reasons(files: tuple[str, ...], body: str, labels: frozenset[str], r: Rules) -> tuple[str, ...]:
    """Why a person must look. In a repository that requires previews, a description with a preview request carries its
    author's judgment, which replaces the design and content paths: ASKED_REASON when it asks the owner to see the change, nothing when it asks for no
    preview. Without one the paths decide. Gate paths always hold, and LABEL_NO_PREVIEW adds OWNER_REVIEWS_REASON: the
    owner's `/no-preview` takes the preview away and keeps their review."""
    paths = review_reasons(files, r)
    if r.previews and has_request(body):
        paths = tuple(reason for reason in paths if reason.startswith("gate:")) + ((ASKED_REASON,) if asks_owner(body) else ())
    return paths + ((OWNER_REVIEWS_REASON,) if LABEL_NO_PREVIEW in labels else ())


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


def counts(approval: Approval, facts: Facts) -> bool:
    """The approval covers the head: the diff it covers is the head's diff exactly, or it was given on the head itself
    where that alone means the same change (`exact`)."""
    return (approval.exact and approval.commit == facts.head) or (facts.change_id is not None and facts.change_id in approval.change_ids)


def counting(facts: Facts, r: Rules) -> tuple[Approval, ...]:
    """The approvals by a reviewer, not since replaced by their request for changes, that count for the head."""
    reviewers = r.reviewers or (facts.owner,)
    return tuple(a for a in facts.approvals if a.login in reviewers and a.login not in facts.changes_requested_by and counts(a, facts))


def reviewed_by_owner(facts: Facts, r: Rules) -> Optional[str]:
    """The reviewer this head counts as reviewed by, or None.

    reviewers = r.reviewers or (facts.owner,)
    facts.author in reviewers and facts.head_pushed_by == facts.author
                                    -> facts.author: the owner opened it and pushed this head with their own login, as
                                       setup does for the workflow and the config. GitHub lets nobody approve their own
                                       PR, so authorship stands for the review. A head the bot pushed onto it does not.
    the first of counting(facts, r) -> its login
    else                            -> None
    """
    reviewers = r.reviewers or (facts.owner,)
    if facts.author in reviewers and facts.head_pushed_by == facts.author:
        return facts.author
    found = counting(facts, r)
    return found[0].login if found else None


def docs_only(files: tuple[str, ...]) -> bool:
    """Every path, both names of a rename included, is documentation: under `docs/`, or a root README, CONTRIBUTING,
    CHANGELOG, LICENSE, or AGENTS file. An empty diff is not docs-only. The installer vendors this function into CI."""
    return bool(files) and all(path.startswith("docs/") or DOCS_ROOT_FILE.fullmatch(path) for path in files)


def _needs_preview(facts: Facts, reasons: tuple[str, ...]) -> bool:
    """A held change with code in it, held for a design or content path or because its author asked the owner to see
    it: the only kind whose release waits for its preview. The owner's no-review or no-preview label, a gate-only change,
    and docs alone have none to wait for."""
    return (not facts.labels & frozenset(OWNER_NO_PREVIEW) and any(not reason.startswith("gate:") for reason in reasons)
            and not docs_only(facts.files))


def _reruns_when(kind: Optional[PreviewKind]) -> str:
    return f"{PREVIEW_CHECK} completes" if kind == "sprite" else "land-preview finishes"


def _preview_verdict(facts: Facts, by: str, kind: Optional[PreviewKind] = None) -> Verdict:
    head = facts.head[:12]
    evidence = facts.preview
    if isinstance(evidence, PreviewReady):
        return Verdict(True, (f"passes: approved by {by}, with the preview of {head} at {evidence.url}",))
    if isinstance(evidence, PreviewUnavailable) and evidence.reason == "no-sprite":
        return Verdict(False, (f"approved by {by}, but {head} was not published from a Sprite, so it has no preview; "
                               "the owner's /no-preview releases it without one",))
    if isinstance(evidence, PreviewUnavailable):
        why = "it comes from a fork" if evidence.reason == "fork" else "the repository holds no preview token"
        return Verdict(True, (f"passes: approved by {by}; {head} has no preview because {why}",))
    if isinstance(evidence, PreviewFailed):
        return Verdict(False, (f"approved by {by}, but the preview of {head} failed: {evidence.reason}",))
    return Verdict(False, (f"approved by {by}, but no preview of {head} is ready yet; land-refresh reruns this verdict when {_reruns_when(kind)}",))


def boot_required(facts: Facts, r: Rules) -> bool:
    """Whether the head must show a green `preview/boot` before anything else passes it.

    fly      every head: the workflow reports on each, a skip included
    sprite   only a head whose description asks for shots and that the owner's label does not waive. Land reports the
             others too, but no verdict waits on a machine for a pull request that asks nothing of it (the owner's own
             setup pull request is published from no Sprite and merges with every Sprite asleep)
    """
    if r.previews == "sprite":
        return asks_owner(facts.body) and not facts.labels & frozenset(OWNER_NO_PREVIEW)
    return bool(r.previews)


def verdict(facts: Facts, r: Rules) -> Verdict:
    """`_review_verdict`, and where `boot_required` a green `preview/boot` on the head as well: what is on the default
    branch is the only switch for previews, so no ruleset has to name the check."""
    judged = _review_verdict(facts, r)
    if not (judged.ok and boot_required(facts, r)):
        return judged
    boot, head = facts.boot or Boot("pending"), facts.head[:12]
    if boot.state == "failure":
        where = "see the pull request's Preview comment" if r.previews == "sprite" else "see the land-preview run"
        return Verdict(False, (f"{PREVIEW_CHECK} failed on {head}: {boot.url or where}",))
    if boot.state == "pending":
        return Verdict(False, (f"waits for {PREVIEW_CHECK} on {head}; land-refresh reruns this verdict when {_reruns_when(r.previews)}",))
    return judged


def _review_verdict(facts: Facts, r: Rules) -> Verdict:
    """
    base_problem                    -> fail: a base other than the default branch has no rules to judge by
    r.unreadable                    -> fail; no approval, label, or authorship releases it
    LABEL_PARKED in labels          -> fail
    a `## Not ready to merge` heading, or LABEL_DO_NOT_MERGE
                                    -> fail
    CONFIG_PATH in files and its head copy does not parse
                                    -> fail
    reasons = held_reasons: gate paths; the author's preview request, or without one the design and content paths;
              and LABEL_NO_PREVIEW
    held = any "gate:" reason, or (any reason and LABEL_NO_REVIEW not in labels)
    not held                        -> pass
    by = reviewed_by_owner(facts, r)
    by is None                      -> fail, waits for a reviewer's approval of this head
    by is the author                -> pass
    preview/boot is a required check and _needs_preview (no LABEL_NO_REVIEW or LABEL_NO_PREVIEW)
                                    -> facts.preview, the head's Deployment: ready or unavailable (a fork, no token)
                                       passes; missing, pending, or failed fails, and land-refresh reruns the verdict
                                       when land-preview completes
    else                            -> pass

    The ruleset does not dismiss stale approvals; this function is what binds an approval to a head.
    """
    if facts.base_problem:
        return Verdict(False, (facts.base_problem,))
    if r.unreadable:
        return Verdict(False, ("the base branch's .github/land.json is missing or unreadable; no PR merges until the owner repairs it",))
    if LABEL_PARKED in facts.labels:
        return Verdict(False, ("parked: the steward gave up after two fix rounds; the owner decides",))
    if marked_not_ready(facts.body, facts.labels):
        return Verdict(False, ("the description lists a verification check that failed or could not run",))
    if CONFIG_PATH in facts.files and not facts.head_config_readable:
        return Verdict(False, (f"this PR's {CONFIG_PATH} is not a valid version {CONFIG_VERSION} config",))
    reasons = ((PREVIEW_SWITCH_REASON,) if facts.preview_switch else ()) + held_reasons(facts.files, facts.body, facts.labels, r)
    gate = any(reason.startswith("gate:") for reason in reasons)
    if not (gate or (reasons and LABEL_NO_REVIEW not in facts.labels)):
        why = ("the owner waived review of this PR" if reasons else "its author judged it needs no review" if r.previews and has_request(facts.body)
               else "no design, content, or gate path changed")
        return Verdict(True, (f"passes: {why}",))
    reviewers = r.reviewers or (facts.owner,)
    by = reviewed_by_owner(facts, r)
    if by is None:
        voided = tuple(f"{a.login}'s approval of {a.commit[:12]} does not count: {a.void}" for a in facts.approvals if a.void and a.login in reviewers)
        return Verdict(False, (f"waits for {' or '.join(reviewers)} to approve {facts.head[:12]}", *voided, *reasons), wants_review=True)
    if by == facts.author:
        return Verdict(True, (f"passes: {by} opened this PR and pushed its head",))
    if r.previews and _needs_preview(facts, reasons):
        return _preview_verdict(facts, by, r.previews)
    return Verdict(True, (f"passes: approved by {by}",))


# --- on the runner -------------------------------------------------------------------------------------------------------


def run_name(event: str, action: str, number: int, head_repo_id: int, head_sha: str) -> str:
    """`land/<event>/<action>/<pr>/<head repo id>/<head sha>`, the workflow's `run-name:` expression in Python."""
    return f"{RUN_NAME_PREFIX}/{event}/{action}/{number}/{head_repo_id}/{head_sha}"


def refresh_run_name(event: str, action: str, number: int, head_repo_id: int, head_sha: str, base_sha: str, review_id: str) -> str:
    """land-refresh.yml's `run-name:` in Python: `run_name(...)/<base sha>/<review id>`. The base and the review come
    from GitHub's event, so a review's run records the base GitHub showed the reviewer; `review_id` is "" off reviews."""
    return f"{run_name(event, action, number, head_repo_id, head_sha)}/{base_sha}/{review_id}"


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

    def review_base(self, repo: str, number: int, review_id: int, commit: str) -> Optional[str]:
        """The PR's `base.sha` when review `review_id` was submitted on `commit`, from that review's land-refresh run:
        the run-name GitHub wrote from the event. None when no such run exists (the refresh workflow predates the
        record, or the event's head was not `commit`) or GitHub would not list the runs: the approval then covers only
        what it would without the record."""
        workflow = REFRESH_PATH.rsplit("/", 1)[1]
        status, text = self.call("GET", f"repos/{repo}/actions/workflows/{workflow}/runs?event={REVIEW_EVENT}&head_sha={commit}&per_page=100")
        if status != 200:
            return None
        for run in json.loads(text).get("workflow_runs", []):
            if (run.get("head_repository") or {}).get("full_name") != repo:
                continue
            parts = str(run.get("display_title", "")).split("/")
            if (len(parts) == 8 and parts[:2] == [RUN_NAME_PREFIX, REVIEW_EVENT] and parts[3] == str(number)
                    and parts[5] == commit and parts[7] == str(review_id) and re.fullmatch(r"[0-9a-f]{40}", parts[6])):
                return parts[6]
        return None

    def base_moves(self, repo: str, number: int, base: str) -> Optional[tuple[tuple[str, Optional[str]], ...]]:
        """Every time the PR's base moved under it: its timeline's base changes and force pushes, with the new tip of a
        force push taken from the base branch's activity log at the same second when it is there. None when GitHub would
        not give the timeline, which counts as a move."""
        try:
            events = self.pages(f"repos/{repo}/issues/{number}/timeline")
        except (RuntimeError, ValueError):
            return None
        tips = {str(e.get("timestamp")): e.get("after") for e in self._activity(repo, base) if e.get("activity_type") == "force_push"}
        return tuple((str(e["created_at"]), tips.get(str(e["created_at"])) if e.get("event") == "base_ref_force_pushed" else None)
                     for e in events if e.get("event") in ("base_ref_force_pushed", "base_ref_changed") and e.get("created_at"))

    def _activity(self, repo: str, branch: str) -> list:
        ref = urllib.parse.quote(f"refs/heads/{branch}", safe="")
        status, text = self.call("GET", f"repos/{repo}/activity?ref={ref}&per_page=100")
        return json.loads(text) if status == 200 else []

    def became_head(self, repo: str, branch: str, commit: str) -> Optional[str]:
        """When `commit` first became the tip of `branch` (a reviewer may have loaded it then, even if the head moved away
        and back), from the activity log; None when the log does not say (it holds the newest 100 entries)."""
        times = sorted(str(e["timestamp"]) for e in self._activity(repo, branch)
                       if e.get("after") == commit and e.get("activity_type") in PUSHES and e.get("timestamp"))
        return times[0] if times else None

    def contains(self, repo: str, commit: str, ancestor: str) -> bool:
        """Whether `commit` has `ancestor` in its history: GitHub's compare of the two says behind by nothing."""
        status, text = self.call("GET", f"repos/{repo}/compare/{ancestor}...{commit}")
        return status == 200 and json.loads(text).get("status") in ("ahead", "identical")

    def change_id(self, repo: str, base: str, commit: str) -> Optional[str]:
        status, text = self.call("GET", f"repos/{repo}/compare/{urllib.parse.quote(base, safe='')}...{commit}", "application/vnd.github.diff")
        return change_id(text) if status == 200 else None


def moved_during(moves: tuple[tuple[str, Optional[str]], ...], became_head: Optional[str], submitted_at: Optional[str],
                 precedes: Callable[[str], bool]) -> Optional[str]:
    """When the base moved while the reviewed commit was under review, or None when it did not. Pure but for `precedes`.

    The record is `base.sha` at the submission; GitHub moves `base.sha` when the base is force-pushed or changed, so a
    move between the moment the commit first became the head and the submission means the reviewer may have read the
    diff against the base before it. `moves` are (time, the base's new tip or None when unknown); a move whose new tip
    the commit already contains (`precedes`) happened before the commit existed, as when a stack is rebased bottom-up,
    and is not one. An unknown time is a move. Times are GitHub's ISO 8601 UTC strings, compared as text."""
    if not became_head or not submitted_at:
        return "unknown"
    for at, tip in moves:
        if became_head <= at <= submitted_at and not (tip and precedes(tip)):
            return at
    return None


def rules_base(pr: dict, default: Optional[str]) -> tuple[str, Optional[str]]:
    """(the ref `.github/land.json` is read at, why the PR cannot be judged or None). Pure.

    default unknown                       -> refuse: there is no way to tell a lower layer from the default branch
    a stack whose base ref is the default -> that ref
    a stack on any other base             -> refuse
    no stack, base ref is the default     -> that ref, as before stacks
    no stack, any other base              -> refuse: opened on a lower layer and not linked yet, or unlinked
    """
    base = pr["base"]["ref"]
    if not default:
        return base, "GitHub did not name the repository's default branch, so the rules cannot be read"
    stack = pr.get("stack") or None
    under = ((stack or {}).get("base") or {}).get("ref") if stack else base
    if under == default:
        return default, None
    if stack:
        return base, f"this PR's stack is based on {under}, not {default}; only the default branch's rules judge it"
    return base, f"this PR is based on {base}, not {default}: it waits until it is stacked on {default}"


def preview_run_name(action: str, number: int, head_repo_id: int, head_sha: str) -> str:
    """land-preview.yml's `run-name:` for a pull request event, in Python."""
    return f"{PREVIEW_RUN_PREFIX}/{action}/{number}/{head_repo_id}/{head_sha}"


def parse_preview_run_name(title: object) -> Optional[tuple[str, int, int, str]]:
    """(action, pull request, head repository id, head) from a land-preview run-name of a deploy, else None: the close,
    the sweep, and anything else."""
    parts = str(title or "").split("/")
    if (len(parts) == 5 and parts[0] == PREVIEW_RUN_PREFIX and parts[1] in PREVIEW_ACTIONS and parts[2].isdigit()
            and parts[3].isdigit() and re.fullmatch(r"[0-9a-f]{40}", parts[4])):
        return parts[1], int(parts[2]), int(parts[3]), parts[4]
    return None


def _payload(deployment: dict) -> dict:
    data = deployment.get("payload")
    if isinstance(data, str):
        try:
            data = json.loads(data)
        except ValueError:
            return {}
    return data if isinstance(data, dict) else {}


def _untrusted(deployment: dict, run: Optional[dict], repo: str, number: int, head: str) -> Optional[str]:
    """Why a Deployment is not land-preview's evidence for this head, or None. Any job with `deployments: write` writes
    as github-actions[bot] with whatever payload it likes, so the run the payload names must be land-preview's own, on
    `pull_request_target`, for this pull request and head."""
    data = _payload(deployment)
    if deployment.get("sha") != head or deployment.get("task") != PREVIEW_TASK:
        return "the Deployment is not for this head"
    if (deployment.get("creator") or {}).get("login") != ACTIONS_LOGIN:
        return "the Deployment was not created by GitHub Actions"
    if deployment.get("transient_environment") is not True or deployment.get("production_environment") is not False:
        return "the Deployment is not a transient preview environment"
    if data.get("version") != 1 or data.get("pull_request") != number or data.get("head") != head:
        return "the Deployment's payload does not name this pull request and head"
    if run is None:
        return "the run that wrote the Deployment cannot be read"
    named = parse_preview_run_name(run.get("display_title"))
    if (run.get("path") != PREVIEW_WORKFLOW_PATH or run.get("event") != VERDICT_EVENT
            or (run.get("repository") or {}).get("full_name") != repo or not named or named[1] != number or named[3] != head):
        return f"the Deployment was not written by {PREVIEW_WORKFLOW_PATH} for this pull request and head"
    return None


def read_preview(api: Api, repo: str, number: int, head: str) -> PreviewEvidence:
    """The preview evidence for exactly `head`: the newest Deployment in the pull request's preview environment for that
    commit, checked against the run that wrote it, judged by its latest status alone. An older green Deployment under a
    newer one is never looked for. A request that fails raises."""
    environment = urllib.parse.quote(f"{PREVIEW_ENVIRONMENT_PREFIX}{number}", safe="")
    listed = api.json(f"repos/{repo}/deployments?sha={head}&environment={environment}&task={PREVIEW_TASK}&per_page=1")
    if not listed:
        return PreviewMissing()
    deployment = listed[0]
    run_id = _payload(deployment).get("run_id")
    run = None
    if isinstance(run_id, int) and not isinstance(run_id, bool):
        status, text = api.call("GET", f"repos/{repo}/actions/runs/{run_id}")
        if status not in (200, 404):
            raise RuntimeError(f"GET actions/runs/{run_id}: HTTP {status}")
        run = json.loads(text) if status == 200 else None
    problem = _untrusted(deployment, run, repo, number, head)
    if problem:
        return PreviewFailed(problem)
    statuses = api.json(f"repos/{repo}/deployments/{deployment['id']}/statuses?per_page=1")
    if not statuses:
        return PreviewMissing()
    latest = statuses[0]
    if (latest.get("creator") or {}).get("login") != ACTIONS_LOGIN:
        return PreviewFailed("the Deployment's status was not written by GitHub Actions")
    state, description = latest.get("state"), str(latest.get("description") or "").strip()
    if state == "success":
        url = str(latest.get("environment_url") or "")
        return PreviewReady(url) if re.fullmatch(r"https://[^\s<>\"'`]+", url) else PreviewFailed("the Deployment has no https link")
    if state in ("failure", "error"):
        return PreviewFailed(description or "the deploy failed")
    skipped = _payload(deployment).get("skipped")
    if state == "inactive" and skipped in PREVIEW_SKIP_REASONS:
        return PreviewUnavailable(skipped)
    return PreviewMissing()


# --- Sprite previews: the land App's check run and the URL it links ---------------------------------------------------


def preview_switch(api: Api, repo: str, files: tuple[str, ...], head: str, base_kind: Optional[PreviewKind]) -> bool:
    """Whether the head changes what `preview_kind` says: a pull request that does turns previews on or off for every
    later one, so it is held as a gate change. Editing a target or its environment keeps the kind and is not held.

    A request that fails raises."""
    if PREVIEW_APP_PATH not in files:
        return False
    at_head = preview_kind(api.text_at(repo, PREVIEW_APP_PATH, head), api.text_at(repo, PREVIEW_WORKFLOW_PATH, head) is not None)
    return at_head != base_kind


def land_app(environ: dict) -> Optional[int]:
    """The land App's id from the workflow's own env, or None when this copy of the workflow names none."""
    text = str(environ.get(LAND_APP_ENV) or "")
    return int(text) if text.isdigit() and int(text) > 0 else None


def boot_report(run: dict) -> Optional[BootReport]:
    """A check run of the land App as a BootReport, or None when its `external_id` is not a boot report's. Pure.

    status not completed                              -> state "pending"
    outcome "failed", or any conclusion but success   -> "failure"
    else                                              -> "success"
    """
    parsed = parse_boot_id(run.get("external_id"))
    if parsed is None:
        return None
    outcome, key = parsed
    if run.get("status") != "completed":
        state = "pending"
    elif outcome == "failed" or run.get("conclusion") != "success":
        state = "failure"
    else:
        state = "success"
    output = run.get("output") or {}
    return BootReport(outcome, key, state, str(run.get("details_url") or ""), str(output.get("summary") or output.get("title") or ""))


def read_sprite_boot(api: Api, repo: str, head: str, app_id: int) -> Optional[BootReport]:
    """The land App's newest `preview/boot` check run on `head`, or None when it reported none.

    GET repos/<repo>/commits/<head>/check-runs?check_name=preview%2Fboot&app_id=<app_id>&filter=latest&per_page=100
    keep runs whose name is PREVIEW_CHECK, head_sha is `head`, and app.id is `app_id` (the query's filter is not trusted),
    take the highest id: a later report replaces an earlier one, as the owner's waiver replaces a red boot.
    A check run is the App's alone to write, and the gateway is the only holder of that App's `checks: write`, so no
    workflow, pull request, or machine token can forge one. A request that fails raises."""
    query = urllib.parse.urlencode({"check_name": PREVIEW_CHECK, "app_id": app_id, "filter": "latest", "per_page": 100})
    runs = [run for run in api.json(f"repos/{repo}/commits/{head}/check-runs?{query}").get("check_runs", [])
            if run.get("name") == PREVIEW_CHECK and run.get("head_sha") == head and (run.get("app") or {}).get("id") == app_id]
    reports = [(run["id"], boot_report(run)) for run in runs]
    reports = [(found, report) for found, report in reports if report is not None]
    return max(reports, key=lambda pair: pair[0])[1] if reports else None


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _fetch_once(url: str, timeout: float, opener) -> tuple[Optional[int], Optional[str]]:
    request = urllib.request.Request(url, method="GET", headers={"User-Agent": "land-policy"})
    try:
        response = opener.open(request, timeout=timeout)
    except urllib.error.HTTPError as e:
        response = e
    except (OSError, ValueError):
        return None, None
    with response:
        found = response.headers.get_all(REVISION_HEADER) or []
        return response.status if hasattr(response, "status") else response.code, found[0].strip() if len(found) == 1 else None


def repo_key(name: str) -> str:
    """The repository's name as the runtime writes it into a host label (services/box/src/preview/names.ts)."""
    return re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")


def is_sprite_preview(url: str, repo: str, number: int) -> bool:
    """Whether `url` is `repo`'s pull request `number` preview on a Sprite: https, no credentials or port, the host the
    runtime's service label for this repository and number. The name part is the repository's key, or a cut of it only
    when the uncut label could not fit a host label."""
    try:
        parts = urllib.parse.urlsplit(url)
    except ValueError:
        return False
    found = re.fullmatch(SPRITE_PREVIEW_URL.format(number=int(number)), url or "")
    if not found or parts.scheme != "https" or parts.username is not None or parts.password is not None or parts.port is not None:
        return False
    full, key = repo_key(repo.rsplit("/", 1)[-1]), found["key"]
    longest = len(full) + len(f"-pr-{int(number)}-") + TARGET_MAX + len(f"--{found['tail']}")
    return key == full or (full.startswith(key) and longest > HOST_LABEL_MAX)


def fetch_revision(url: str, budget_s: float = PREVIEW_FETCH_S, sleep: Callable = time.sleep,
                   clock: Callable = time.monotonic, opener=None) -> tuple[Optional[int], Optional[str]]:
    """(status, the response's X-Preview-Revision) of one GET of `url`, the only request the verdict makes outside GitHub.

    No redirect is followed (the front proxy puts the header on every response, a sign-in redirect included), no
    credential is sent, and the body is not read. A refused or timed-out connection and a 503 (the Sprite waking, the
    app still booting) are asked again every PREVIEW_FETCH_EVERY_S until `budget_s` is spent; (None, None) when nothing
    ever answered."""
    opener = opener or urllib.request.build_opener(_NoRedirect)
    deadline = clock() + budget_s
    while True:
        status, revision = _fetch_once(url, max(1.0, min(30.0, deadline - clock())), opener)
        if status is not None and status != 503:
            return status, revision
        if clock() + PREVIEW_FETCH_EVERY_S >= deadline:
            return status, revision if status is not None else None
        sleep(PREVIEW_FETCH_EVERY_S)


def sprite_evidence(report: Optional[BootReport], repo: str, number: int, head: str, fetch: Optional[Callable] = None) -> PreviewEvidence:
    """The preview evidence for exactly `head` from its boot report. Pure but for `fetch`.

    no report, or pending                 -> PreviewMissing
    failed                                -> PreviewFailed(its summary)
    no-sprite                             -> PreviewUnavailable("no-sprite")
    not-requested, waived, docs           -> PreviewMissing: reported before the description asked for shots; land reports again
    ready, url not is_sprite_preview(url, repo, number)
                                          -> PreviewFailed: the link is not this pull request's Sprite preview
    ready: status, revision = fetch(url)
      revision == head and status is 2xx  -> PreviewReady(url)
      revision == head, any other status  -> PreviewFailed: the link answers with that status
      revision is another commit          -> PreviewFailed: an older head's preview still serves, or a newer one took over
      else                                -> PreviewFailed: the preview did not answer within PREVIEW_FETCH_S
    The check says land booted the head; the fetch proves what the owner's link serves right now.
    """
    if report is None or report.state == "pending":
        return PreviewMissing()
    if report.outcome == "failed" or report.state == "failure":
        return PreviewFailed(report.summary or "land reported the boot failed")
    if report.outcome == "no-sprite":
        return PreviewUnavailable("no-sprite")
    if report.outcome != "ready":
        return PreviewMissing()
    if not is_sprite_preview(report.url, repo, number):
        return PreviewFailed(f"{report.url or 'no link'} is not this pull request's Sprite preview")
    status, revision = (fetch or fetch_revision)(report.url)
    if revision == head and status is not None and 200 <= status < 300:
        return PreviewReady(report.url)
    if revision == head and status is not None and status < 500:
        return PreviewFailed(f"{report.url} answers {status}, not the page itself")
    if revision and status is not None and status < 500:
        return PreviewFailed(f"{report.url} serves {revision[:12]}, not {head[:12]}")
    return PreviewFailed(f"{report.url} did not answer with its revision within {PREVIEW_FETCH_S} s")


def with_sprite_preview(api: Api, repo: str, pr: dict, facts: Facts, rule: Rules, app_id: Optional[int],
                        fetch: Optional[Callable] = None) -> Facts:
    """`facts` with `boot` and, only when an approval waits on it, `preview`, for a repository on Sprite previews.

    the head comes from a fork            -> boot success, preview PreviewUnavailable("fork"): land publishes no fork's code
    app_id is None                        -> boot pending, preview PreviewFailed: this land-policy.yml names no land App;
                                             the owner runs `skit land setup`
    report = read_sprite_boot(...)        -> boot from report.state and report.url; a report whose key is not
                                             request_key(body, labels) answered an earlier ask: pending
    reviewed_by_owner is someone else and _needs_preview
                                          -> preview = sprite_evidence(report, repo, number, head, fetch); else no fetch at all
    """
    head_repo = (pr["head"].get("repo") or {}).get("full_name")
    if head_repo != repo:
        return dataclasses.replace(facts, boot=Boot("success"), preview=PreviewUnavailable("fork"))
    if app_id is None:
        return dataclasses.replace(facts, boot=Boot("pending"), preview=PreviewFailed(
            f"this repository's {WORKFLOW_PATH} names no land App; the owner runs `skit land setup`"))
    report = read_sprite_boot(api, repo, facts.head, app_id)
    if report is not None and report.key != request_key(facts.body, facts.labels):
        report = None
    facts = dataclasses.replace(facts, boot=Boot(report.state, report.url) if report else Boot("pending"))
    by = reviewed_by_owner(facts, rule)
    if by and by != facts.author and _needs_preview(facts, held_reasons(facts.files, facts.body, facts.labels, rule)):
        facts = dataclasses.replace(facts, preview=sprite_evidence(report, repo, int(pr["number"]), facts.head, fetch))
    return facts


def refresh_after_boot(api: Api, repo: str, payload: dict, app_id: Optional[int], sleep: Callable = time.sleep) -> int:
    """A completed `preview/boot` check run of the land App reruns the verdict of each open pull request of this
    repository whose head it is on, as `refresh_after_preview` does for a land-preview run. Any other check run, app, or
    head reruns nothing.

    run = payload["check_run"]; name, app.id, status must be PREVIEW_CHECK, app_id, "completed"
    for pr in GET repos/<repo>/commits/<run.head_sha>/pulls: open, head.sha is the run's, head.repo is `repo`
        -> rerun_verdicts(api, repo, pr.number, pr.head.repo.id, head, sleep)
    """
    run = payload.get("check_run") or {}
    if (app_id is None or run.get("name") != PREVIEW_CHECK or (run.get("app") or {}).get("id") != app_id
            or run.get("status") != "completed" or payload.get("action") != "completed"):
        return 0
    head = str(run.get("head_sha") or "")
    if not re.fullmatch(r"[0-9a-f]{40}", head):
        return 0
    reran = 0
    for pr in api.json(f"repos/{repo}/commits/{head}/pulls"):
        if (pr.get("state") == "open" and pr["head"]["sha"] == head
                and (pr["head"].get("repo") or {}).get("full_name") == repo):
            reran += rerun_verdicts(api, repo, pr["number"], pr["head"]["repo"]["id"], head, sleep)
    return reran


# --- Fly previews: the Deployment and the land-preview job, removed with them in phase 4 ------------------------------


def read_boot(api: Api, repo: str, number: int, head_repo_id: int, head: str) -> Boot:
    """The `preview/boot` job of the newest land-preview run for `head`, in its latest attempt. Only a run of the
    base's land-preview.yml on pull_request_target counts: its run-name comes from the base's copy, so no workflow a
    pull request brings can report this job."""
    titles = {preview_run_name(action, number, head_repo_id, head) for action in PREVIEW_ACTIONS}
    workflow = PREVIEW_WORKFLOW_PATH.rsplit("/", 1)[1]
    listing = api.json(f"repos/{repo}/actions/workflows/{workflow}/runs?event={VERDICT_EVENT}&head_sha={head}&per_page=100")
    runs = [run for run in listing["workflow_runs"] if run.get("display_title") in titles and run.get("path") == PREVIEW_WORKFLOW_PATH]
    if not runs:
        return Boot("pending")
    run = max(runs, key=lambda found: found["id"])
    jobs = api.json(f"repos/{repo}/actions/runs/{run['id']}/jobs?per_page=100")["jobs"]
    job = next((found for found in jobs if found.get("name") == PREVIEW_CHECK), None)
    if job is None or job.get("status") != "completed":
        return Boot("pending")
    return Boot("success" if job.get("conclusion") == "success" else "failure", str(job.get("html_url") or run.get("html_url") or ""))


def refresh_after_preview(api: Api, repo: str, payload: dict, sleep: Callable = time.sleep) -> int:
    """A completed land-preview run of a pull request's head reruns that head's verdict, so an approval waiting for its
    preview releases the pull request with every machine off. The run's own fields name the workflow, the event, and the
    repository; its run-name names the pull request and head (its head_sha is the default branch's). A close, the
    sweep, another workflow, or a head the pull request has moved from reruns nothing."""
    run = payload.get("workflow_run") or {}
    if (run.get("path") != PREVIEW_WORKFLOW_PATH or run.get("event") != VERDICT_EVENT
            or (run.get("repository") or {}).get("id") != (payload.get("repository") or {}).get("id")):
        return 0
    named = parse_preview_run_name(run.get("display_title"))
    if named is None:
        return 0
    _, number, head_repo_id, head = named
    status, text = api.call("GET", f"repos/{repo}/pulls/{number}")
    if status == 404:
        return 0
    if status != 200:
        raise RuntimeError(f"GET pulls/{number}: HTTP {status}")
    pr = json.loads(text)
    if pr.get("state") != "open" or pr["head"]["sha"] != head:
        return 0
    try:
        return rerun_verdicts(api, repo, number, head_repo_id, head, sleep)
    except RuntimeError:
        titles = {run_name(VERDICT_EVENT, action, number, head_repo_id, head) for action in VERDICT_ACTIONS}
        workflow = WORKFLOW_PATH.rsplit("/", 1)[1]
        listing = api.json(f"repos/{repo}/actions/workflows/{workflow}/runs?event={VERDICT_EVENT}&head_sha={head}&per_page=100")
        if any(r["display_title"] in titles and r["status"] != "completed" for r in listing["workflow_runs"]):
            print("a refresh for this head is already rerunning its verdict")
            return 0
        raise


def read_facts(api: Api, repo: str, number: int, payload: dict, app_id: Optional[int] = None) -> tuple[Facts, Rules]:
    """The PR's facts and the default branch's rules, read live. No checkout, so no code from the PR reaches the runner.
    Raises RuntimeError when the head moved since the event (a newer head has its own run) or a list is incomplete.
    The head's diff is taken against the base branch, not a base commit, so a base that moved since the PR was opened
    does not leak its own changes into `change_id`. An approval on an older commit covers that commit against the base
    branch now, and against the base GitHub showed the reviewer when the review's run recorded it.

    The rules come from the default branch: a stacked PR's stack base, else the PR's base. A base that is neither is a
    lower layer's branch the PR author controls, so it sets `base_problem` and is never read."""
    pr = api.json(f"repos/{repo}/pulls/{number}")
    head = pr["head"]["sha"]
    if head != payload["pull_request"]["head"]["sha"]:
        raise RuntimeError(f"stale head: the PR moved to {head[:12]}, whose own run decides")
    base = pr["base"]["ref"]
    rules_ref, problem = rules_base(pr, payload["repository"].get("default_branch"))
    listed = api.pages(f"repos/{repo}/pulls/{number}/files")
    if len(listed) < pr["changed_files"]:
        raise RuntimeError(f"GitHub listed {len(listed)} of {pr['changed_files']} changed files")
    files = [name for f in listed for name in (f["filename"], f.get("previous_filename")) if name]
    latest: dict[str, dict] = {}
    for review in api.pages(f"repos/{repo}/pulls/{number}/reviews"):
        if review.get("user") and review["state"] in ("APPROVED", "CHANGES_REQUESTED", "DISMISSED"):
            latest[review["user"]["login"]] = review
    approved = sorted((login, review["commit_id"], review.get("id"), review.get("submitted_at")) for login, review in latest.items()
                      if review["state"] == "APPROVED")
    moves = api.base_moves(repo, number, base) if approved or pr.get("stack") else ()
    trusted_base = not pr.get("stack") and problem is None and moves == ()
    ids = {commit: api.change_id(repo, base, commit) for commit in {head, *((commit for _, commit, _, _ in approved) if trusted_base else ())}}
    covered: dict[tuple[str, str], Approval] = {}
    for login, commit, review_id, submitted_at in approved:
        seen = api.review_base(repo, number, review_id, commit) if review_id is not None else None
        void = None
        if seen and moves is None:
            seen, void = None, "GitHub would not give its timeline, so the base it was reviewed against is unknown"
        elif seen and moves:
            moved = moved_during(moves, api.became_head(repo, pr["head"]["ref"], commit), submitted_at,
                                 lambda tip, c=commit: api.contains(repo, c, tip))
            if moved:
                seen, void = None, f"its base was rewritten while it was under review ({moved}); a new head can be approved"
        ids_for = frozenset(filter(None, (api.change_id(repo, seen, commit) if seen else (ids.get(commit) if trusted_base else None),)))
        covered[(login, commit)] = Approval(login, commit, ids_for, exact=trusted_base, void=void)
    head_config_readable = CONFIG_PATH not in files or not rules(api.text_at(repo, CONFIG_PATH, head)).unreadable
    same_repo = (pr["head"].get("repo") or {}).get("full_name") == repo
    try:
        pusher = api.pusher(repo, pr["head"]["ref"], head) if same_repo else None
    except RuntimeError:
        pusher = None
    body = pr.get("body") or ""
    previews = None if problem else preview_kind(api.text_at(repo, PREVIEW_APP_PATH, rules_ref),
                                                 api.text_at(repo, PREVIEW_WORKFLOW_PATH, rules_ref) is not None)
    rule = rules(None if problem else api.text_at(repo, CONFIG_PATH, rules_ref), previews)
    facts = Facts(
        head=head, author=pr["user"]["login"], head_pushed_by=pusher, files=tuple(files),
        labels=frozenset(label["name"] for label in pr.get("labels", [])), body=body, change_id=ids[head],
        approvals=tuple(covered[(login, commit)] for login, commit, _, _ in approved),
        changes_requested_by=frozenset(login for login, review in latest.items() if review["state"] == "CHANGES_REQUESTED"),
        head_config_readable=head_config_readable, owner=payload["repository"]["owner"]["login"],
        base_problem=problem, preview_switch=not problem and preview_switch(api, repo, tuple(files), head, previews))
    if rule.previews == "sprite":
        return with_sprite_preview(api, repo, pr, facts, rule, app_id), rule
    by = reviewed_by_owner(facts, rule)
    if rule.previews and by and by != facts.author and _needs_preview(facts, held_reasons(facts.files, facts.body, facts.labels, rule)):
        facts = dataclasses.replace(facts, preview=read_preview(api, repo, number, head))
    if rule.previews:
        facts = dataclasses.replace(facts, boot=read_boot(api, repo, number, int((pr["head"].get("repo") or {}).get("id") or 0), head))
    return facts, rule


def rerun_verdicts(api: Api, repo: str, number: int, head_repo_id: int, head_sha: str, sleep: Callable = time.sleep,
                   since: Optional[str] = None) -> int:
    """Rerun this PR's verdict runs for `head_sha` (one, or two after a reopen) and return how many it reran. A run still
    going read the PR before this event, so it waits for it to finish first, and stops early when the PR's head moved.
    A second run's green check does not release a PR while the first run's red check stands (prototype P5), so the only
    way a review, a label, or an edit changes the verdict is to run the same check again. With `since` (GitHub's ISO
    8601 UTC time, to the second), a head whose verdict run started after it already read what changed then: none."""
    titles = {run_name(VERDICT_EVENT, action, number, head_repo_id, head_sha) for action in VERDICT_ACTIONS}
    return _rerun(api, repo, number, head_sha, WORKFLOW_PATH, titles, "verdict", sleep, since)


def rerun_previews(api: Api, repo: str, number: int, head_repo_id: int, head_sha: str, sleep: Callable = time.sleep) -> int:
    """Rerun this PR's land-preview runs for `head_sha`, as `rerun_verdicts` does its verdict runs: a new run's
    `preview/boot` would not replace a red one, so a change to what the preview reads (the owner's waiver label, or
    the description's preview request) runs the same check again."""
    titles = {preview_run_name(action, number, head_repo_id, head_sha) for action in PREVIEW_ACTIONS}
    return _rerun(api, repo, number, head_sha, PREVIEW_WORKFLOW_PATH, titles, "preview", sleep, None)


def changes_preview(payload: dict) -> bool:
    """The event changes what land-preview reads: the owner's waiver label added or removed, or the description's
    preview request block edited."""
    if payload.get("action") in ("labeled", "unlabeled"):
        return (payload.get("label") or {}).get("name") in OWNER_NO_PREVIEW
    before = ((payload.get("changes") or {}).get("body") or {}).get("from")
    if payload.get("action") != "edited" or before is None:
        return False
    def block(body: object) -> list[str]:
        return [line.strip() for line in str(body or "").split("\n") if line.strip().startswith(REQUEST_MARKER.strip())]
    return block(before) != block(payload["pull_request"].get("body"))


def _rerun(api: Api, repo: str, number: int, head_sha: str, workflow_path: str, titles: set[str], what: str, sleep: Callable,
           since: Optional[str]) -> int:
    workflow = workflow_path.rsplit("/", 1)[1]
    listing = api.json(f"repos/{repo}/actions/workflows/{workflow}/runs?event={VERDICT_EVENT}&head_sha={head_sha}&per_page=100")
    runs = [r for r in listing["workflow_runs"] if r["display_title"] in titles]
    if since and any(str(r.get("run_started_at") or "") > since for r in runs):
        return 0
    reran = 0
    for run in sorted(runs, key=lambda r: r["id"]):
        waited = 0
        while api.json(f"repos/{repo}/actions/runs/{run['id']}")["status"] != "completed":
            if waited >= RERUN_WAIT_S or api.json(f"repos/{repo}/pulls/{number}")["head"]["sha"] != head_sha:
                return reran
            sleep(POLL_S)
            waited += POLL_S
        status, _ = api.call("POST", f"repos/{repo}/actions/runs/{run['id']}/rerun")
        if status not in (201, 204):
            raise RuntimeError(f"rerun of run {run['id']}: HTTP {status}")
        print(f"reran {what} run {run['id']}")
        reran += 1
    return reran


def rerun_rewritten(api: Api, repo: str, payload: dict, sleep: Callable = time.sleep) -> int:
    """A force push of a branch rewrites the base of each open PR on it: their diffs change under heads that did not move,
    as when a stacked layer is reset to an older commit, so each one's verdict runs again, unless a run for its head
    started after the push. Pull requests from forks are not land's. Returns how many runs it reran."""
    ref = str(payload.get("ref") or "")
    if not (payload.get("forced") and not payload.get("deleted") and ref.startswith("refs/heads/")):
        return 0
    since = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(int(payload["repository"]["pushed_at"])))
    reran = 0
    for pr in api.pages(f"repos/{repo}/pulls?state=open&base={urllib.parse.quote(ref[len('refs/heads/'):], safe='')}"):
        head_repo = pr["head"].get("repo") or {}
        if head_repo.get("full_name") == repo:
            reran += rerun_verdicts(api, repo, pr["number"], head_repo["id"], pr["head"]["sha"], sleep, since)
    return reran


def main(environ: Optional[dict] = None, api: Optional[Api] = None) -> int:
    """The workflow's one step: the verdict on a new head; the verdicts of the PRs on a force-pushed branch; else a
    refresh that reruns that head's verdict run."""
    environ = os.environ if environ is None else environ
    with open(environ["GITHUB_EVENT_PATH"], encoding="utf-8") as f:
        payload = json.load(f)
    api = api or Api(environ["GH_TOKEN"], environ.get("GITHUB_API_URL", "https://api.github.com"))
    repo = environ["GITHUB_REPOSITORY"]
    if environ["GITHUB_EVENT_NAME"] == "push":
        print(f"reran {rerun_rewritten(api, repo, payload)} verdict run(s) on {payload.get('ref')}")
        return 0
    if environ["GITHUB_EVENT_NAME"] == "workflow_run":
        print(f"reran {refresh_after_preview(api, repo, payload)} verdict run(s)")
        return 0
    if environ["GITHUB_EVENT_NAME"] == "check_run":
        print(f"reran {refresh_after_boot(api, repo, payload, land_app(environ))} verdict run(s)")
        return 0
    pr = payload["pull_request"]
    if environ["GITHUB_EVENT_NAME"] == VERDICT_EVENT and payload.get("action") in VERDICT_ACTIONS:
        try:
            result = verdict(*read_facts(api, repo, pr["number"], payload, land_app(environ)))
        except (RuntimeError, ValueError, KeyError) as e:
            result = Verdict(False, (f"could not read the pull request: {e}",))
        for reason in result.reasons:
            print(reason)
        if result.wants_review:
            print(f"::notice title={REVIEW_WANTED}::{pr['head']['sha']}")
        return 0 if result.ok else 1
    if changes_preview(payload):
        try:
            previews = rerun_previews(api, repo, pr["number"], pr["head"]["repo"]["id"], pr["head"]["sha"])
            print(f"reran {previews} preview run(s) for {pr['head']['sha'][:12]}")
        except RuntimeError as e:
            print(f"reran no preview run: {e}")
    reran = rerun_verdicts(api, repo, pr["number"], pr["head"]["repo"]["id"], pr["head"]["sha"])
    print(f"reran {reran} verdict run(s) for {pr['head']['sha'][:12]}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
