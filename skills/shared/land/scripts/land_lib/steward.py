"""The steward loop: read the PR, repair everything land owns, tell the agent the one thing only an agent can do.

The loop is a reconciler, not a script. It keeps no position. `classify` names the PR's state from a Snapshot and
`plan` turns that state into actions, both pure; `advance` applies the actions and reads again until only an
instruction is left. So `next` may run twice, crash halfway, or run from another machine a week later, and the PR ends
in the same place. That is the whole takeover story: a later runner calls `advance` with the PR number.

    next -> read_local -> snapshot -> classify -> plan -+-> actions -> apply -> (read again)
                                                        +-> instruction -> printed for the agent

Fix rounds are counted on the PR: each round is a `model.Round` journal comment the bot writes before the push that
carries the fix, one per head a round answered, so the cap of two survives the session, a crash, a takeover, and
GitHub's rebase of a stacked layer (which drops empty commits). A round recorded for the PR's head whose push never
landed is pushed again before anything counts it, and receipt commits an older land pushed still count.

`watch` is the sentinel's probe. It compares the PR against the baseline `next` read when it printed the sentinel line,
so a change made while the sentinel was starting (CI turning green, so the PR becomes HELD and needs its review
request) still wakes the agent.
"""
from __future__ import annotations

import base64
import dataclasses
import hashlib
import json
import os
import shlex
import time
from typing import Optional

from . import preview_request as evidence
from . import by_hand, github, mode, model, paths, policy, preview_runtime, previews, receipts, setup, siblings, workspace

MAX_TRIED = 20         # commit subjects a round records: a journal comment stays far below GitHub's 65536 characters
MAX_PASSES = 6         # snapshot-plan-apply rounds in one `next`; a plan that never settles is a bug, not a wait
WATCH_EVERY = "20s"    # each probe reads the PR, so one confirming check suffices: a wake 0 to 20 s after CI ends
PROBE_DEADLINE_S = 15  # one probe, gateway and GitHub together; under WATCH_EVERY, so probes never overlap
WATCH_ACT, WATCH_WAIT = 0, 8
LAND_SCRIPT = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "land.py")
LOG_LINES = 40
OFF_MESSAGE = "the user turned land mode off (/land off) in this session; leave the work where it is"
WAIVED = {"review": "their review", "preview": "the preview"}
STALE_POLICY = ("{repo}'s land/policy is older than this land: until the owner runs `skit land setup` there, a pull request "
                "whose author asked the owner to see it merges on green, and `land:no-preview` is not read")
SETTLE_TRIES, SETTLE_S = 8, 1.5  # a stale read after a push: about 12 s at most, then plan on what GitHub says


class StewardError(Exception):
    """`next` cannot go on and no instruction would help: a usage or environment problem, said in one line."""


class RestackConflict(StewardError):
    """`--restack` could not replay a stacked layer by itself; the message says how to do it by hand."""

    def __init__(self, message: str, head: str):
        super().__init__(message)
        self.head = head


@dataclasses.dataclass(frozen=True)
class Request:
    """What the agent passed to `next`. Everything else `next` works out."""

    pr: Optional[model.PRRef] = None            # `next <pr>`: take over that PR; else the session's, else the branch's
    title: Optional[str] = None                 # needed once, to open the PR
    body: Optional[str] = None
    problems: tuple[str, ...] = ()              # the PR rules' verdict on title and body, worked out by the CLI
    replies: tuple[tuple[str, str], ...] = ()   # (thread or comment id, text)
    preview_request: evidence.PreviewRequest | None = None
    push: bool = False                          # `--push`: the user said push, for a local-merge repo
    request_reviews: bool = True                # False once a review request failed in this call: asked again next call
    restack: bool = False                       # `--restack`: GitHub's rebase of this stacked layer hit a conflict (the relay's inbox)
    unlinked: Optional[str] = None              # why GitHub would not stack this PR on the one below, once it said so in this call
    merge_asked: bool = False                   # True once this call asked GitHub to merge a ready PR: asked again next call


# --- pure ----------------------------------------------------------------------------------------------------------------


def rounds_used(snap: model.Snapshot) -> int:
    """Every receipt commit on the PR is a round, an unparseable one included. Nothing outside the PR's history is
    consulted, so there is no record to lose between a push and its bookkeeping."""
    return len(snap.receipts)


def _answer_pairs(snap: model.Snapshot) -> dict[tuple[str, str], str]:
    """(id, last comment id) -> the commit that answered it. A round recorded for the head it answers has not landed
    (its push did not happen yet), so it answers nothing until the head moves past it."""
    return {pair: pushed.commit for pushed in snap.receipts if pushed.receipt and pushed.receipt.prior != snap.head
            and snap.landed(pushed) for pair in pushed.receipt.answers}


def answered(snap: model.Snapshot) -> tuple[str, ...]:
    """Open threads some pushed receipt answers as of their current last comment. A person's newer comment on the
    thread makes it await the agent again."""
    pairs = _answer_pairs(snap)
    return tuple(t.id for t in snap.threads if not t.resolved and (t.id, t.last_id) in pairs)


def open_feedback(snap: model.Snapshot) -> tuple[model.Feedback, ...]:
    """Feedback no receipt answered and no Replied journal entry covers."""
    done = {pair[0] for pair in _answer_pairs(snap)} | {i for e in snap.journal if isinstance(e, model.Replied) for i in e.to}
    return tuple(f for f in snap.feedback if f.id not in done)


def _check(snap: model.Snapshot, name: str) -> Optional[model.Check]:
    return next((c for c in snap.checks if c.name == name), None)


def _where(t: model.Thread) -> str:
    return f"{t.path}:{t.line}" if t.path and t.line else (t.path or "the PR")


def _land_owes(check: model.Check, snap: model.Snapshot, config: model.RepoConfig) -> bool:
    """On Sprite previews a `preview/boot` nobody reported, or one that answered an earlier ask on this head, is land's
    own report still to come (`previews.owed`), not a workflow that failed the head: it waits, and never starts a fix
    round."""
    if check.name != policy.PREVIEW_CHECK or config.previews != "sprite":
        return False
    answered = policy.parse_boot_id(check.external_id)
    return check.missing or answered is None or answered[1] != policy.request_key(snap.body, snap.labels)


def classify(snap: model.Snapshot, config: model.RepoConfig) -> model.Assessment:
    """The first class that holds:

    MERGED, CLOSED     snap.state
    PARKED             LABEL_PARKED in labels; by hand, a Parked journal entry for the head (a person's push unparks it)
    CONFLICT           snap.conflicting                       failed = the base it conflicts with
    CI_RED             a required check other than land/policy is FAILED, a never-reported one included
    REVIEW             an open thread awaits the agent and no receipt answers it, or feedback is unanswered
    UNARMED            gated, not snap.armed, and not a stacked layer: a stack's one merge request is the relay's to place
    held := land/policy is FAILED, or an open thread awaits the user, or the repository merges by hand
    BEHIND             snap.behind and not held: a PR waiting for the owner is not updated on every merge to main. Never a
                       stacked layer: the relay rebases a stack on GitHub, and land never merges a base into one
    PENDING            any required check is PENDING
    HELD               held
    READY              otherwise
    """
    reasons = policy.review_reasons(snap.files, policy.Rules(design=config.design, content=config.content))
    base = dict(rounds_used=rounds_used(snap), answered=answered(snap), review_reasons=reasons)
    if snap.state is model.PRState.MERGED:
        return model.Assessment(model.PRClass.MERGED, **base)
    if snap.state is model.PRState.CLOSED:
        return model.Assessment(model.PRClass.CLOSED, **base)
    by_hand = config.mode is model.RepoMode.BY_HAND
    if model.LABEL_PARKED in snap.labels or (by_hand and model.Parked(snap.head) in snap.journal):
        return model.Assessment(model.PRClass.PARKED, **base)
    if snap.conflicting:
        return model.Assessment(model.PRClass.CONFLICT, failed=(f"conflicts with {snap.base}",), **base)
    failing = tuple(c for c in snap.checks if c.name != model.CHECK_NAME and c.state is model.CheckState.FAILED
                    and not _land_owes(c, snap, config))
    red = tuple(f"{c.name} (never reported)" if c.missing else c.name for c in failing)
    if red and snap.behind and snap.stack is None and all(c.missing for c in failing):
        # A check required after this head was pushed (previews turned on) reports only on a new head.
        return model.Assessment(model.PRClass.BEHIND, **base)
    if red:
        return model.Assessment(model.PRClass.CI_RED, failed=red, **base)
    done = set(base["answered"])
    threads = [t for t in snap.threads if not t.resolved and t.awaits == "agent" and t.id not in done]
    feedback = open_feedback(snap)
    if threads or feedback:
        failed = tuple(f"[{t.id}] {t.last_author} on {_where(t)}: {t.excerpt}" for t in threads) + \
            tuple(f"[{f.id}] {f.author}: {f.excerpt}" for f in feedback)
        answers = tuple((t.id, t.last_id) for t in threads) + tuple((f.id, f.id) for f in feedback)
        return model.Assessment(model.PRClass.REVIEW, failed=failed, answers=answers, **base)
    if config.gated and not snap.armed and snap.stack is None:
        return model.Assessment(model.PRClass.UNARMED, **base)
    verdict = _check(snap, model.CHECK_NAME)
    held = by_hand or (verdict is not None and verdict.state is model.CheckState.FAILED) or \
        any(not t.resolved and t.awaits == "user" for t in snap.threads)
    if snap.behind and not held and snap.stack is None:
        return model.Assessment(model.PRClass.BEHIND, **base)
    if any(c.state is model.CheckState.PENDING or _land_owes(c, snap, config) for c in snap.checks):
        return model.Assessment(model.PRClass.PENDING, **base)
    return model.Assessment(model.PRClass.HELD if held else model.PRClass.READY, **base)


