"""Land's domain types. Everything else in land_lib is a function over these.

Three records, each with one owner and one home:
- `RepoConfig`: the repo's opt-in, committed at `.github/land.json` on the default branch. `land/policy` reads it on the
  base branch and the CLI reads it at `origin/<default>`, so a PR never changes the rules it is judged by. Its wire
  format is checked by `policy.config_problems`, the one validator the workflow and the CLI share.
- `Snapshot`: one pull request as GitHub reports it, its fix receipts and journal included. Every decision of the
  steward loop is a pure function of a Snapshot, so any session or runner that can read the PR can continue it.
- `Mode`: one agent session's land mode, on this machine (`mode.py`).

Wire formats (GraphQL nodes, comment markers, receipt trailers, the marker file's JSON) are parsed into these types in
`github.py`, `receipts.py`, and `mode.py` and never travel further.
"""
from __future__ import annotations

import dataclasses
import enum
import json
import re
from typing import Literal, Optional, Union

from .policy import (  # noqa: F401  the policy file owns these names: it is pasted into the workflow and cannot import us
    CHECK_NAME,
    CONFIG_PATH,
    CONFIG_VERSION,
    GATE_PATHS,
    LABEL_DO_NOT_MERGE,
    LABEL_NO_PREVIEW,
    LABEL_NO_REVIEW,
    LABEL_PARKED,
    OWNER_NO_PREVIEW,
    PREVIEW_CHECK,
    REFRESH_PATH,
    WORKFLOW_PATH,
    WORKFLOW_PATHS,
    LEGACY_PREVIEW_KEYS,
    BootOutcome,
    PreviewKind,
    config_problems,
)
from .preview_request import PreviewRequest

Waives = Literal["review", "preview"]  # review: no review and no preview; preview: no preview, the review still held
WAIVER_LABELS: dict[str, str] = {"review": LABEL_NO_REVIEW, "preview": LABEL_NO_PREVIEW}
LABEL_STACKED = "land:stacked"  # added once a PR is linked into a stack; the label event reruns land/policy, which reads the stack
MAX_FIX_ROUNDS = 2
LEGACY_PREVIEW_NOTE = ("This repository's .github/land.json still names a preview command, which land no longer runs, and its "
                       "land/policy may still wait for a `## Preview` mark: run `skit land setup` here, then make-preview.")
FLY_WORKFLOW_PATH = ".github/workflows/land-preview.yml"  # retired: land only says a repository still has it
FLY_PREVIEWS_NOTE = "{repo} is still on Fly previews: run /make-preview to move them to the Sprite"


# --- the repository and its opt-in -------------------------------------------------------------------------------------


@dataclasses.dataclass(frozen=True)
class Repo:
    owner: str
    name: str

    @property
    def slug(self) -> str:
        return f"{self.owner}/{self.name}"

    @classmethod
    def parse(cls, text: str) -> "Repo":
        owner, sep, name = text.strip().partition("/")
        if not (sep and owner and name and "/" not in name):
            raise ValueError(f"not an owner/name repository: {text!r}")
        return cls(owner, name)


class RepoMode(enum.Enum):
    """How finished work reaches the default branch in this repo."""

    GATED = "gated"              # ran setup: bot PR, server gate, auto-merge
    LOCAL_MERGE = "local-merge"  # this skills repo's own rule: fast-forward the default branch locally, no PR
    BY_HAND = "by-hand"          # on the user's merge_by_hand list: the user's own PR, which a person merges


class ConfigError(ValueError):
    pass


