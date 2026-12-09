"""PR-scoped screenshot intent. Vendored as-is by make-preview, with no land imports."""
from __future__ import annotations

import argparse
import base64
import binascii
import json
import re
from dataclasses import dataclass
from typing import Literal

MARKER = "<!-- land:preview-request v1 "
END = " -->"
MAX_SHOTS = 8
MAX_PATH = 1024
MAX_TEXT = 300
MAX_BLOCK = 8192
TARGET = re.compile(r"[a-z][a-z0-9-]{0,15}")
CONTROL = re.compile(r"[\x00-\x1f\x7f]")
UNSAFE_ESCAPE = re.compile(r"%(?:[01][0-9a-f]|7f|2e|2f|5c)", re.I)
SESSIONS = ("reviewer", "signed-out")
WIRE_NO_PREVIEW = "no_shot"  # v1's key, kept so an older vendored copy still decodes the block
ReviewSession = Literal["reviewer", "signed-out"]


@dataclass(frozen=True)
class Shot:
    path: str
    selector: str | None = None
    target: str | None = None  # a target named in .preview/app.json; None is its first target


@dataclass(frozen=True)
class Shots:
    first: Shot
    rest: tuple[Shot, ...] = ()


@dataclass(frozen=True)
class NoPreview:
    reason: str


@dataclass(frozen=True)
class PreviewRequest:
    evidence: Shots | NoPreview
    session: ReviewSession = "reviewer"


def page_path(text: str) -> str:
    if not (text.startswith("/") and not text.startswith("//") and len(text) <= MAX_PATH):
        raise ValueError(f"a shot path is a page of the preview starting with one /, such as /pricing: {text[:80]!r}")
    if "\\" in text or CONTROL.search(text) or UNSAFE_ESCAPE.search(text) or "/../" in text + "/" or "/./" in text + "/":
        raise ValueError(f"a shot path may not hold a backslash, a control character, a dot segment, or an encoded one: {text[:80]!r}")
    return text


def _text(text: str, what: str) -> str:
    if not text.strip() or len(text) > MAX_TEXT or CONTROL.search(text):
        raise ValueError(f"{what} is one line of at most {MAX_TEXT} characters")
    return text


def _shot(path: str, selector: str | None, target: str | None) -> Shot:
    if target is not None and not TARGET.fullmatch(target):
        raise ValueError(f"a target is a name from .preview/app.json, [a-z][a-z0-9-]{{0,15}}: {target[:40]!r}")
    return Shot(page_path(path), None if selector is None else _text(selector, "a selector"), target)


def _request(shots: list[Shot], no_preview: str | None, session: str) -> PreviewRequest:
    if session not in SESSIONS:
        raise ValueError(f"session is one of {', '.join(SESSIONS)}")
    if bool(shots) == (no_preview is not None):
        raise ValueError("a preview request names shots or a reason for none, not both")
    if len(shots) > MAX_SHOTS:
        raise ValueError(f"at most {MAX_SHOTS} shots")
    if no_preview is not None:
        request = PreviewRequest(NoPreview(_text(no_preview, "the --no-preview reason")), session)
    else:
        request = PreviewRequest(Shots(shots[0], tuple(shots[1:])), session)
    if len(_encode(request)) > MAX_BLOCK:
        raise ValueError(f"the request is longer than a description's block holds ({MAX_BLOCK} characters); name fewer or shorter shots")
    return request


def shots_of(request: PreviewRequest) -> tuple[Shot, ...]:
    return (request.evidence.first, *request.evidence.rest) if isinstance(request.evidence, Shots) else ()


def from_flags(shots: list[list[str]], no_preview: str | None, signed_out: bool) -> PreviewRequest | None:
    """The request `--shot PATH [SELECTOR]` (repeatable, PATH may be `<target>:/path`), `--no-preview REASON`, and
    `--preview-signed-out` ask for; None when none was given. Raises ValueError for anything else."""
    if not shots and no_preview is None:
        if signed_out:
            raise ValueError("--preview-signed-out needs --shot or --no-preview")
        return None
    parsed = []
    for args in shots:
        if len(args) not in (1, 2):
            raise ValueError("--shot takes a path and at most one CSS selector")
        target, path = (None, args[0])
        named = re.fullmatch(r"([^:/]+):(/.*)", args[0], re.S)
        if named:
            target, path = named.group(1), named.group(2)
        parsed.append(_shot(path, args[1] if len(args) == 2 else None, target))
    return _request(parsed, no_preview, "signed-out" if signed_out else "reviewer")