def fingerprint(snap: model.Snapshot, seen: model.Assessment) -> str:
    """A short digest of everything `next` would decide differently on. Checks enter only through the class and what
    failed: a check moving from queued to running, or land/policy failing while CI still runs, changes neither. Nor
    does the base moving under a held PR, which waits for its owner, not for main."""
    held = seen.cls is model.PRClass.HELD
    parts = {
        "cls": seen.cls.value, "state": snap.state.value, "head": snap.head, "base": snap.base, "conflicting": snap.conflicting,
        "behind": None if held else snap.behind, "armed": snap.armed, "labels": sorted(snap.labels),
        "failed": list(seen.failed),
        "reviews": sorted([r.author, r.state, r.commit or ""] for r in snap.reviews),
        "requested": sorted(snap.review_requested),
        "threads": sorted([t.id, t.resolved, t.last_id] for t in snap.threads),
        "feedback": sorted(f.id for f in snap.feedback),
        "rounds": len(snap.receipts)}
    if snap.stack is not None:
        parts["stack"] = [[layer.number, layer.head, layer.state.value] for layer in snap.stack.layers]
    return hashlib.sha256(json.dumps(parts, sort_keys=True).encode()).hexdigest()[:16]


def sentinel_line(pr: model.PRRef, held: bool, baseline: str) -> str:
    """The exact background command that wakes the agent when the PR next needs it. `watch` exits 0 exactly when the
    PR left `baseline` or `next` has something to do, so the sentinel needs no list of exit codes, and one confirming
    check suffices because `watch` itself reads a flaky call as "keep waiting". A held PR is never asked about hourly:
    only a review, a comment, an approval, or the merge wakes anyone."""
    sentinel = str(siblings.sentinel_script())
    return (f"python3 {shlex.quote(sentinel)} until --every {WATCH_EVERY} --confirm 1 --ask-after {'0' if held else '1h'} "
            f"--label {siblings.sentinel_label(pr)} -- python3 {shlex.quote(LAND_SCRIPT)} watch {shlex.quote(pr.text)} --since {baseline}")


def for_caller(line: str, caller: Optional[tuple[str, str]]) -> str:
    """The sentinel line with `--session` named when sentinel could not find the caller in its own environment (`next`
    was given `--session`, as Cursor's must be), so the watch is recorded where the stop rule and `status --held-ok`
    look for it."""
    if not caller or os.environ.get(mode.SESSION_ENV.get(caller[0], "")) == caller[1]:
        return line
    return line.replace(" until ", f" until --session {shlex.quote(caller[0] + ':' + caller[1])} ", 1)


def reviewers_of(config: model.RepoConfig, repo: model.Repo) -> tuple[str, ...]:
    """The config's reviewers, else the owner of a gated repository; by hand, only the ones the user listed."""
    return config.reviewers or ((repo.owner,) if config.gated else ())


def unknown_replies(snap: model.Snapshot, replies: tuple[tuple[str, str], ...]) -> tuple[str, ...]:
    """Reply ids that are not an open thread or a person's comment or review on this PR. The bot may write anywhere in
    the repository, so only ids this PR's snapshot shows are answered."""
    known = {t.id for t in snap.threads if not t.resolved} | {f.id for f in snap.feedback}
    return tuple(i for i, _ in replies if i not in known)


def fix_how(snap: model.Snapshot, seen: model.Assessment) -> str:
    if seen.cls is model.PRClass.CONFLICT and snap.stack is not None:
        return (f"Rebase {snap.branch} onto its base: `git fetch origin {snap.base} && git rebase origin/{snap.base}`, resolve each "
                "conflict and `git rebase --continue`, then run next, which pushes the rebased layer with a lease and restacks "
                "the layers above it. A stacked layer keeps a linear history, so never merge its base in.")
    if seen.cls is model.PRClass.CONFLICT:
        return (f"Merge the default branch in on {snap.branch}: `git fetch origin {snap.base} && git merge origin/{snap.base}`, "
                "resolve the conflicts, and commit the merge. Never rebase: nothing in land force-pushes.")
    if seen.cls is model.PRClass.CI_RED:
        lines = [f"- {c.name}: {'its workflow never reported on this head; it may skip this change' if c.missing else c.url or 'failed'}"
                 for c in snap.checks if c.name != model.CHECK_NAME and c.state is model.CheckState.FAILED]
        return "Failing on {}:\n{}".format(snap.head[:12], "\n".join(lines))

    return ("Answer each item with a change, or in words with `--reply <id>=\"<text>\"` (no round spent; the thread stays "
            "open for the user). Push back when a comment drifts from the change's intent:\n" + "\n".join(f"- {f}" for f in seen.failed))