@dataclasses.dataclass(frozen=True)
class RepoConfig:
    """`.github/land.json`, version 1. Globs are repo-relative POSIX paths where `*` stays in one folder and `**`
    crosses folders (`policy.matches`)."""

    mode: RepoMode
    design: tuple[str, ...] = ()
    content: tuple[str, ...] = ()
    checks: tuple[str, ...] = ()
    reviewers: tuple[str, ...] = ()
    legacy_preview: bool = dataclasses.field(default=False, compare=False)
    previews: Optional[PreviewKind] = dataclasses.field(default=None, compare=False)  # what serves its previews: policy.preview_kind

    @property
    def gated(self) -> bool:
        return self.mode is RepoMode.GATED

    @property
    def opens_prs(self) -> bool:
        return self.mode in (RepoMode.GATED, RepoMode.BY_HAND)

    @property
    def required(self) -> Optional[tuple[str, ...]]:
        """The checks a PR waits on: the config's, with preview/boot exactly while previews are on, or None by hand, where
        every check the head reports counts."""
        if self.mode is RepoMode.BY_HAND:
            return None
        return (*(check for check in self.checks if check != PREVIEW_CHECK), *((PREVIEW_CHECK,) if self.previews else ()))

    @classmethod
    def from_text(cls, text: str) -> "RepoConfig":
        try:
            data = json.loads(text)
        except ValueError as e:
            raise ConfigError(f"{CONFIG_PATH} is not JSON: {e}") from None
        problems = config_problems(data)
        if problems:
            raise ConfigError(f"{CONFIG_PATH}: {'; '.join(problems)}")
        return cls(mode=RepoMode(data["mode"]), design=tuple(data.get("design", [])), content=tuple(data.get("content", [])),
                   checks=tuple(data.get("checks", [])), reviewers=tuple(data.get("reviewers", [])),
                   legacy_preview=any(key in data for key in LEGACY_PREVIEW_KEYS))

    def to_text(self) -> str:
        data = {"version": CONFIG_VERSION, "mode": self.mode.value, "design": list(self.design), "content": list(self.content),
                "checks": list(self.checks), "reviewers": list(self.reviewers)}
        return json.dumps(data, indent=2, ensure_ascii=False) + "\n"


# --- one pull request, as GitHub reports it -----------------------------------------------------------------------------


PR_TEXT = re.compile(r"^(?:https://github\.com/)?(?:([^/\s#]+)/([^/\s#]+?)(?:#|/pull/))?#?(\d+)/?$")


@dataclasses.dataclass(frozen=True)
class PRRef:
    repo: Repo
    number: int

    @property
    def url(self) -> str:
        return f"https://github.com/{self.repo.slug}/pull/{self.number}"

    @property
    def text(self) -> str:
        return f"{self.repo.slug}#{self.number}"

    @classmethod
    def parse(cls, text: str, default: Optional[Repo] = None) -> "PRRef":
        """`12`, `#12`, `owner/name#12`, or a pull request URL. A bare number needs `default`."""
        match = PR_TEXT.match(text.strip())
        if not match:
            raise ValueError(f"not a pull request: {text!r}")
        owner, name, number = match.groups()
        if owner:
            return cls(Repo(owner, name), int(number))
        if default is None:
            raise ValueError(f"{text!r} names no repository and this checkout has no GitHub origin; use owner/name#{number}")
        return cls(default, int(number))


class PRState(enum.Enum):
    OPEN = "open"
    MERGED = "merged"
    CLOSED = "closed"


class CheckState(enum.Enum):
    PENDING = "pending"   # queued, running, or required and not reported yet
    PASSED = "passed"     # success, neutral, or skipped
    FAILED = "failed"     # failure, error, timed out, cancelled, action required, or never reported once every run ended


@dataclasses.dataclass(frozen=True)
class Check:
    name: str
    state: CheckState
    url: Optional[str] = None     # the job's page
    job_id: Optional[int] = None  # the Actions job, for its log; None for a commit status
    missing: bool = False         # required, and no run reported it
    wants_review: bool = False    # land/policy only: its verdict waits for a reviewer's approval of this head
    external_id: Optional[str] = None  # preview/boot from the land App only: policy.boot_id, which names what it answered
    at: Optional[str] = None      # when a check run started, ISO 8601 as GitHub reports it


@dataclasses.dataclass(frozen=True)
class Thread:
    """One review thread. `awaits` says whose move it is: the agent's while the last comment is a person's."""

    id: str
    path: Optional[str]
    line: Optional[int]
    resolved: bool
    last_id: str  # the last comment's id: a receipt answers a thread as of this comment, and a newer one reopens it
    awaits: Literal["agent", "user"]
    last_author: str
    excerpt: str  # the last comment, first 400 characters


@dataclasses.dataclass(frozen=True)
class Feedback:
    """A person's PR-level comment, or a review that asks for changes or carries a body, which no thread holds."""

    id: str
    author: str
    at: str  # ISO 8601, as GitHub reports it
    excerpt: str


@dataclasses.dataclass(frozen=True)
class Review:
    """A reviewer's latest opinionated review, with the commit it was given on."""

    author: str
    state: Literal["APPROVED", "CHANGES_REQUESTED", "COMMENTED", "DISMISSED"]
    commit: Optional[str]
    at: Optional[str] = None  # when it was submitted, ISO 8601 as GitHub reports it


