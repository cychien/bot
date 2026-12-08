"""The fix receipt's wire format. `next` writes a round as a `Round` journal comment before the push that carries the
fix (GitHub's rebase of a stacked layer drops empty commits); before land-stacks it wrote the same JSON as the message
of an empty commit on top of the fix, and the PRs still open with those commits keep counting them:

    land: fix round 1 of 2 (ci: test)

    Land-Fix-Receipt: {"answers": [], "cause": "ci", "failed": ["test"], "prior": "<sha>", "round": 1, "tried": [...], "v": 1}

The JSON sits on one line. `github.Bot.snapshot` reads receipts from the PR's own commits and rounds from the bot's
journal, and counts one round per head it answered. A receipt or round counts whoever wrote it: a forged one can only
park a PR sooner.
"""
from __future__ import annotations

import json
import re
from typing import Optional

from . import model

TRAILER = "Land-Fix-Receipt"
VERSION = 1
SUBJECT_FAILED_CHARS = 60
LINE = re.compile(rf"^{TRAILER}:\s*(.*)$", re.M)
SHA = re.compile(r"[0-9a-f]{40}")


def subject(receipt: model.FixReceipt) -> str:
    failed = ", ".join(receipt.failed)
    if len(failed) > SUBJECT_FAILED_CHARS:
        failed = failed[:SUBJECT_FAILED_CHARS - 3] + "..."
    return f"land: fix round {receipt.round} of {model.MAX_FIX_ROUNDS} ({receipt.cause}: {failed})"


def data(receipt: model.FixReceipt) -> dict:
    """The JSON object of a receipt, as a commit trailer and a `Round` journal entry both carry it."""
    return {"v": VERSION, "round": receipt.round, "cause": receipt.cause, "prior": receipt.prior, "failed": list(receipt.failed),
            "tried": list(receipt.tried), "answers": [list(pair) for pair in receipt.answers]}


def message(receipt: model.FixReceipt) -> str:
    """The commit message an older land wrote: a subject people can read, a blank line, then the one trailer line."""
    return f"{subject(receipt)}\n\n{TRAILER}: {json.dumps(data(receipt), sort_keys=True, ensure_ascii=False)}\n"


def _strings(value: object) -> Optional[tuple[str, ...]]:
    if isinstance(value, list) and all(isinstance(item, str) for item in value):
        return tuple(value)
    return None


def decode(text: str) -> Optional[model.FixReceipt]:
    """The receipt the trailer's JSON names, or None when it is not version 1 of the right shape."""
    try:
        return from_data(json.loads(text))
    except ValueError:
        return None


def from_data(data: object) -> Optional[model.FixReceipt]:
    if not isinstance(data, dict) or data.get("v") != VERSION:
        return None
    rnd, cause, prior = data.get("round"), data.get("cause"), data.get("prior")
    failed, tried = _strings(data.get("failed")), _strings(data.get("tried"))
    answers = data.get("answers", [])
    pairs_ok = isinstance(answers, list) and all(isinstance(p, list) and len(p) == 2 and all(isinstance(x, str) for x in p) for p in answers)
    if not (isinstance(rnd, int) and not isinstance(rnd, bool) and rnd >= 1 and cause in ("ci", "conflict", "review", "preview")
            and isinstance(prior, str) and SHA.fullmatch(prior) and failed is not None and tried is not None and pairs_ok):
        return None
    return model.FixReceipt(round=rnd, cause="ci" if cause == "preview" else cause, prior=prior, failed=failed, tried=tried,
                            answers=tuple((a, b) for a, b in answers))


def parse(commit: str, commit_message: str) -> Optional[model.PushedReceipt]:
    """None when the message has no TRAILER line. A trailer that is not version 1 JSON of the right shape still gives a
    PushedReceipt, with `receipt` None, because it was meant as a round."""
    match = LINE.search(commit_message or "")
    if not match:
        return None
    return model.PushedReceipt(commit, decode(match.group(1).strip()))


def is_receipt_for(commit_message: str, prior: str, round: int) -> bool:
    """Whether a local commit is already the receipt `PushFix` would write: same round, answering the same head. This
    is how a retried `next` pushes a receipt it committed before a lost push, instead of adding a second one."""
    found = parse("", commit_message)
    return bool(found and found.receipt and found.receipt.prior == prior and found.receipt.round == round)