def plan(local: workspace.Local, snap: Optional[model.Snapshot], seen: Optional[model.Assessment], request: Request, m: model.Mode,
         track: Optional[workspace.Track] = None, earlier: Optional[tuple[model.Snapshot, model.Assessment]] = None,
         below: Optional[int] = None) -> model.Plan:
    """Actions and one instruction for this state. Pure. At most one stage of actions: `advance` reads again after it,
    except after a Done, which ends the call.

    No PR yet (snap is None):
      detached HEAD                               -> Commit: switch to a branch
      on the default branch, dirty or ahead, not local-merge
                                                  -> [MoveToBranch(land/<slug>)]
      dirty                                       -> Commit: `next` lands only commits
      nothing ahead of origin/<default>           -> Done(NOTHING)
      no config: origin is not on GitHub          -> Done(LOCAL); a GitHub repository with no gate is by hand
      local-merge                                 -> [FastForward(push = request.push or the entry word)], Done(MERGED
                                                     when pushed, else LOCAL with the push left to the user)
      built on an open bot PR (`earlier`)         -> [Push, OpenPR(base=its branch)] when it tops its stack (or is in
                                                     none), else Wait on it
      no title or body, or the PR rules reject it -> Describe
      otherwise                                   -> [Push, OpenPR]

    PR open, not stacked, based on a branch other than the default:
      the bot's open PR of that branch (`below`)  -> [LinkStack(below)], unless GitHub refused it this call
      else                                        -> Wait: it lands after the one below merges
    a stacked layer above the bottom without `land:stacked` -> [LinkStack(the layer below)], which only labels it
    `--restack` on a stacked layer                -> [RestackLocal]

    PR open, by class (after the checkout is brought to the PR's branch where a fix needs it):
      MERGED / CLOSED                             -> Done(that outcome)
      PARKED                                      -> Done(PARKED)
      title or body given and different           -> + EditPR (rejected by the PR rules -> Describe)
      NEEDS_FIX, rounds_used >= MAX_FIX_ROUNDS    -> [Park], Done(PARKED): nothing more is pushed
      NEEDS_FIX, local commits the PR lacks       -> [PushFix(receipt of round rounds_used + 1)] (+ Reply)
      REVIEW, only replies given                  -> [Reply]: no round spent
      NEEDS_FIX otherwise                         -> Fix(round, cause, failed, how)
      local commits the PR lacks, other classes   -> [Push]: not a round, since it answers nothing
      answered threads                            -> + ResolveAnswered, per receipt commit
      bypass bound to this PR, its label absent   -> + ApplyWaiver, before any fix: a red preview/boot is what the owner
                                                     waives; never for another PR's bypass, or none
      UNARMED                                     -> + Arm
      BEHIND                                      -> + UpdateBranch(expected_head=head)
      HELD, a reviewer neither requested nor approving this head
                                                  -> + RequestReview
      READY, nothing left to do, unstacked, gated, not marked not ready, not asked in this call
                                                  -> [MergeReady]: GitHub's auto-merge does not always fire
      PENDING / HELD / READY, nothing left to do  -> Wait(sentinel_line, turn_may_end = HELD)
    """
    config = local.config
    if snap is None:
        return _plan_opening(local, request, m, earlier)
    assert seen is not None and config is not None
    cls, ref = seen.cls, snap.ref
    if cls is model.PRClass.MERGED:
        return model.Plan((), model.Done(model.Outcome.MERGED, f"{ref.url} merged{' at ' + snap.merged_at if snap.merged_at else ''}."))
    if cls is model.PRClass.CLOSED:
        return model.Plan((), model.Done(model.Outcome.CLOSED, f"{ref.url} was closed without merging."))
    if cls is model.PRClass.PARKED:
        reviewed = {r.author for r in snap.reviews}
        unasked = tuple(r for r in reviewers_of(config, ref.repo) if github.plain(r) not in snap.review_requested
                        and github.plain(r) not in reviewed) if request.request_reviews else ()
        return model.Plan((model.RequestReview(unasked),) if unasked else (),
                          model.Done(model.Outcome.PARKED, f"{ref.url} is parked (`{model.LABEL_PARKED}`): the owner decides."))
    actions: list[model.Action] = []
    if config.gated and snap.stack is None and snap.state is model.PRState.OPEN and local.default_branch and snap.base != local.default_branch:
        if below is not None and request.unlinked is None:
            return model.Plan((model.LinkStack(below),))
        baseline = fingerprint(snap, seen)
        why = (f"GitHub would not stack it on the pull request below ({request.unlinked})" if request.unlinked
               else f"no open pull request of the bot has {snap.base}")
        return model.Plan((), model.Wait(sentinel_line(ref, False, baseline), baseline,
                                         f"{ref.url} is based on {snap.base} and {why}: it waits until that one merges", False))
    if (snap.stack is not None and snap.state is model.PRState.OPEN and snap.stack.position > 1
            and model.LABEL_STACKED not in snap.labels):
        return model.Plan((model.LinkStack(snap.stack.layers[snap.stack.position - 2].number),))
    if request.restack and snap.stack is not None:
        return model.Plan((model.RestackLocal(ref.number, snap.branch, snap.head, snap.base),))
    if request.title or request.body:
        if request.problems:
            return model.Plan((), model.Describe(request.problems))
        title = request.title or snap.title
        body = request.body if request.body is not None else snap.body
        if title != snap.title or _with_saved_request(body, snap.body).strip() != snap.body.strip():
            actions.append(model.EditPR(title, body))
    if config.gated and m.bypass and m.bypass.pr == ref and model.WAIVER_LABELS[m.bypass.waives] not in snap.labels:
        actions.append(model.ApplyWaiver(m.bypass.phrase, m.bypass.waives))
    reviewers = reviewers_of(config, ref.repo)
    pending = next((p.receipt for p in snap.receipts if p.receipt and p.receipt.prior == snap.head), None)
    if pending and track and track.on_branch and (track.has_remote or track.rewrote) and (
            any(receipts.parse(u.sha, u.message) is None for u in track.unpushed)
            or (track.rewrote and snap.stack is not None and local.head != snap.head)):
        return model.Plan((*actions, model.PushFix(snap.branch, pending)))
    if seen.must_park:
        actions = [a for a in actions if not isinstance(a, model.ApplyWaiver)]
        return model.Plan((*actions, model.Park(seen.failed, snap.receipts, reviewers)),
                          model.Done(model.Outcome.PARKED, f"{ref.url}: a fix round {model.MAX_FIX_ROUNDS + 1} would be needed. "
                                     f"Still failing: {'; '.join(seen.failed)}. Push nothing more; the owner decides."))
    t = track or workspace.Track(False, False, False, ())
    needs_tree = cls in model.NEEDS_FIX
    if not t.on_branch:
        if needs_tree:
            if local.dirty:
                return model.Plan(tuple(actions), model.Commit(None, f"{ref.text} needs its branch {snap.branch} checked out, and "
                                                                     "this tree has uncommitted changes; commit or stash them"))
            return model.Plan((*actions, model.Checkout(snap.branch, snap.head)))
    elif not t.has_remote:
        if t.behind_remote and not local.dirty:
            return model.Plan((*actions, model.Sync(snap.branch, snap.head)))
        if not t.behind_remote and snap.stack is not None and not t.rewrote:
            if local.dirty:
                return model.Plan(tuple(actions), model.Commit(snap.branch, f"GitHub rebased {snap.branch} to {snap.head[:12]}; commit or "
                                                                            "stash this checkout's changes, then run next, which "
                                                                            "replays them onto it (a stacked layer is never merged)"))
            return model.Plan((*actions, model.SyncRewritten(snap.branch, snap.head)))
        if not t.behind_remote and not (t.rewrote and snap.stack is not None):
            return model.Plan(tuple(actions), model.Commit(snap.branch, f"{snap.branch} moved on GitHub to {snap.head[:12]} while this "
                                                                        f"checkout made commits it lacks: `git merge origin/{snap.branch}`"))
    unpushed = t.unpushed if t.on_branch and (t.has_remote or (t.rewrote and snap.stack is not None)) else ()
    fix_commits = tuple(u for u in unpushed if receipts.parse(u.sha, u.message) is None)
    rebased = t.on_branch and t.rewrote and snap.stack is not None and local.head != snap.head
    if cls in model.NEEDS_FIX:
        if local.dirty and t.on_branch:
            return model.Plan(tuple(actions), model.Commit(snap.branch, "commit the whole fix; `next` pushes only commits"))
        replied = {i for i, _ in request.replies}
        if fix_commits or rebased:
            receipt = model.FixReceipt(round=seen.rounds_used + 1, cause=model.CAUSE[cls], prior=snap.head, failed=seen.failed,
                                       tried=tuple(u.subject for u in fix_commits)[-MAX_TRIED:] or (f"rebased onto {snap.base}",),
                                       answers=tuple(a for a in seen.answers if a[0] not in replied))
            fixed = _comments(snap, tuple(i for i, _ in receipt.answers))
            return model.Plan((*actions, model.PushFix(snap.branch, receipt), *([model.React(fixed, "THUMBS_UP", "EYES")] if fixed else []),
                               *([model.Reply(request.replies)] if request.replies else [])))
        if cls is model.PRClass.REVIEW and request.replies:
            return model.Plan((*actions, model.Reply(request.replies)))
        n = seen.rounds_used + 1
        taken = _comments(snap, tuple(i for i, _ in seen.answers))
        return model.Plan((*actions, *([model.React(taken, "EYES")] if taken else [])),
                          model.Fix(n, model.CAUSE[cls], seen.failed, fix_how(snap, seen)))
    if request.replies:
        actions.append(model.Reply(request.replies))
    if fix_commits or rebased:
        return model.Plan((*actions, model.Push(snap.branch, local.head)))
    by_commit: dict[str, list[str]] = {}
    pairs = _answer_pairs(snap)
    for thread in snap.threads:
        if thread.id in seen.answered:
            by_commit.setdefault(pairs[(thread.id, thread.last_id)], []).append(thread.id)
    actions += [model.ResolveAnswered(tuple(ids), commit) for commit, ids in by_commit.items()]
    if cls is model.PRClass.UNARMED:
        body_after = next((a.body for a in actions if isinstance(a, model.EditPR)), snap.body)
        marked = policy.marked_not_ready(snap.body, snap.labels) or policy.marked_not_ready(body_after, snap.labels)
        actions.append(model.Arm(snap.head, merge_if_clean=not marked))
    elif cls is model.PRClass.BEHIND:
        actions.append(model.UpdateBranch(snap.head))
    elif cls is model.PRClass.HELD:
        verdict = _check(snap, model.CHECK_NAME)
        approving = {r.author for r in snap.reviews if r.state == "APPROVED" and r.commit == snap.head
                     and not (verdict and verdict.wants_review and not _newer(r.at, verdict.at))}
        wanted = tuple(r for r in reviewers if github.plain(r) not in snap.review_requested and github.plain(r) not in approving)
        if wanted and request.request_reviews:
            actions.append(model.RequestReview(wanted))
    if actions:
        return model.Plan(tuple(actions))
    if (cls is model.PRClass.READY and snap.stack is None and config.mode is model.RepoMode.GATED and not request.merge_asked
            and not policy.marked_not_ready(snap.body, snap.labels)):
        return model.Plan((model.MergeReady(snap.head),))
    held = cls is model.PRClass.HELD
    baseline = fingerprint(snap, seen)
    why = {model.PRClass.PENDING: "required checks are still running",
           model.PRClass.HELD: (f"every check passed; {snap.ref.repo.slug} merges by hand, so it waits for a person to review "
                                f"and merge it" + (f" ({', '.join(reviewers)} asked)" if reviewers else "")
                                if config.mode is model.RepoMode.BY_HAND else
                                "it waits for " + " or ".join(reviewers) + "'s review" + (
                                    f" ({'; '.join(seen.review_reasons[:3])})" if seen.review_reasons else "")),
           model.PRClass.READY: ("every check passed; it merges with its stack once the layers below it can, and the land relay "
                                 "keeps the stack's merge request" if snap.stack else "every check passed; GitHub merges it on its own")}[cls]
    return model.Plan((), model.Wait(sentinel_line(ref, held, baseline), baseline, why, held))