FixCause = Literal["ci", "conflict", "review"]


@dataclasses.dataclass(frozen=True)
class FixReceipt:
    """One fix round, carried by the push that made it. `next` writes it as an empty commit on top of the agent's fix
    and pushes both in one push, so a round is on the PR exactly when its fix is: a crash between the push and anything
    after it can never under-count, and a retried push carries the same commit and cannot count twice. Squash merge
    keeps receipts off the default branch. Wire format: `receipts.py`."""

    round: int                                 # 1 or 2, the round this push answers
    cause: FixCause
    prior: str                                 # the PR head the round answered
    failed: tuple[str, ...]                    # what was wrong: check names, the conflicting base, or thread excerpts
    tried: tuple[str, ...]                     # the subjects of the agent's commits the push carries
    answers: tuple[tuple[str, str], ...] = ()  # (thread or comment id, the id of its last comment when answered)


@dataclasses.dataclass(frozen=True)
class PushedReceipt:
    """A FixReceipt as read back from the PR's commits. A receipt trailer that does not parse still counts as a round,
    with `receipt` None: the cap fails toward parking, never toward a third push."""

    commit: str
    receipt: Optional[FixReceipt]
    journalled: bool = False   # a `Round` journal entry, written before its push: it answers threads only once landed


@dataclasses.dataclass(frozen=True)
class BypassRecorded:
    """Journal entry: the user's own words that let this one PR go without their review or its preview, written with
    the label."""

    phrase: str
    waives: Waives = "review"


@dataclasses.dataclass(frozen=True)
class Replied:
    """Journal entry: the agent answered feedback in words, with no change."""

    to: tuple[str, ...]  # comment or review ids


@dataclasses.dataclass(frozen=True)
class Parked:
    """Journal entry: the park comment for `head`, so a retried park writes it once."""

    head: str


@dataclasses.dataclass(frozen=True)
class Round:
    """Journal entry: a fix round, written before the push that carries it, which survives GitHub's rebase of a stacked
    layer as an empty receipt commit does not. `head` is the commit the push lands, which resolves the threads it answers."""

    receipt: FixReceipt
    head: str


JournalEntry = Union[BypassRecorded, Replied, Parked, Round]


@dataclasses.dataclass(frozen=True)
class StackLayer:
    """One pull request of a stack, as the stack lists it."""

    position: int
    number: int
    branch: str
    head: str
    state: PRState
    author: str = ""   # the login as REST names it, `<slug>[bot]` for the bot: land touches only its own layers


def landed(pushed: "PushedReceipt", oids: frozenset[str], subjects: frozenset[str]) -> int:
    """How surely a round's push is on the PR: 2 when its head is one of the PR's commits, or it is a receipt commit
    read from the PR; 1 when only a subject of its commits is (a rebase changed every id); 0 when it is not."""
    if not pushed.journalled or pushed.commit in oids or pushed.receipt is None:
        return 2
    return 1 if not pushed.receipt.tried or any(t in subjects for t in pushed.receipt.tried) else 0


@dataclasses.dataclass(frozen=True)
class Stack:
    """The GitHub native stack a PR is a layer of: GitHub's own record, read with the PR."""

    number: int
    position: int                    # this PR's layer, 1 at the bottom
    base: str                        # the stack's base ref, the default branch
    layers: tuple[StackLayer, ...]   # every layer, bottom to top, merged and closed ones included

    def above(self) -> tuple[StackLayer, ...]:
        return tuple(layer for layer in self.layers if layer.position > self.position)

    def below(self) -> tuple[StackLayer, ...]:
        return tuple(layer for layer in self.layers if layer.position < self.position)

    @property
    def top(self) -> bool:
        return all(layer.position <= self.position for layer in self.layers if layer.state is PRState.OPEN)


