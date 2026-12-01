"""What setup must know about a repository's GitHub Actions workflows, read without a YAML library.

The reader takes the YAML that workflows are written in: block mappings and sequences, flow `[...]` and `{...}`, quoted
and plain scalars, block scalars (`|`, `>`), and comments. Anchors, aliases, tags, and documents after the first are
refused, never guessed at: setup trusts `land/policy` only after it has read every workflow, so a file it cannot read
stops setup instead of slipping past it.
"""
from __future__ import annotations

import dataclasses
import json
import re
from typing import Optional


DEFAULT_PR_TYPES = ("opened", "synchronize", "reopened")
PR_EVENTS = ("pull_request", "pull_request_target")


class YamlError(ValueError):
    pass


def _strip_comment(text: str) -> str:
    quote = None
    for i, ch in enumerate(text):
        if quote:
            if ch == quote:
                quote = None
        elif ch in "'\"" and (i == 0 or text[i - 1] in " :[{,-"):
            quote = ch
        elif ch == "#" and (i == 0 or text[i - 1] in " \t"):
            return text[:i].rstrip()
    return text.rstrip()


def _scalar(text: str):
    text = text.strip()
    if text[:1] in ("&", "*", "!"):
        raise YamlError(f"anchors, aliases, and tags are not supported: {text[:40]!r}")
    if text.startswith('"'):
        try:
            return json.loads(text)
        except ValueError:
            raise YamlError(f"bad double-quoted string: {text[:40]!r}") from None
    if text.startswith("'"):
        if not text.endswith("'") or len(text) < 2:
            raise YamlError(f"bad single-quoted string: {text[:40]!r}")
        return text[1:-1].replace("''", "'")
    if text in ("", "~", "null", "Null", "NULL"):
        return None
    return text


class _Flow:
    def __init__(self, text: str):
        self.text, self.i = text, 0

    def parse(self):
        value = self.value()
        self.space()
        if self.i != len(self.text):
            raise YamlError(f"unexpected text after a flow value: {self.text[self.i:][:40]!r}")
        return value

    def space(self):
        while self.i < len(self.text) and self.text[self.i] in " \t\n":
            self.i += 1

    def value(self):
        self.space()
        ch = self.text[self.i:self.i + 1]
        if ch == "[":
            return self.collection("]", list)
        if ch == "{":
            return self.collection("}", dict)
        if ch in ("'", '"'):
            end = self.i + 1
            while end < len(self.text):
                if self.text[end] == ch and not (ch == '"' and self.text[end - 1] == "\\"):
                    if ch == "'" and self.text[end + 1:end + 2] == "'":
                        end += 2
                        continue
                    break
                end += 1
            token, self.i = self.text[self.i:end + 1], end + 1
            return _scalar(token)
        start = self.i
        while self.i < len(self.text) and self.text[self.i] not in ",]}" and not self.text.startswith(": ", self.i):
            self.i += 1
        return _scalar(self.text[start:self.i])

    def collection(self, close: str, kind):
        self.i += 1
        out = kind()
        while True:
            self.space()
            if self.text[self.i:self.i + 1] == close:
                self.i += 1
                return out
            item = self.value()
            if kind is dict:
                self.space()
                if self.text[self.i:self.i + 1] != ":":
                    raise YamlError(f"flow mapping entry without a colon near {self.text[self.i:][:40]!r}")
                self.i += 1
                out[item] = self.value()
            else:
                out.append(item)
            self.space()
            if self.text[self.i:self.i + 1] == ",":
                self.i += 1
            elif self.text[self.i:self.i + 1] != close:
                raise YamlError(f"expected , or {close} near {self.text[self.i:][:40]!r}")