NEEDS_PREVIEW_REQUEST = ("this change has code in it, so it says whether the owner reviews it: pass `--shot PATH [SELECTOR]` for each "
                         "page that shows the change (`<target>:/path` for a target other than the first) to hold it for their "
                         "review with a preview, or `--no-preview \"<why it needs no review>\"` to merge it on green")


def _with_saved_request(body: str, saved_in: str) -> str:
    """`body` carrying the preview request `saved_in` holds, as `_with_preview_request` writes it, so a description given
    again unchanged reads as unchanged."""
    try:
        saved = evidence.from_body(saved_in)
    except ValueError:
        return body
    return evidence.with_request(body, saved) if saved is not None else body


def _owner_no_preview(waiver: model.Bypass) -> evidence.PreviewRequest:
    reason = " ".join(f"the owner waived {WAIVED[waiver.waives]}: {waiver.phrase}".split())
    return evidence.PreviewRequest(evidence.NoPreview(reason[:evidence.MAX_TEXT]))


def _with_preview_request(local: workspace.Local, snap: model.Snapshot | None, p: model.Plan,
                          request: evidence.PreviewRequest | None, waiver: Optional[model.Bypass] = None) -> model.Plan:
    """`p` with the pull request's preview request in its description, written before any push so the push's
    verdict reads it. The owner's `waiver` for this pull request writes a no-preview request naming their words,
    whatever the flags. Otherwise a new pull request takes `request`, and an open one keeps the request its description
    holds unless `request` replaces it. A code change with no request publishes nothing: the plan becomes a Describe.
    The owner's waiver label goes on before the description that names it, so no verdict sees the request without the
    label, and a pull request the owner must still see, with no approval of its head, is armed but never merged now:
    GitHub may still hold the verdict from before the edit."""
    actions = list(p.actions)
    opening = next((a for a in actions if isinstance(a, model.OpenPR)), None)
    if waiver is not None:
        request = _owner_no_preview(waiver)
    if opening is not None:
        if request is None:
            changed = workspace.publication_paths(local, local.head or "HEAD", opening.base or local.default_branch or "")
            return p if policy.docs_only(changed) else model.Plan((), model.Describe((NEEDS_PREVIEW_REQUEST,)))
        body = evidence.with_request(opening.body, request)
        return dataclasses.replace(p, actions=tuple(dataclasses.replace(a, body=body) if a is opening else a for a in actions))
    assert snap is not None
    try:
        saved = evidence.from_body(snap.body)
    except ValueError as e:
        if request is None:
            return model.Plan((), model.Describe((f"{snap.ref.url}'s preview request is unreadable ({e}); {NEEDS_PREVIEW_REQUEST}",)))
        saved = None
    wanted = request or saved
    pushed = next((a.head for a in actions if isinstance(a, model.Push)), local.head if any(
        isinstance(a, model.PushFix) for a in actions) else None)
    if wanted is None:
        changed = workspace.publication_paths(local, pushed, snap.base) if pushed else snap.files
        return p if policy.docs_only(changed) else model.Plan((), model.Describe((NEEDS_PREVIEW_REQUEST,)))
    edit = next((a for a in actions if isinstance(a, model.EditPR)), None)
    title = edit.title if edit else snap.title
    body = evidence.with_request(edit.body if edit else snap.body, wanted)
    labels = snap.labels | {model.WAIVER_LABELS[a.waives] for a in actions if isinstance(a, model.ApplyWaiver)}
    approved = any(r.state == "APPROVED" and r.commit == snap.head for r in snap.reviews)
    unseen = (policy.asks_owner(body) or model.LABEL_NO_PREVIEW in labels) and model.LABEL_NO_REVIEW not in labels and not approved
    waivers = tuple(a for a in actions if isinstance(a, model.ApplyWaiver))
    rest = tuple(dataclasses.replace(a, merge_if_clean=False) if isinstance(a, model.Arm) and unseen else a
                 for a in actions if not isinstance(a, (model.EditPR, model.ApplyWaiver)))
    if title == snap.title and body.strip() == snap.body.strip():
        return dataclasses.replace(p, actions=(*waivers, *rest))
    return dataclasses.replace(p, actions=(*waivers, model.EditPR(title, body), *rest))


PUBLISHING = (model.OpenPR, model.Push, model.PushFix, model.EditPR, model.UpdateBranch, model.RestackLocal, model.ApplyWaiver)


def _with_preview_duty(p: model.Plan, snap: Optional[model.Snapshot], config: model.RepoConfig) -> model.Plan:
    """`p` with the head's preview debt as its last action, on Sprite previews. Pure. It is where booting sits relative
    to the push: never in the pass that moves the head, the description, or the labels (the next pass reads them
    settled and plans it then), and never while the plan ends in a fix, since that head is about to be replaced.

    no open pull request, or p.instruction is a Fix, Commit, Describe, or Done -> p
    any PUBLISHING action, a Park, or a LinkStack in p.actions                  -> p
    duty = previews.owed(snap, config); None                                    -> p
    else -> Plan((*p.actions, duty)): the Wait is dropped, so `advance` reads again and waits on the report it just made

    So one `next` after a push runs: push -> read -> arm, boot, comment, photograph, report -> read -> Wait. Run twice,
    the second finds the report with this ask's key and plans nothing.
    """
    if snap is None or snap.state is not model.PRState.OPEN or isinstance(p.instruction, (model.Fix, model.Commit, model.Describe, model.Done)):
        return p
    if any(isinstance(action, (*PUBLISHING, model.Park, model.LinkStack)) for action in p.actions):
        return p
    duty = previews.owed(snap, config)
    return p if duty is None else model.Plan((*p.actions, duty))


def _plan_opening(local: workspace.Local, request: Request, m: model.Mode,
                  earlier: Optional[tuple[model.Snapshot, model.Assessment]]) -> model.Plan:
    config = local.config
    local_merge = config is not None and config.mode is model.RepoMode.LOCAL_MERGE
    if local.branch is None:
        return model.Plan((), model.Commit(None, "HEAD is detached; switch to a branch that holds the work"))
    if local.on_default and (local.dirty or local.ahead) and not local_merge:
        return model.Plan((model.MoveToBranch("land/" + workspace.slug(request.title or (local.ahead[0] if local.ahead else "work"))),))
    if local.dirty:
        return model.Plan((), model.Commit(local.branch, f"commit what should land on {local.branch}; `next` lands only commits"))
    if not local.ahead:
        against = f"origin/{local.default_branch}" if local.default_branch else "the default branch"
        return model.Plan((), model.Done(model.Outcome.NOTHING, f"{local.branch} has no commit that {against} lacks."))
    if config is None:
        return model.Plan((), model.Done(model.Outcome.LOCAL, f"The work is committed on {local.branch}; nothing was pushed: this "
                                         "checkout has no GitHub origin with a default branch to land on."))
    if local_merge:
        push = request.push or mode.may_push(m)
        target = local.default_branch
        if push:
            done = model.Done(model.Outcome.MERGED, f"{target} fast-forwarded to {local.head[:12]} and pushed.")
        else:
            done = model.Done(model.Outcome.LOCAL, f"{target} fast-forwarded to {local.head[:12]} locally; nothing pushed. When the "
                                                   f"user says push: `git push origin {target}`.")
        return model.Plan((model.FastForward(local.branch, local.head, push),), done)
    if earlier:
        snap, seen = earlier
        stackable = snap.state is model.PRState.OPEN and seen.cls is not model.PRClass.PARKED and (snap.stack is None or snap.stack.top)
        if not stackable:
            baseline = fingerprint(snap, seen)
            return model.Plan((), model.Wait(sentinel_line(snap.ref, False, baseline), baseline,
                                             f"{snap.ref.url}, which this branch builds on, lands first: it is not the top of its stack", False))
        if not (request.title and request.body):
            return model.Plan((), model.Describe(("`next` needs --title and --body-file once, to open the pull request",)))
        if request.problems:
            return model.Plan((), model.Describe(request.problems))
        return model.Plan((model.Push(local.branch, local.head), model.OpenPR(local.branch, request.title, request.body, base=snap.branch)))
    if not (request.title and request.body):
        return model.Plan((), model.Describe(("`next` needs --title and --body-file once, to open the pull request",)))
    if request.problems:
        return model.Plan((), model.Describe(request.problems))
    return model.Plan((model.Push(local.branch, local.head), model.OpenPR(local.branch, request.title, request.body)))


