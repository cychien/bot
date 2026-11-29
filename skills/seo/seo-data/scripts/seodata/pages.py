"""A page's folder in .seo/pages/<slug>/: page.json carries its keyword, target URL, stage, and history, so any SEO skill
can pick the page up where the last one left it."""
from __future__ import annotations

import json
import re
from pathlib import Path

from .project import now_iso

STAGES = ["brief", "approved", "written", "checked", "reviewed", "published"]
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