class _Block:
    def __init__(self, text: str):
        self.lines = text.replace("\t", "    ").split("\n")
        self.i = 0
        self.started = False

    def peek(self) -> Optional[tuple[int, str]]:
        while self.i < len(self.lines):
            content = _strip_comment(self.lines[self.i])
            marker = content.strip() in ("---", "...") or content.startswith("--- ")
            if marker and self.started:
                raise YamlError("only one YAML document per workflow is supported")
            if content.strip() and not marker:
                self.started = True
                return len(content) - len(content.lstrip(" ")), content.strip()
            self.i += 1
        return None

    def document(self):
        value = self.node(0)
        if self.peek() is not None:
            raise YamlError(f"line {self.i + 1}: unexpected indentation")
        return value

    def node(self, indent: int):
        found = self.peek()
        if found is None or found[0] < indent:
            return None
        at, content = found
        return self.sequence(at) if content == "-" or content.startswith("- ") else self.mapping(at)

    def key(self, content: str) -> tuple[str, str]:
        if content[:1] in ("'", '"'):
            flow = _Flow(content)
            key = flow.value()
            rest = content[flow.i:]
            if not rest.startswith(":"):
                raise YamlError(f"line {self.i + 1}: expected a colon after the key")
            return str(key), rest[1:].strip()
        match = re.match(r"([^:#]+?)\s*:(?:\s+(.*)|$)", content)
        if not match:
            raise YamlError(f"line {self.i + 1}: expected `key: value`, got {content[:40]!r}")
        return match.group(1), (match.group(2) or "").strip()

    def mapping(self, indent: int) -> dict:
        out: dict = {}
        while (found := self.peek()) is not None and found[0] == indent and not (found[1] == "-" or found[1].startswith("- ")):
            key, rest = self.key(found[1])
            self.i += 1
            out[key] = self.value(rest, indent)
        found = self.peek()
        if found is not None and found[0] > indent:
            raise YamlError(f"line {self.i + 1}: unexpected indentation")
        return out

    def sequence(self, indent: int) -> list:
        out = []
        while (found := self.peek()) is not None and found[0] == indent and (found[1] == "-" or found[1].startswith("- ")):
            rest = found[1][1:].lstrip(" ")
            if not rest:
                self.i += 1
                out.append(self.node(indent + 1))
                continue
            inner = indent + len(found[1]) - len(rest)
            if rest[:1] not in ("[", "{", "'", '"') and re.match(r"[^:#]+?\s*:(\s|$)", rest):
                self.lines[self.i] = " " * inner + rest
                out.append(self.mapping(inner))
            else:
                self.i += 1
                out.append(self.value(rest, indent))
        return out

    def value(self, rest: str, indent: int):
        if not rest:
            found = self.peek()
            if found is not None and (found[0] > indent or (found[0] == indent and (found[1] == "-" or found[1].startswith("- ")))):
                return self.node(found[0])
            return None
        if rest[0] in ("&", "*", "!"):
            raise YamlError(f"anchors, aliases, and tags are not supported: {rest[:40]!r}")
        if rest[0] in ("|", ">") and re.fullmatch(r"[|>](?:[+-]?[1-9]?|[1-9][+-])", rest):
            return self.literal(indent, folded=rest[0] == ">", chomp=next((c for c in rest[1:] if c in "+-"), ""))
        if rest[0] in ("[", "{"):
            text = rest
            while True:
                try:
                    return _Flow(text).parse()
                except (YamlError, IndexError):
                    if self.i >= len(self.lines):
                        raise YamlError("unterminated flow collection") from None
                    text += " " + _strip_comment(self.lines[self.i]).strip()
                    self.i += 1
        parts = [rest]
        while (found := self.peek()) is not None and found[0] > indent and rest[:1] not in ("'", '"'):
            parts.append(found[1])
            self.i += 1
        return _scalar(" ".join(parts))

    def literal(self, indent: int, folded: bool, chomp: str) -> str:
        body = []
        while self.i < len(self.lines):
            raw = self.lines[self.i]
            if raw.strip() and len(raw) - len(raw.lstrip(" ")) <= indent:
                break
            body.append(raw)
            self.i += 1
        trailing = 0
        while body and not body[-1].strip():
            body.pop()
            trailing += 1
        margin = min((len(line) - len(line.lstrip(" ")) for line in body if line.strip()), default=0)
        lines = [line[margin:] for line in body]
        text = " ".join(lines) if folded else "\n".join(lines)
        if chomp == "-" or not lines:
            return text
        return text + "\n" * (1 + trailing if chomp == "+" else 1)


def load(text: str):
    """The document a workflow's YAML holds, as dicts, lists, and strings (every scalar stays a string or None)."""
    return _Block(text).document()


@dataclasses.dataclass(frozen=True)
class Job:
    id: str
    name: Optional[str]
    matrix: bool
    permissions: object  # the job's own `permissions:`, or None


@dataclasses.dataclass(frozen=True)
class Workflow:
    path: str
    triggers: dict        # event -> its filters, {} when it has none
    permissions: object   # the top-level `permissions:`, or None
    jobs: tuple[Job, ...]


