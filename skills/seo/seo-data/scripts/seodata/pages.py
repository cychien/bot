"""A page's folder in .seo/pages/<slug>/: page.json carries its keyword, target URL, stage, and history, so any SEO skill
can pick the page up where the last one left it."""
from __future__ import annotations

import datetime as dt
import hashlib
import json
import re
from pathlib import Path

from .project import now_iso

# "pr-opened": the page's pull request waits behind the land skill's gate, in a repository that ran land's setup.
STAGES = ["brief", "approved", "written", "checked", "reviewed", "pr-opened", "published"]
SLUG = re.compile(r"^[a-z0-9]+(-[a-z0-9]+)*$")
PLACEHOLDER = re.compile(r"<[^<>\n]*[A-Za-z][^<>\n]*>")
COMMENT = re.compile(r"<!--.*?-->", re.S)
CODE_SPAN = re.compile(r"`[^`\n]*`")


class PageFolder:
    def __init__(self, project, slug):
        if not SLUG.match(slug):
            raise SystemExit(f"page slug {slug!r} must be lowercase ASCII words joined by dashes")
        self.project, self.slug = project, slug
        self.root = project.root / "pages" / slug

    @property
    def path(self):
        return self.root / "page.json"

    @property
    def exists(self):
        return self.path.is_file()

    @property
    def data(self):
        if not self.exists:
            raise SystemExit(f"no page {self.slug}: start one with the seo-brief skill (`brief.py new {self.slug} --keyword ...`)")
        return json.loads(self.path.read_text())

    def save(self, **fields):
        data = {**(json.loads(self.path.read_text()) if self.exists else {}), **fields}
        self.root.mkdir(parents=True, exist_ok=True)
        self.path.write_text(json.dumps(data, ensure_ascii=False, indent=1) + "\n")
        return data

    def stage_at_least(self, stage):
        return STAGES.index(self.data.get("stage", "brief")) >= STAGES.index(stage)

    def advance(self, stage, note):
        data = self.data
        history = [*data.get("history", []), {"at": now_iso(), "stage": stage, "note": note}]
        return self.save(stage=stage, history=history)

    def log(self, line):
        with (self.root / "log.md").open("a") as f:
            f.write(f"- {now_iso()} {line}\n")


def source_hashes(sources):
    """{source path: sha256 of its bytes, or None for a missing file}, as a review records what it read."""
    return {s: hashlib.sha256(Path(s).read_bytes()).hexdigest() if Path(s).is_file() else None for s in sources}


def changed_since_review(data):
    """The page's sources whose bytes differ from what its latest review read, so a branch switch or a merge that
    leaves a file's bytes alone keeps the review. A review recorded before hashes falls back to modification times."""
    reviews = data.get("reviews") or []
    if not reviews:
        return []
    sources = data.get("sources") or []
    read = reviews[-1].get("sources")
    if read is None:
        # Review times are whole seconds, so a file saved within the review's second is not newer than it.
        reviewed = dt.datetime.fromisoformat(reviews[-1]["at"]).timestamp() + 1
        return [s for s in sources if Path(s).exists() and Path(s).stat().st_mtime > reviewed]
    now = source_hashes(sources)
    return [s for s in sources if read.get(s) != now[s]] + [s for s in read if s not in now]


def template_placeholders(template):
    """The placeholders a template asks to fill, such as `<keyword>`: only these count as unfilled, so a filled page may
    quote HTML such as `<table>` or a component such as `<Shot>`."""
    return set(PLACEHOLDER.findall(COMMENT.sub("", Path(template).read_text())))


def leftover_placeholders(line, placeholders):
    return [p for p in PLACEHOLDER.findall(CODE_SPAN.sub("", line)) if p in placeholders]


def gaps(path, sections, template):
    """What keeps a filled template from being complete: missing sections and the template's own placeholders left in."""
    if not path.is_file():
        return [f"{path}: missing"]
    text = COMMENT.sub("", path.read_text())
    placeholders = template_placeholders(template)
    found = [f"{path}: section `## {s}` is missing" for s in sections if not re.search(rf"^## {re.escape(s)}\s*$", text, re.M)]
    for number, line in enumerate(text.splitlines(), 1):
        found += [f"{path}: line {number} still holds the placeholder {p}" for p in leftover_placeholders(line, placeholders)]
    return found