# --- shell ---------------------------------------------------------------------------------------------------------------


@dataclasses.dataclass
class Result:
    plan: model.Plan
    did: list[str]
    snap: Optional[model.Snapshot] = None
    seen: Optional[model.Assessment] = None


def _newer(review_at: Optional[str], verdict_at: Optional[str]) -> bool:
    """An approval given after the run that wrote a verdict waiting for one started: that run never saw it."""
    return bool(review_at and verdict_at) and review_at > verdict_at


def _comments(snap: model.Snapshot, ids: tuple[str, ...]) -> tuple[str, ...]:
    """The people's PR-level comments among `ids`; a thread answers in its own replies instead."""
    feedback = {f.id for f in snap.feedback}
    return tuple(i for i in ids if i in feedback)


def _quote(text: str) -> str:
    return "\n".join("> " + line for line in text.strip().split("\n"))


def apply(action: model.Action, bot: Optional[github.Bot], local: workspace.Local, snap: Optional[model.Snapshot],
          runtime: Optional[preview_runtime.Runtime] = None) -> tuple[str, Optional[model.PRRef]]:
    """Perform one action; (what it did in one line, the PR it opened or adopted). Every branch is idempotent, so
    `advance` may stop on a failure and be run again."""
    if isinstance(action, model.MoveToBranch):
        name = workspace.branch_name(local, action.branch[len("land/"):])
        workspace.move_to_branch(local, name)
        return f"moved the work from {local.branch} to {name}", None
    if isinstance(action, model.Checkout):
        workspace.checkout(local, action.branch, action.head)
        return f"checked out {action.branch} at {action.head[:12]}", None
    if isinstance(action, model.SyncRewritten):
        old_tips = bot.base_before(snap.ref.number) if bot is not None and snap is not None and snap.stack is not None else ()
        why = workspace.sync_rewritten(local, action.branch, action.head, snap.base if snap else None, old_tips)
        if why:
            raise StewardError(f"GitHub rebased {action.branch} to {action.head[:12]}, and {why}: rebase this checkout's own "
                               f"commits onto origin/{action.branch} by hand, then run next")
        return f"brought {action.branch} onto {action.head[:12]}, which GitHub rebased", None
    if isinstance(action, model.Sync):
        if not workspace.sync(local, action.head):
            raise StewardError(f"could not fast-forward {action.branch} to {action.head[:12]}")
        return f"fast-forwarded {action.branch} to {action.head[:12]}", None
    if isinstance(action, model.FastForward):
        workspace.fast_forward_default(local, action.push)
        return f"fast-forwarded {local.default_branch} to {action.head[:12]}{' and pushed it' if action.push else ''}", None
    assert bot is not None
    if isinstance(action, model.Push):
        rewritten = snap is not None and snap.stack is not None and not workspace.is_ancestor(local.root, snap.head, action.head)
        pusher = push(bot, local, action.branch, action.head, lease=snap.head if rewritten else None)
        if rewritten:
            return f"pushed {action.branch} at {action.head[:12]} with a lease; {restack_above(bot, local, snap, snap.head, action.head)}", None
        return f"pushed {action.branch} at {action.head[:12]} as {pusher}", None
    if isinstance(action, model.OpenPR):
        opened = bot.open(action.branch, action.base or local.default_branch, action.title, action.body)
        return f"{'opened' if opened.created else 'adopted'} {opened.ref.url}", opened.ref
    assert snap is not None
    if isinstance(action, model.PushFix):
        r = action.receipt
        head = local.head
        top = workspace.out(local.root, "log", "-1", "--format=%B", "HEAD")
        if not receipts.is_receipt_for(top, r.prior, r.round) and not any(p.receipt and p.receipt.prior == r.prior for p in snap.receipts):
            bot.journal(snap, model.Round(r, head), f"Fix round {r.round} of {model.MAX_FIX_ROUNDS} ({r.cause}: {github.literal(', '.join(r.failed)[:300])}), "
                                                    f"pushed as {head[:12]}.")
        rewritten = snap.stack is not None and not workspace.is_ancestor(local.root, snap.head, head)
        push(bot, local, action.branch, head, lease=snap.head if rewritten else None)
        line = f"pushed fix round {r.round} of {model.MAX_FIX_ROUNDS} ({r.cause}: {', '.join(r.failed)[:120]}) at {head[:12]}, recorded in the journal"
        if rewritten:
            line += "; " + restack_above(bot, local, snap, snap.head, head)
        return line, None
    if isinstance(action, model.LinkStack):
        migrated = 0
        if snap.stack is None:
            migrated = migrate_receipts(bot, action.below)
            refused = bot.link_stack(action.below, snap.ref.number)
            if refused:
                return f"GitHub would not stack {snap.ref.url} on #{action.below}: {refused}", None
        bot.label(snap.ref.number, add=(model.LABEL_STACKED,))
        kept = f"; journalled #{action.below}'s {migrated} receipt round(s), which GitHub's rebase would drop" if migrated else ""
        return f"stacked {snap.ref.url} on #{action.below}, labelled {model.LABEL_STACKED} so land/policy reads it again{kept}", None
    if isinstance(action, model.RestackLocal):
        workspace.fetch(local.root, action.base)
        workspace.fetch(local.root, action.branch)
        onto = workspace.out(local.root, "rev-parse", f"refs/remotes/origin/{action.base}")
        if workspace.is_ancestor(local.root, onto, action.head):
            return f"{snap.ref.url} already sits on {action.base}", None
        candidates = (*bot.base_before(action.number), workspace.fork_point(local.root, f"refs/remotes/origin/{action.base}", action.head))
        upstream = next((c for c in candidates if c and workspace.ok(local.root, "cat-file", "-e", f"{c}^{{commit}}")
                         and workspace.is_ancestor(local.root, c, action.head)), None)
        moved = workspace.restack(local.root, action.head, onto, upstream) if upstream else None
        if not moved:
            why = "a conflict" if upstream else "git cannot tell where its own commits begin"
            raise RestackConflict(f"{snap.ref.url} cannot be rebased onto {action.base} by itself ({why}): check out {action.branch}, "
                                  f"`git rebase --onto origin/{action.base} <the old tip of {action.base}>`, resolve, and run next", action.head)
        push(bot, local, action.branch, moved, lease=action.head)
        return f"rebased {snap.ref.url} onto {action.base} locally and pushed it with a lease; " + restack_above(bot, local, snap, action.head, moved), None
    n = snap.ref.number
    if isinstance(action, model.EditPR):
        bot.edit(n, action.title, action.body)
        return "updated the title and description", None
    if isinstance(action, model.Arm):
        if bot.arm(n, action.expected_head, action.merge_if_clean) == "merged":
            return f"merged {action.expected_head[:12]} (squash): GitHub could merge it right now, so it would not arm auto-merge", None
        return f"armed squash auto-merge for {action.expected_head[:12]}", None
    if isinstance(action, model.MergeReady):
        refused = bot.merge(n, action.expected_head)
        if refused:
            return f"GitHub did not merge {action.expected_head[:12]} yet ({refused}); its auto-merge stays armed", None
        return f"merged {action.expected_head[:12]} (squash): every check had passed and GitHub's auto-merge had not fired", None
    if isinstance(action, model.UpdateBranch):
        bot.update_branch(n, action.expected_head)
        return f"merged {snap.base} into {snap.branch} on GitHub (a branch update, not a fix round)", None
    if isinstance(action, model.React):
        bot.react(action.ids, action.add, action.remove)
        return f"reacted {action.add.lower()} on {len(action.ids)} comment(s)", None
    if isinstance(action, model.ResolveAnswered):
        bot.resolve_threads(action.threads, action.fixed_in)
        return f"resolved {len(action.threads)} thread(s) fixed in {action.fixed_in[:12]}", None
    if isinstance(action, model.Reply):
        on_pr = {t.id for t in snap.threads}
        threads = tuple((i, text) for i, text in action.replies if i in on_pr)
        others = tuple((i, text) for i, text in action.replies if i not in on_pr)
        bot.reply_threads(threads)
        if others:
            quoted = {f.id: f for f in snap.feedback}
            text = "\n\n".join(f"{_quote(quoted[i].excerpt) + chr(10) + chr(10) if i in quoted else ''}{reply}" for i, reply in others)
            bot.journal(snap, model.Replied(tuple(i for i, _ in others)), text)
        return f"answered {len(action.replies)} comment(s) in words (no fix round)", None
    if isinstance(action, model.ApplyWaiver):
        label, what = model.WAIVER_LABELS[action.waives], WAIVED[action.waives]
        bot.label(n, add=(label,))
        bot.journal(snap, model.BypassRecorded(action.phrase, action.waives), f"The owner waived {what} of this pull request: {github.literal(action.phrase)}")
        return f"labelled {label}, as the user said", None
    if isinstance(action, model.RequestReview):
        bot.request_review(n, action.reviewers)
        return f"requested review from {', '.join(action.reviewers)}", None
    if isinstance(action, model.Preview):
        return previews.fulfil(action, bot, local, snap, runtime), None
    if isinstance(action, model.Park):
        refused = bot.park(snap, action)
        if refused:
            return (f"parked {snap.ref.url}: auto-merge off, `{model.LABEL_PARKED}`, a comment; the review request failed "
                    f"({refused}), and next asks again"), None
        return f"parked {snap.ref.url}: auto-merge off, `{model.LABEL_PARKED}`, a comment, review requested", None
    raise TypeError(f"no apply for {action!r}")


