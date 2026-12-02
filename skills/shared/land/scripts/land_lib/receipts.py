"""The fix receipt's wire format: the message of an empty commit `next` adds on top of a fix round.

    land: fix round 1 of 2 (ci: test)

    Land-Fix-Receipt: {"answers": [], "cause": "ci", "failed": ["test"], "prior": "<sha>", "round": 1, "tried": [...], "v": 1}

The JSON sits on one line. `workspace.commit_receipt` writes it and `github.Bot.snapshot` reads it back from the PR's
own commits (the base's commits are never the PR's), so the count lives in the same history GitHub arbitrates pushes
with. A commit carrying the trailer counts whoever made it: a forged receipt can only park a PR sooner, and removing
one needs a force push, which nothing in land can make.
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


def message(receipt: model.FixReceipt) -> str:
    """The commit message: a subject people can read, a blank line, then the one trailer line, keys sorted."""
    data = {"v": VERSION, "round": receipt.round, "cause": receipt.cause, "prior": receipt.prior, "failed": list(receipt.failed),
            "tried": list(receipt.tried), "answers": [list(pair) for pair in receipt.answers]}
    return f"{subject(receipt)}\n\n{TRAILER}: {json.dumps(data, sort_keys=True, ensure_ascii=False)}\n"


def _strings(value: object) -> Optional[tuple[str, ...]]:
    if isinstance(value, list) and all(isinstance(item, str) for item in value):
        return tuple(value)
    return None


def decode(text: str) -> Optional[model.FixReceipt]:
    """The receipt the trailer's JSON names, or None when it is not version 1 of the right shape."""
    try:
        data = json.loads(text)
    except ValueError:
        return None
    if not isinstance(data, dict) or data.get("v") != VERSION:
        return None
    rnd, cause, prior = data.get("round"), data.get("cause"), data.get("prior")
    failed, tried = _strings(data.get("failed")), _strings(data.get("tried"))
    answers = data.get("answers", [])
    pairs_ok = isinstance(answers, list) and all(isinstance(p, list) and len(p) == 2 and all(isinstance(x, str) for x in p) for p in answers)
    if not (isinstance(rnd, int) and not isinstance(rnd, bool) and rnd >= 1 and cause in ("ci", "conflict", "review", "preview")
            and isinstance(prior, str) and SHA.fullmatch(prior) and failed is not None and tried is not None and pairs_ok):
        return None
    return model.FixReceipt(round=rnd, cause=cause, prior=prior, failed=failed, tried=tried,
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