@dataclasses.dataclass(frozen=True)
class Snapshot:
    """Everything the steward loop knows about a PR, from one GraphQL round trip. No field is cached anywhere else."""

    ref: PRRef
    state: PRState
    title: str
    body: str
    branch: str
    base: str
    author: str                            # the PR's author as REST names it, `<slug>[bot]` for the bot: `next` lands only its own
    head: str                              # head commit SHA
    receipts: tuple[PushedReceipt, ...]    # fix receipts among the PR's own commits, oldest first
    conflicting: bool
    behind: bool
    armed: bool                            # auto-merge is enabled
    labels: frozenset[str]
    files: tuple[str, ...]                 # changed paths, a renamed file under both names
    checks: tuple[Check, ...]              # required checks on `head`, land/policy included
    threads: tuple[Thread, ...]
    feedback: tuple[Feedback, ...]         # a person's comments, and reviews that ask for changes or carry a body
    reviews: tuple[Review, ...]
    review_requested: frozenset[str]
    journal: tuple[JournalEntry, ...]      # the bot's own marked comments, oldest first
    merged_at: Optional[str] = None
    subjects: frozenset[str] = frozenset()  # the first lines of the PR's commits, which a rebase keeps
    oids: frozenset[str] = frozenset()      # the PR's commit ids

    def landed(self, pushed: "PushedReceipt") -> bool:
        return landed(pushed, self.oids, self.subjects) > 0
    stack: Optional[Stack] = None          # the native stack this PR is a layer of; None for an unstacked PR
    journal_log: Optional[int] = None      # the REST id of the bot's log comment, which rounds and waivers join


# --- what the loop concludes from a snapshot ----------------------------------------------------------------------------


class PRClass(enum.Enum):
    """The one state a PR is in. `steward.classify` picks the first that holds, in this order."""

    MERGED = "merged"
    CLOSED = "closed"
    PARKED = "parked"
    CONFLICT = "conflict"            # fix round
    CI_RED = "ci-red"                # fix round
    REVIEW = "review"                # fix round: a thread or feedback awaits the agent
    UNARMED = "unarmed"              # open, not parked, auto-merge off; the loop arms it
    BEHIND = "behind"                # the loop updates the branch itself; not a round. Never while the owner's move is awaited
    PENDING = "pending"              # required checks still run
    HELD = "held"                    # land/policy waits for the owner's approval, or a thread waits for the owner
    READY = "ready"                  # all green; GitHub merges it on its own


TERMINAL = frozenset({PRClass.MERGED, PRClass.CLOSED, PRClass.PARKED})
NEEDS_FIX = frozenset({PRClass.CONFLICT, PRClass.CI_RED, PRClass.REVIEW})
NEEDS_LOOP = frozenset({PRClass.BEHIND, PRClass.UNARMED})
WAITS = frozenset({PRClass.PENDING, PRClass.HELD, PRClass.READY})
CAUSE: dict[PRClass, FixCause] = {PRClass.CONFLICT: "conflict", PRClass.CI_RED: "ci", PRClass.REVIEW: "review"}


@dataclasses.dataclass(frozen=True)
class Assessment:
    cls: PRClass
    rounds_used: int                 # len(snap.receipts)
    failed: tuple[str, ...] = ()     # for a NEEDS_FIX class: what the next round must answer
    answers: tuple[tuple[str, str], ...] = ()  # for REVIEW: (id, last comment id) of each item the next round answers
    answered: tuple[str, ...] = ()   # open threads a pushed receipt answers as of their last comment: resolved by
                                     # `next`, and never a reason for another round
    review_reasons: tuple[str, ...] = ()  # why land/policy holds it: "design: app/styles/a.css", "gate: .github/land.json"

    @property
    def must_park(self) -> bool:
        return self.cls in NEEDS_FIX and self.rounds_used >= MAX_FIX_ROUNDS

# --- what the loop does: actions it performs itself, then one instruction for the agent ------------------------------------


@dataclasses.dataclass(frozen=True)
class MoveToBranch:
    """The work sits on the default branch (seo-page writes there): carry the tree to a new branch before any commit."""

    branch: str


@dataclasses.dataclass(frozen=True)
class Checkout:
    """Switch the clean checkout to the PR's branch at its remote head: a takeover, or a session that moved on."""

    branch: str
    head: str


@dataclasses.dataclass(frozen=True)
class Sync:
    """Fast-forward the local PR branch to a remote head the loop or another runner produced (an update-branch)."""

    branch: str
    head: str


@dataclasses.dataclass(frozen=True)
class Push:
    branch: str
    head: str


@dataclasses.dataclass(frozen=True)
class OpenPR:
    branch: str
    title: str
    body: str
    base: Optional[str] = None   # the branch of the open PR this work builds on, the layer below; None for the default branch


@dataclasses.dataclass(frozen=True)
class LinkStack:
    """Make the open PR the layer above `below`: `POST stacks/<n>/add` when `below` tops a stack, else `POST stacks` with
    both, then label it `land:stacked`, which reruns land/policy so the verdict sees the stack. Not a fix round."""

    below: int