def push(bot: github.Bot, local: workspace.Local, branch: str, head: str, lease: Optional[str] = None) -> str:
    """Pushes `head` to `branch` and names who did. GitHub refuses the bot a push that changes a workflow, so such a push
    goes out with the owner's own git, but only while every workflow `head` changes against the default branch is the
    deletion of one an installed skill retired (`siblings.retired_workflows`): any other workflow change, which GitHub
    would run on the push, waits for the owner to push it."""
    if isinstance(bot, github.UserHands) or not workspace.workflows_sent(local.root, head):
        bot.push(local.root, branch, head, local.default_branch, lease=lease)
        return bot.login
    retired = siblings.retired_workflows()
    differing = workspace.workflows_differing(local.root, f"refs/remotes/origin/{local.default_branch}", head)
    kept = [path for path in differing if path not in retired or workspace.blob(local.root, head, path) is not None]
    if kept:
        raise StewardError(f"{branch} changes {', '.join(kept)}, which the bot may not push and no installed skill retired: "
                           f"the owner pushes it by typing `! git push origin {branch}` here, then run next")
    github.UserHands(bot.repo).push(local.root, branch, head, local.default_branch, lease=lease)
    return "the owner's git, since the only workflows it changes are deletions of ones a skill retired"


def migrate_receipts(bot: github.Bot, number: int) -> int:
    """Journal each fix round of PR `number` that only a receipt commit carries, before it becomes a stack's layer,
    because GitHub's rebase drops empty commits and the round with them. How many it wrote."""
    below = bot.snapshot(number, ())
    journalled = {e.receipt.prior for e in below.journal if isinstance(e, model.Round)}
    written = 0
    for pushed in below.receipts:
        if pushed.receipt and pushed.receipt.prior not in journalled:
            bot.journal(below, model.Round(pushed.receipt, pushed.commit), f"Fix round {pushed.receipt.round}, kept from its receipt commit "
                                                                           f"{pushed.commit[:12]} before this pull request joins a stack.")
            written += 1
    return written


def restack_above(bot: github.Bot, local: workspace.Local, snap: model.Snapshot, old: str, new: str) -> str:
    """After this layer's history was rewritten from `old` to `new`, replay each open layer above onto the one below it,
    bottom up, and push each with a lease, because GitHub's own rebase replays the old commits too and conflicts. Stops
    at the first real conflict, which that layer's next fix round resolves. What it did, in one line."""
    assert snap.stack is not None
    done = []
    for layer in snap.stack.above():
        if layer.state is not model.PRState.OPEN:
            continue
        if layer.author != bot.login:
            return f"restacked {', '.join(done) or 'nothing'}; #{layer.number} is {layer.author or 'someone else'}'s and is left alone"
        workspace.fetch(local.root, layer.branch)
        moved = workspace.restack(local.root, layer.head, new, old)
        if moved is None:
            return (f"restacked {', '.join(done) or 'nothing'}; #{layer.number} conflicts with the rewritten layer below and "
                    "waits for its own fix round")
        bot.push(local.root, layer.branch, moved, local.default_branch, lease=layer.head)
        done.append(f"#{layer.number}")
        old, new = layer.head, moved
    return f"restacked {', '.join(done)} on the rewritten layer" if done else "no open layer above to restack"


def log_tail(log: str, lines: int = LOG_LINES) -> str:
    """The last lines of a job log up to its last `##[error]` line: what failed, not the runner's cleanup after it."""
    rows = log.rstrip().split("\n")
    errors = [i for i, row in enumerate(rows) if row.startswith("##[error]")]
    if errors:
        rows = rows[:errors[-1] + 1]
    return "\n".join(rows[-lines:])


def settled(bot: github.Bot, number: int, required: tuple[str, ...], expect, sleep=time.sleep) -> model.Snapshot:
    """The PR once GitHub shows what the last pass did to its head (`expect`), read again up to SETTLE_TRIES times:
    right after a push or a branch update GitHub can still report the old head, and planning on that would act twice."""
    snap = bot.snapshot(number, required)
    for _ in range(SETTLE_TRIES):
        if expect is None or snap.state is not model.PRState.OPEN or expect(snap):
            break
        sleep(SETTLE_S)
        snap = bot.snapshot(number, required)
    return snap


def _with_logs(bot: github.Bot, snap: model.Snapshot, fix: model.Fix) -> model.Fix:
    tails = []
    for check in snap.checks:
        if check.name != model.CHECK_NAME and check.state is model.CheckState.FAILED and not check.missing:
            log = log_tail(bot.failed_log(check))
            if log.strip():
                tails.append(f"Last lines of {check.name}'s log:\n```\n{log}\n```")
    return dataclasses.replace(fix, how="\n\n".join([fix.how, *tails])) if tails else fix