def parse(path: str, text: str) -> Workflow:
    doc = load(text)
    if not isinstance(doc, dict):
        raise YamlError("a workflow is a mapping")
    on = doc.get("on")
    if isinstance(on, str):
        triggers = {on: {}}
    elif isinstance(on, list):
        triggers = {str(event): {} for event in on}
    elif isinstance(on, dict):
        triggers = {str(event): (filters if isinstance(filters, dict) else {}) for event, filters in on.items()}
    else:
        raise YamlError("a workflow needs `on:`")
    jobs = []
    for job_id, job in (doc.get("jobs") or {}).items():
        job = job if isinstance(job, dict) else {}
        strategy = job.get("strategy")
        jobs.append(Job(id=str(job_id), name=job.get("name"), matrix=isinstance(strategy, dict) and "matrix" in strategy,
                        permissions=job.get("permissions")))
    return Workflow(path=path, triggers=triggers, permissions=doc.get("permissions"), jobs=tuple(jobs))


def check_name(job: Job) -> Optional[str]:
    """The check name the job reports, or None when an expression decides it."""
    name = job.name if job.name is not None else job.id
    return None if "${{" in name else name


def produces(job: Job, check: str) -> bool:
    name = check_name(job)
    return name is not None and (check == name or (job.matrix and check.startswith(name + " (")))


def _filter_regex(pattern: str) -> str:
    out, i = [], 0
    while i < len(pattern):
        ch = pattern[i]
        if pattern.startswith("**", i):
            out.append(".*")
            i += 2
            continue
        if ch == "*":
            out.append("[^/]*")
        elif ch in "?+" and out:
            out.append(ch)
        elif ch == "[":
            end = pattern.find("]", i + 1)
            if end < 0:
                raise YamlError(f"unclosed [ in filter pattern {pattern!r}")
            out.append("[" + pattern[i + 1:end].replace("\\", "\\\\") + "]")
            i = end + 1
            continue
        elif ch == "\\" and i + 1 < len(pattern):
            out.append(re.escape(pattern[i + 1]))
            i += 2
            continue
        else:
            out.append(re.escape(ch))
        i += 1
    return "".join(out)


def filter_matches(name: str, pattern: str) -> bool:
    """GitHub's filter pattern syntax for branches and tags: `*` stays inside one folder, `**` crosses folders, `?` and `+`
    make the preceding character optional or repeated, `[...]` is a character class, and a backslash escapes."""
    return re.fullmatch(_filter_regex(pattern), name) is not None


def _branch_matches(branch: str, patterns: list) -> bool:
    hit = False
    for pattern in patterns:
        pattern = str(pattern)
        if pattern.startswith("!"):
            hit = hit and not filter_matches(branch, pattern[1:])
        elif filter_matches(branch, pattern):
            hit = True
    return hit


def skips_prs(workflow: Workflow, default_branch: str) -> Optional[str]:
    """None when the workflow runs on every new head of every PR into the default branch; else why it may not. A
    required check that a workflow skips stays pending, which blocks the PR forever."""
    reasons = []
    for event in PR_EVENTS:
        if event not in workflow.triggers:
            continue
        filters = workflow.triggers[event]
        why = []
        for key in ("paths", "paths-ignore"):
            if key in filters:
                why.append(f"a `{key}` filter")
        branches, ignored = filters.get("branches"), filters.get("branches-ignore")
        if isinstance(branches, list) and not _branch_matches(default_branch, branches):
            why.append(f"a `branches` filter that leaves out {default_branch}")
        if isinstance(ignored, list) and _branch_matches(default_branch, ignored):
            why.append(f"a `branches-ignore` filter that leaves out {default_branch}")
        types = filters.get("types")
        if isinstance(types, list) and not {"opened", "synchronize"} <= set(map(str, types)):
            why.append("a `types` filter without opened and synchronize")
        if not why:
            return None
        reasons.append(f"its {event} trigger has {' and '.join(why)}")
    return "; ".join(reasons) or "it does not run on pull requests"


def effective_permissions(workflow: Workflow, job: Job) -> object:
    """What the job's GITHUB_TOKEN gets when the workflow says; None means the repository's default."""
    return job.permissions if job.permissions is not None else workflow.permissions


def grants_write(permissions: object, scope: str) -> bool:
    if isinstance(permissions, str):
        return permissions == "write-all"
    return isinstance(permissions, dict) and permissions.get(scope) == "write"