@dataclasses.dataclass(frozen=True)
class SyncRewritten:
    """GitHub rebased the stacked layer's branch under this checkout: keep the checkout's own unpushed commits on top of
    `head` (`git rebase --onto <head> <fork point>`), or reset to `head` when it has none."""

    branch: str
    head: str


@dataclasses.dataclass(frozen=True)
class RestackLocal:
    """What GitHub's rebase cannot do because it replays the layer's whole history, old commits of the layer below
    included: rebase the layer's own commits onto its base branch's tip in a scratch worktree, then push with a lease
    on `head`. A real conflict there is left for a fix round. Not a fix round."""

    number: int
    branch: str
    head: str
    base: str


@dataclasses.dataclass(frozen=True)
class EditPR:
    """`next` on an open PR: edit its description, including its reserved screenshot request block. This is how a `## Not ready to merge` section comes off once every check passes."""

    title: str
    body: str


@dataclasses.dataclass(frozen=True)
class Arm:
    """Enable squash auto-merge for `expected_head` only, or, when GitHub could merge it right now and so will not arm,
    ask GitHub to merge `expected_head` at once if `merge_if_clean`. The only way land asks for a merge.

    `merge_if_clean` is False when the description or labels the PR has after this pass say it is not ready to merge:
    land/policy reruns on that edit, and until it does GitHub may still hold the verdict it gave before."""

    expected_head: str
    merge_if_clean: bool


@dataclasses.dataclass(frozen=True)
class UpdateBranch:
    expected_head: str


@dataclasses.dataclass(frozen=True)
class PushFix:
    """A fix round: commit `receipt` as an empty commit on top of the agent's fix (unless the branch's top commit is
    already this receipt, from a push that did not arrive) and push the fix and the receipt in one push."""

    branch: str
    receipt: FixReceipt


@dataclasses.dataclass(frozen=True)
class React:
    """Put the bot's reaction on people's PR comments, taking `remove` off: EYES once a fix round takes them up,
    THUMBS_UP once a pushed fix answers them. Safe to repeat."""

    ids: tuple[str, ...]
    add: str
    remove: Optional[str] = None


@dataclasses.dataclass(frozen=True)
class ResolveAnswered:
    """Reply "Fixed in <commit>" on each thread a pushed receipt answers and resolve it. Not a round; safe to repeat."""

    threads: tuple[str, ...]
    fixed_in: str


@dataclasses.dataclass(frozen=True)
class Reply:
    """Answer threads or comments in words (`next --reply <id>=<text>`). Each stays open: the user decides. Not a round."""

    replies: tuple[tuple[str, str], ...]  # (thread or comment id, text)


@dataclasses.dataclass(frozen=True)
class ApplyWaiver:
    """Add the waiver's label (WAIVER_LABELS) and journal BypassRecorded. Planned only for the PR the session's
    `Mode.bypass` is bound to; see `Bypass`."""

    phrase: str
    waives: Waives = "review"


@dataclasses.dataclass(frozen=True)
class RequestReview:
    reviewers: tuple[str, ...]


@dataclasses.dataclass(frozen=True)
class Preview:
    """Make `head`'s `preview/boot` answer what its description and labels ask now (`previews.owed`): boot the
    head on this Sprite and photograph `request`'s shots, or report `skip` with its reason. Exactly one of the two is
    set. `key` goes into the report, so a head already reported for the same ask owes nothing, and each step (the
    runtime's `up`, the sticky comment, the screenshots' ref, the report) is safe to repeat after a crash."""

    head: str
    key: str
    request: Optional[PreviewRequest] = None
    skip: Optional[tuple[BootOutcome, str]] = None


@dataclasses.dataclass(frozen=True)
class Park:
    """Auto-merge off, one comment naming what failed and what each round tried, the parked label, the owner requested."""

    failed: tuple[str, ...]
    rounds: tuple[PushedReceipt, ...]
    reviewers: tuple[str, ...]


@dataclasses.dataclass(frozen=True)
class FastForward:
    """RepoMode.LOCAL_MERGE only: fast-forward the default branch to `head` locally, and push it with the user's own
    login when `push`, which only the user's word allows (`Mode.entry`, or `next --push`)."""

    branch: str
    head: str
    push: bool


@dataclasses.dataclass(frozen=True)
class MergeReady:
    """Every check passed on an armed pull request and GitHub's auto-merge has not merged it, which happens: ask GitHub to
    merge `expected_head` once in this call, which the ruleset decides exactly as auto-merge would have."""

    expected_head: str