def advance(cwd: str, request: Request, caller: Optional[tuple[str, str]], make_bot=None, say=None,
            runtime: Optional[preview_runtime.Runtime] = None) -> Result:
    """One `next`: reconcile until only an instruction is left, then record what the hooks need in the caller's Mode.

    The session's marker is read when it exists: a landing it binds is the default PR, and its entry word allows the
    push of a local-merge repo. With no marker, `next` runs on the request alone. A session whose user said
    `/land off` is refused, at the start and again before each pass's actions. `say` gets each thing done as soon as
    it is done, so a failure later in the call never hides it."""
    def note(line: str) -> None:
        did.append(line)
        if say:
            say(line)

    m = started = mode.load(*caller) if caller else model.Mode()
    if m.outcome is model.Outcome.OFF:
        raise StewardError(OFF_MESSAGE)
    if m.origin == mode.RUNNER:
        asked = request.pr or m.pr
        if asked is None or asked.text not in m.scope or request.title or request.body:
            raise StewardError(f"this session was started by the local runner for {', '.join(m.scope)}; it lands only those, "
                               f"and opens nothing ({(asked.text if asked else 'no pull request')} was asked)")
    local = workspace.read_local(cwd)
    config = local.config
    if request.pr and config is None:
        raise StewardError(f"this checkout's origin/{local.default_branch} has no {model.CONFIG_PATH}; run next in a checkout of {request.pr.repo.slug}")
    bot = (make_bot or github.hands_for(config))(local.repo) if config is not None and config.opens_prs else None
    if config is not None and config.opens_prs and local.repo is None:
        raise StewardError("this checkout's origin is not on GitHub")
    number = request.pr or (m.pr if m.outcome is None else None)
    if number and local.repo and number.repo != local.repo:
        if request.pr:
            raise StewardError(f"{number.text} is not in {local.repo.slug}, this checkout's repository")
        number = None
    did: list[str] = []
    if config is not None and config.legacy_preview:
        note(model.LEGACY_PREVIEW_NOTE)
    if config is not None and config.gated and local.policy_workflow is not None and local.policy_workflow != setup.render_workflow(
            model.WORKFLOW_PATH, setup.land_app_of(local.policy_workflow)):
        note(STALE_POLICY.format(repo=local.repo.slug if local.repo else "this repository"))
    if local.fly_previews:
        note(model.FLY_PREVIEWS_NOTE.format(repo=local.repo.slug if local.repo else "this repository"))
    if request.preview_request is not None and not (local.previews or local.fly_previews):
        note(f"{local.repo.slug if local.repo else 'this repository'} has no {policy.PREVIEW_APP_PATH} version "
             f"{policy.SPRITE_PREVIEWS_VERSION} on its default branch, so the preview request is not used")
    snap = seen = expect = None
    p = model.Plan(())
    try:
        lower = None
        for _ in range(MAX_PASSES):
            snap = seen = t = earlier = below = None
            if bot is not None:
                if number is None and local.branch and not local.on_default:
                    found = bot.find(local.branch)
                    if found and (found.state is model.PRState.OPEN or found.head == local.head or
                                  (local.head and workspace.is_ancestor(local.root, local.head, found.head))):
                        number = found.ref
                acting = lower or number
                if m.origin == mode.RUNNER and (acting is None or acting.text not in m.scope):
                    raise StewardError(f"this session was started by the local runner for {', '.join(m.scope)}; "
                                       f"{acting.text if acting else 'a pull request of its own'} is not its to land")
                if acting is not None:
                    snap = settled(bot, acting.number, config.required, expect)
                    if snap.author != bot.login:
                        raise StewardError(f"{snap.ref.url} was opened by {snap.author}, not by {bot.login}; land steers only its own")
                    seen = classify(snap, config)
                    stray = unknown_replies(snap, request.replies)
                    if stray:
                        raise StewardError(f"--reply {', '.join(stray)}: no open thread, comment, or review with that id on {snap.ref.url}")
                    if seen.cls in model.TERMINAL and request.pr is None and snap.branch != local.branch and local.ahead:
                        if caller:
                            wrote = mode.finish(*caller, model.Outcome(seen.cls.value), snap.ref)
                            m = mode.load(*caller)
                            if m.outcome is model.Outcome.OFF:
                                raise StewardError(OFF_MESSAGE)
                            if not wrote:
                                raise StewardError(f"this session now lands {m.pr.text if m.pr else 'another pull request'}; "
                                                   f"{snap.ref.url} was not this run's to end")
                        note(f"{snap.ref.url}, this session's last landing, is {seen.cls.value}; landing {local.branch} now")
                        number = None
                        continue
                    if (request.pr is None and lower is None and snap.state is model.PRState.OPEN and local.branch
                            and not local.on_default and snap.branch != local.branch and local.ahead and request.title
                            and not ((own := bot.find(local.branch)) and own.state is model.PRState.OPEN)):
                        note(f"{local.branch} is new work beside {snap.ref.url}, this session's landing: it opens as its own pull request")
                        number = None
                        continue
                    if (request.pr is None and lower is None and request.title and local.branch and not local.on_default
                            and snap.branch != local.branch and (own := bot.find(local.branch))
                            and own.state is model.PRState.OPEN and own.ref != snap.ref):
                        note(f"{local.branch} is {own.ref.url}'s branch: next lands that one, not {snap.ref.url}")
                        number = own.ref
                        continue
                    if lower is not None and seen.cls not in model.NEEDS_FIX:
                        lower = None
                        continue
                    if lower is None and snap.stack is not None and seen.cls in model.WAITS | model.NEEDS_FIX:
                        lower = needs_agent_below(bot, snap, config)
                        if lower is not None and m.origin == mode.RUNNER and lower.text not in m.scope:
                            lower = None
                        if lower is not None:
                            note(f"{lower.url}, a layer below {snap.ref.url}, needs work first")
                            continue
                    if caller and snap.state is model.PRState.OPEN and lower is None:
                        m = mode.bind(*caller, snap.ref, seen.cls)
                    if config.gated and snap.stack is None and snap.state is model.PRState.OPEN and snap.base != local.default_branch:
                        found_below = bot.find(snap.base)
                        if (found_below and found_below.state is model.PRState.OPEN and found_below.author == bot.login
                                and not (m.origin == mode.RUNNER and found_below.ref.text not in m.scope)):
                            below = found_below.ref.number
                    t = workspace.track(local, snap.branch, snap.head, snap.base)
                elif config.gated and local.head and local.ahead and not local.dirty:
                    under = bot.open_under(local.root, local.head, local.branch)
                    if under is not None:
                        before = bot.snapshot(under.number, config.required)
                        earlier = (before, classify(before, config))
            if snap is None and request.replies:
                raise StewardError("--reply answers a pull request's threads and comments, and there is no pull request yet")
            p = plan(local, snap, seen, dataclasses.replace(request, title=None, body=None, problems=(), replies=(), restack=False,
                                                            preview_request=None)
                     if lower is not None else request, m, t, earlier, below)
            publishing = PUBLISHING
            acting_request = request.preview_request if lower is None else None
            waiver = m.bypass if lower is None and config.gated and m.bypass is not None and (
                m.bypass.pr == snap.ref if snap is not None else m.bypass.pr is None) else None
            # The default branch's Fly workflow and policy still read the request until the migration merges.
            if (local.previews or local.fly_previews) and (any(isinstance(action, publishing) for action in p.actions)
                                   or (snap is not None and (acting_request is not None or waiver is not None))):
                p = _with_preview_request(local, snap, p, acting_request, waiver)
            if config is not None and config.previews == "sprite" and lower is None:
                p = _with_preview_duty(p, snap, config)
            expect = None
            if caller and p.actions and mode.load(*caller).outcome is model.Outcome.OFF:
                raise StewardError(OFF_MESSAGE)
            for action in p.actions:
                try:
                    line, opened = apply(action, bot, local, snap, runtime)
                except github.GitHubError as e:
                    if not isinstance(action, model.RequestReview) or isinstance(e, github.NotGated):
                        raise
                    line, opened = f"could not request review from {', '.join(action.reviewers)} ({e}); next asks again", None
                    request = dataclasses.replace(request, request_reviews=False)
                note(line)
                number = opened or number
                if isinstance(action, model.LinkStack) and line.startswith("GitHub would not stack"):
                    request = dataclasses.replace(request, unlinked=line.split(": ", 1)[-1])
                if isinstance(action, model.LinkStack):
                    expect = lambda s: s.stack is not None
                if isinstance(action, model.RestackLocal):
                    request = dataclasses.replace(request, restack=False)
                if isinstance(action, model.Park) and lower is not None:
                    lower = None
                if isinstance(action, model.Reply):
                    request = dataclasses.replace(request, replies=())
                if isinstance(action, model.UpdateBranch):
                    expect = (lambda old: lambda s: s.head != old)(action.expected_head)
                if isinstance(action, model.Arm):
                    expect = lambda s: s.armed
                if isinstance(action, model.MergeReady):
                    request = dataclasses.replace(request, merge_asked=True)
            if p.instruction is not None:
                break
            local = workspace.read_local(cwd, fetch_default=False)
            if any(isinstance(a, (model.Push, model.PushFix)) for a in p.actions):
                expect = (lambda pushed: lambda s: s.head == pushed)(local.head)
        else:
            state = f"{snap.ref.url} is {seen.cls.value} at {snap.head[:12]}" if snap and seen else "no pull request"
            raise StewardError(f"next did not settle after {MAX_PASSES} passes ({state}); this is a bug in land, not a wait")
    except github.NotGated as e:
        p = model.Plan((), model.Done(model.Outcome.LOCAL, f"The gateway will not give the bot a write token for {local.repo.slug} ({e}). "
                                      f"Nothing more was pushed; the user runs `python3 {LAND_SCRIPT} setup` to put the gate back."))
    if isinstance(p.instruction, model.Fix) and p.instruction.cause == "ci" and bot is not None and snap is not None:
        p = dataclasses.replace(p, instruction=_with_logs(bot, snap, p.instruction))
    if caller and isinstance(p.instruction, model.Done):
        mode.finish(*caller, p.instruction.outcome, number, started)
    if isinstance(p.instruction, model.Wait):
        p = dataclasses.replace(p, instruction=dataclasses.replace(p.instruction, sentinel=for_caller(p.instruction.sentinel, caller)))
    return Result(p, did, snap, seen)