def _data(request: PreviewRequest) -> dict:
    if isinstance(request.evidence, NoPreview):
        evidence: dict = {WIRE_NO_PREVIEW: request.evidence.reason}
    else:
        evidence = {"shots": [{key: value for key, value in (("path", shot.path), ("selector", shot.selector),
                                                              ("target", shot.target)) if value is not None}
                              for shot in shots_of(request)]}
    return {"evidence": evidence, "session": request.session}


def _encode(request: PreviewRequest) -> str:
    text = json.dumps(_data(request), sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return base64.urlsafe_b64encode(text.encode()).decode().rstrip("=")


def _decode(data: object) -> PreviewRequest:
    if not (isinstance(data, dict) and set(data) == {"evidence", "session"} and isinstance(data["evidence"], dict)):
        raise ValueError("the preview request block is not a v1 request")
    evidence = data["evidence"]
    if set(evidence) == {WIRE_NO_PREVIEW} and isinstance(evidence[WIRE_NO_PREVIEW], str):
        return _request([], evidence[WIRE_NO_PREVIEW], data["session"])
    if set(evidence) != {"shots"} or not isinstance(evidence["shots"], list):
        raise ValueError("the preview request block is not a v1 request")
    shots = []
    for item in evidence["shots"]:
        if not (isinstance(item, dict) and "path" in item and set(item) <= {"path", "selector", "target"}
                and all(isinstance(value, str) for value in item.values())):
            raise ValueError("the preview request block holds a malformed shot")
        shots.append(_shot(item["path"], item.get("selector"), item.get("target")))
    return _request(shots, None, data["session"])


def from_body(body: str) -> PreviewRequest | None:
    """The request a description holds, or None when it holds no block. Raises ValueError for a malformed block, or for
    more than one: only a canonical encoding of a valid request decodes."""
    blocks = [line.strip() for line in (body or "").split("\n") if line.strip().startswith(MARKER.strip())]
    if not blocks:
        return None
    if len(blocks) > 1:
        raise ValueError("the description holds more than one preview request block")
    line = blocks[0]
    encoded = line[len(MARKER):-len(END)] if line.startswith(MARKER) and line.endswith(END) else ""
    if not (0 < len(encoded) <= MAX_BLOCK and re.fullmatch(r"[A-Za-z0-9_-]+", encoded)):
        raise ValueError("the preview request block is malformed")
    try:
        data = json.loads(base64.urlsafe_b64decode(encoded + "=" * (-len(encoded) % 4)).decode())
    except (binascii.Error, UnicodeDecodeError, ValueError):
        raise ValueError("the preview request block is malformed") from None
    request = _decode(data)
    if _encode(request) != encoded:
        raise ValueError("the preview request block is not in canonical form")
    return request


def block(request: PreviewRequest) -> str:
    return f"{MARKER}{_encode(request)}{END}"


def with_request(body: str, request: PreviewRequest | None) -> str:
    """`body` with its request block, and only that, replaced by `request`'s at the end; removed for None."""
    kept: list[str] = []
    for line in (body or "").split("\n"):
        if line.strip().startswith(MARKER.strip()):
            if kept and not kept[-1].strip():
                kept.pop()
            continue
        kept.append(line)
    text = "\n".join(kept).rstrip()
    if request is None:
        return text
    return f"{text}\n\n{block(request)}" if text else block(request)


def main(argv: list[str] | None = None) -> int:
    """Print the block for a pull request opened without land: append it as the description's last line."""
    parser = argparse.ArgumentParser(prog="preview_request.py", description=main.__doc__)
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--shot", action="append", nargs="+", default=[], metavar="PATH_OR_SELECTOR")
    group.add_argument("--no-preview", metavar="REASON")
    parser.add_argument("--preview-signed-out", action="store_true")
    args = parser.parse_args(argv)
    try:
        request = from_flags(args.shot, args.no_preview, args.preview_signed_out)
    except ValueError as e:
        parser.error(str(e))
    assert request is not None
    print(block(request))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