Action = Union[MoveToBranch, Checkout, Sync, Push, PushFix, OpenPR, LinkStack, SyncRewritten, RestackLocal, EditPR, Arm, MergeReady, UpdateBranch, React, ResolveAnswered,
               Reply, ApplyWaiver, RequestReview, Preview, Park, FastForward]


class Outcome(enum.Enum):
    """How a landing ended for this session. Any of these ends land mode."""

    MERGED = "merged"
    PARKED = "parked"
    CLOSED = "closed"
    LOCAL = "local"      # no server gate here, or the default branch was fast-forwarded only locally
    NOTHING = "nothing"  # no change against the default branch
    OFF = "off"          # the user said /land off


@dataclasses.dataclass(frozen=True)
class Wait:
    """Start `sentinel` in the background. `turn_may_end` is True for HELD: the user may take days. The line carries
    `baseline`, so its probe wakes on any change since this snapshot, even one made while the sentinel was starting."""

    sentinel: str
    baseline: str
    why: str
    turn_may_end: bool


@dataclasses.dataclass(frozen=True)
class Fix:
    """A fix round for the agent: change the code, commit on the PR's branch, run `next` again."""

    round: int  # 1 or 2
    cause: FixCause
    failed: tuple[str, ...]
    how: str


@dataclasses.dataclass(frozen=True)
class Commit:
    """`next` cannot go on until the agent commits: the tree is dirty, the work was just moved to a branch, or the
    local branch and the PR's branch both moved."""

    branch: Optional[str]
    why: str


@dataclasses.dataclass(frozen=True)
class Describe:
    """`next` needs a title and body to open the PR and got none, or the PR rules reject them."""

    problems: tuple[str, ...]


@dataclasses.dataclass(frozen=True)
class Done:
    outcome: Outcome
    message: str


Instruction = Union[Wait, Fix, Commit, Describe, Done]


@dataclasses.dataclass(frozen=True)
class Plan:
    """One planning pass: the actions land performs, in order, then the one thing only the agent can do. `instruction`
    None means "read again after the actions"; a Done ends the call after its actions. An empty `actions` with a
    `Wait` is the steady state, so running `next` twice changes nothing the second time."""

    actions: tuple[Action, ...]
    instruction: Optional[Instruction] = None


# --- one session's land mode, on this machine --------------------------------------------------------------------------


@dataclasses.dataclass(frozen=True)
class Entry:
    by: str                        # the trigger as the user typed it: "commit", "開 PR", "push", "/land 12"
    at: str
    pr_hint: Optional[int] = None  # `/land <pr>`


@dataclasses.dataclass(frozen=True)
class Bypass:
    """The user's sentence that waives their review (`/no-review`, "這次不用給我 review"), or only the preview
    (`/no-preview`), for exactly one PR. Invariants:
    - only the prompt hook creates one, from the user's own words; the agent cannot write the marker;
    - it is bound to one PR: the landing in flight when it was said, else the next PR this session's `next` opens or
      adopts (`mode.bind` fills `pr` once and never moves it);
    - it dies with that landing: merged, parked, closed, or `/land off` (`mode.finish` drops it);
    - `next` adds its label (WAIVER_LABELS) only to `pr`, and only while this holds. `land/policy` and the preview
      control trust the label: this is local trust, the same level as the spend gate's prompt approval, and it never
      covers the gate's own paths;
    - a review waiver said while a preview one waits unbound replaces it; a bound one is never replaced."""

    phrase: str
    at: str
    pr: Optional[PRRef] = None
    waives: Waives = "review"


@dataclasses.dataclass(frozen=True)
class Mode:
    """The marker file of one (agent, session). Only the prompt hook writes `entry` and `bypass`; only the CLI writes
    `pr`, `cls`, and `outcome`, and binds an unbound `bypass.pr`."""

    entry: Optional[Entry] = None
    bypass: Optional[Bypass] = None      # for one PR; cleared when `outcome` is set
    pr: Optional[PRRef] = None
    cls: Optional[PRClass] = None        # the PR's class when the CLI last looked, for the stop rule's message
    outcome: Optional[Outcome] = None
    origin: Optional[str] = None         # "runner": the local runner started this session for one stack's work; nothing clears it
    scope: tuple[str, ...] = ()          # for a runner session, the PRs (`owner/name#n`) `next` may act on: the item's stack