def needs_agent_below(bot: github.Bot, snap: model.Snapshot, config: model.RepoConfig) -> Optional[model.PRRef]:
    """The lowest open layer below `snap` that needs a fix round, which a session waiting on the top must
    take first: the layers above cannot merge before it. One snapshot per open layer below."""
    assert snap.stack is not None
    for layer in snap.stack.below():
        if layer.state is not model.PRState.OPEN or layer.author != bot.login:
            continue
        under = bot.snapshot(layer.number, config.required)
        if classify(under, config).cls in model.NEEDS_FIX:
            return under.ref
    return None


def config_for(repo: model.Repo, cwd: str, bot: Optional[github.Bot] = None) -> model.RepoConfig:
    """The user's by-hand config of `repo`, else the default branch's as the local clone last fetched it, with no fetch;
    read through the API (`bot`, else the user's own hands) when `cwd` is not a checkout of `repo`. A repository with
    none is merged by hand."""
    listed = by_hand.config(repo)
    if listed:
        return listed
    try:
        local_root = workspace.out(cwd, "rev-parse", "--show-toplevel")
        if workspace.repo_of_url(workspace.out(local_root, "remote", "get-url", "origin")) == repo:
            default = workspace.default_branch(local_root)
            found = workspace.config_at_default(local_root, default) if default else None
            return found or by_hand.UNGATED
    except workspace.WorkspaceError:
        pass
    hands = bot or github.UserHands(repo)
    status, text = hands.rest("read", "GET", f"contents/{model.CONFIG_PATH}", ok=(404,))
    if status == 404 or not isinstance(text, dict):
        return by_hand.UNGATED
    app_status, app = hands.rest("read", "GET", f"contents/{policy.PREVIEW_APP_PATH}", ok=(404,))
    app_text = base64.b64decode(app.get("content", "")).decode() if app_status != 404 and isinstance(app, dict) else None
    return dataclasses.replace(model.RepoConfig.from_text(base64.b64decode(text.get("content", "")).decode()),
                               previews=policy.preview_kind(app_text))


def watch(pr: model.PRRef, baseline: str, cwd: str, bot: Optional[github.Bot] = None) -> tuple[int, str]:
    """(exit code, one line) for the sentinel: WATCH_ACT when the class is not in model.WAITS or the fingerprint left
    `baseline`, else WATCH_WAIT. One gateway call and one GraphQL call with a read token, both inside PROBE_DEADLINE_S.
    A transient error or the deadline is WATCH_WAIT; any other error is WATCH_ACT with the error, so a revoked install
    or a deleted PR wakes the agent. On a stack, the layers below are read too (one snapshot each), and one that needs
    a fix round wakes the agent; the fingerprint covers every layer's head and state."""
    try:
        config = config_for(pr.repo, cwd, bot)
        bot = bot or github.hands_for(config)(pr.repo, deadline_s=PROBE_DEADLINE_S)
        snap = bot.snapshot(pr.number, config.required)
    except github.GitHubError as e:
        if e.transient:
            return WATCH_WAIT, f"{pr.text}: could not read it this time ({e}); still waiting"
        return WATCH_ACT, f"{pr.text}: {e}; run next"
    except (siblings.MissingSkill, model.ConfigError) as e:
        return WATCH_ACT, f"{pr.text}: {e}; run next"
    seen = classify(snap, config)
    if seen.cls not in model.WAITS:
        return WATCH_ACT, f"{pr.text} is {seen.cls.value}: run next"
    if config.previews == "sprite" and previews.owed(snap, config) is not None:
        # A `next` killed mid-boot, or the owner's label added by hand: nothing reports until `next` runs again.
        return WATCH_ACT, f"{pr.text} still owes its preview: run next"
    if snap.stack is not None:
        try:
            lower = needs_agent_below(bot, snap, config)
        except github.GitHubError as e:
            return WATCH_WAIT, f"{pr.text}: could not read the layers below it this time ({e}); still waiting"
        if lower is not None:
            return WATCH_ACT, f"{lower.text}, a layer below {pr.text}, needs work: run next"
    if fingerprint(snap, seen) != baseline:
        return WATCH_ACT, f"{pr.text} changed and is {seen.cls.value}: run next"
    return WATCH_WAIT, f"{pr.text} is {seen.cls.value}, unchanged"


def status(cwd: str, pr: Optional[model.PRRef], caller: Optional[tuple[str, str]], held_ok: bool = False, landed_since: Optional[float] = None,
           bot: Optional[github.Bot] = None) -> tuple[int, dict]:
    """(exit code, facts). With `pr`: 0 when its class is terminal, and {"pr", "class", "url", "merged_at", "repo", "files",
    "base", "head", "default_branch", "stack_base"} read from GitHub (`base` is the direct base, `stack_base` the stack's base or None). Without: 0 when the calling session has no landing in flight, read from its Mode alone (no network).
    `held_ok` also passes class HELD while `siblings.sentinel_alive` says its watch runs. `landed_since` fails a session
    whose landing neither began nor ended at or after that time (`mode.landed_since`). Otherwise 1."""
    if pr is not None:
        config = config_for(pr.repo, cwd, bot)
        bot = bot or github.hands_for(config)(pr.repo)
        snap = bot.snapshot(pr.number, config.required)
        seen = classify(snap, config)
        facts = {"pr": pr.text, "class": seen.cls.value, "url": pr.url, "merged_at": snap.merged_at,
                 "repo": pr.repo.slug, "files": list(snap.files), "base": snap.base, "head": snap.head,
                 "default_branch": bot.default_branch(), "stack_base": snap.stack.base if snap.stack else None}
        return (0 if seen.cls in model.TERMINAL else 1), facts
    m = mode.load(*caller) if caller else model.Mode()
    facts = {"pr": m.pr.text if m.pr else None, "class": m.cls.value if m.cls else None,
             "outcome": m.outcome.value if m.outcome else None, "in_flight": mode.in_flight(m)}
    if landed_since is not None and not (caller and mode.landed_since(*caller, landed_since)):
        return 1, facts
    if not mode.in_flight(m):
        return 0, facts
    if held_ok and caller and m.pr and m.cls is model.PRClass.HELD and siblings.sentinel_alive(*caller, m.pr):
        return 0, {**facts, "watched": True}
    return 1, facts


def render(result: Result, streamed: bool = False) -> str:
    """The text `next` prints: what it did, the PR and its class, and last the instruction as an exact command or the
    fix to make. The same wording every time, because an agent acts on it."""
    lines = [] if streamed else [f"- {line}" for line in result.did]
    snap, seen, i = result.snap, result.seen, result.plan.instruction
    if snap is not None and seen is not None and not isinstance(i, model.Done):
        lines.append(f"{snap.ref.url} is {seen.cls.value} ({seen.rounds_used} of {model.MAX_FIX_ROUNDS} fix rounds used).")
    if isinstance(i, model.Wait) and snap is not None and paths.relay_watches(snap.ref.repo.slug):
        lines.append(f"Waiting: {i.why}. The land relay watches it on this Sprite, so end the turn: its merge resumes this "
                     "session, and a red check, a conflict, or a comment goes to the runner's agent.")
    elif isinstance(i, model.Wait):
        lines += [f"Waiting: {i.why}. Start this in the background, exactly as printed:", f"  {i.sentinel}"]
        lines.append("The turn may end now: the watch wakes you for a comment, an approval, or the merge, and the pull request "
                     "stays open on GitHub meanwhile." if i.turn_may_end else "When it exits, run next again.")
    elif isinstance(i, model.Fix):
        lines += [f"Fix round {i.round} of {model.MAX_FIX_ROUNDS} ({i.cause}): {'; '.join(i.failed)}.", i.how,
                  f"Commit the fix on {snap.branch if snap else 'the branch'}, then run next again: it records the round "
                  "and pushes the fix."]
    elif isinstance(i, model.Commit):
        lines.append(f"Commit needed{' on ' + i.branch if i.branch else ''}: {i.why}. Then run next again.")
    elif isinstance(i, model.Describe):
        lines += ["Resolve these pull request requirements before publishing:",
                  *[f"  - {problem}" for problem in i.problems],
                  "Write them (leave the preview request to the next flags) and run next --title \"<title>\" --body-file <file>."]
    elif isinstance(i, model.Done):
        lines.append(f"{i.outcome.value.capitalize()}: {i.message}")
    return "\n".join(lines)
