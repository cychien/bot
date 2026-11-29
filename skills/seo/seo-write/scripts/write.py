#!/usr/bin/env python3
"""Writing a page from its approved brief: the readiness gate, the diff gate that catches elements a rewrite or a copy
dropped, a list of claims to source, and the record of what was written where."""
from __future__ import annotations

import argparse
import re
import subprocess
import sys
import urllib.request
from collections import Counter
from pathlib import Path

SEO_DATA = Path(__file__).resolve().parents[2] / "seo-data" / "scripts"
if not (SEO_DATA / "seodata").is_dir():
    sys.exit(f"seo-write needs the seo-data skill installed beside it (looked in {SEO_DATA.parent})")
sys.path.insert(0, str(SEO_DATA))

from seodata.pages import PageFolder, gaps  # noqa: E402
from seodata.project import Project, now_iso  # noqa: E402

BRIEF_SECTIONS = ["Target", "Searcher", "Page type", "Promise", "Proof", "Title and description", "Sections", "Internal links",
                  "Open questions"]
SERP_SECTIONS = ["Results read", "Format", "Structure", "Proof seen", "Gaps", "AI answers", "Keep", "Make ours"]
OUTLINE_SECTIONS = ["Sections", "Images", "Links"]
BRIEF_ASSETS = Path(__file__).resolve().parents[2] / "seo-brief" / "assets"
OUTLINE_TEMPLATE = Path(__file__).resolve().parents[1] / "assets" / "outline-template.md"
COMPONENT = re.compile(r"<([A-Z][A-Za-z0-9.]*)\b")
HTML_ELEMENT = re.compile(r"<(form|iframe|video|audio|table|details|button|select)\b", re.I)
MD_TABLE = re.compile(r"^\s*\|.*\|\s*\n\s*\|\s*:?-{3,}", re.M)
IMAGE = re.compile(r"!\[[^\]]*\]\(([^)\s]+)|<img\b[^>]*\bsrc=[\"']([^\"']+)", re.I)
LINK = re.compile(r"(?<!!)\[[^\]]*\]\(([^)\s]+)\)|<a\b[^>]*\bhref=[\"']([^\"']+)", re.I)
CLAIM = re.compile(r"\d|%|\$|NT\$|元|tested|guarantee|proven|實測|測試過|保證|證實|第一|最", re.I)
CODE_FENCE = re.compile(r"^```.*?^```", re.M | re.S)


def latest_slug(project):
    found = sorted((project.root / "pages").glob("*/page.json"), key=lambda p: p.stat().st_mtime)
    if not found:
        raise SystemExit("no page in .seo/pages/; brief one with the seo-brief skill first")
    return found[-1].parent.name


def read_source(spec):
    """Text of a file, a URL, or git:<rev>:<path>."""
    if spec.startswith("git:"):
        _, rev, path = spec.split(":", 2)
        return subprocess.run(["git", "show", f"{rev}:{path}"], capture_output=True, text=True, check=True).stdout
    if spec.startswith(("http://", "https://")):
        req = urllib.request.Request(spec, headers={"User-Agent": "Mozilla/5.0 (compatible; seo-write diff gate)"})
        with urllib.request.urlopen(req, timeout=30) as resp:
            return resp.read().decode(resp.headers.get_content_charset() or "utf-8", errors="replace")
    return Path(spec).read_text()


def elements(text):
    """What a page holds beyond its prose: components, interactive and embedded elements, tables, images, and links."""
    found = Counter()
    for name in COMPONENT.findall(text):
        found[f"component <{name}>"] += 1
    for name in HTML_ELEMENT.findall(text):
        found[f"element <{name.lower()}>"] += 1
    found["markdown table"] += len(MD_TABLE.findall(text))
    for groups in IMAGE.findall(text):
        found[f"image {next(g for g in groups if g)}"] += 1
    for groups in LINK.findall(text):
        target = next(g for g in groups if g)
        if not target.startswith(("#", "mailto:", "tel:")):
            found[f"link {target.split('#')[0]}"] += 1
    return +found


def cmd_ready(args):
    project = Project.locate()
    page = PageFolder(project, args.slug or latest_slug(project))
    found = gaps(page.root / "brief.md", BRIEF_SECTIONS, BRIEF_ASSETS / "brief-template.md") + gaps(page.root / "serp.md", SERP_SECTIONS, BRIEF_ASSETS / "serp-template.md")
    if not page.stage_at_least("approved"):
        found.append(f"{page.path}: the brief is not final; finish it with the seo-brief skill first")
    for problem in found:
        print(problem)
    if found:
        raise SystemExit(1)
    print(f"{page.slug}: brief final; write from {page.root / 'brief.md'}")


def cmd_outline(args):
    project = Project.locate()
    page = PageFolder(project, args.slug or latest_slug(project))
    found = gaps(page.root / "outline.md", OUTLINE_SECTIONS, OUTLINE_TEMPLATE)
    for problem in found:
        print(problem)
    if found:
        raise SystemExit(1)
    print(f"{page.root / 'outline.md'}: complete")


def cmd_diff_gate(args):
    project = Project.locate()
    page = PageFolder(project, args.slug)
    old, new = elements(read_source(args.old)), elements(read_source(args.new))
    lost = [f"{name}: {count} before, {new.get(name, 0)} now" for name, count in sorted(old.items()) if new.get(name, 0) < count]
    page.save(diff_gate={"at": now_iso(), "old": args.old, "new": args.new, "lost": lost})
    if lost:
        print(f"{len(lost)} elements of {args.old} are missing from {args.new}:")
        for line in lost:
            print(f"  {line}")
        raise SystemExit(1)
    print(f"nothing of {args.old} is missing from {args.new} ({sum(old.values())} elements compared)")


def cmd_claims(args):
    text = CODE_FENCE.sub("", Path(args.file).read_text())
    count = 0
    for number, line in enumerate(text.splitlines(), 1):
        prose = re.sub(r"<[^>]+>|\]\([^)]*\)|https?://\S+", "", line).strip()
        if prose and not prose.startswith(("import ", "export ", "---")) and CLAIM.search(prose):
            count += 1
            print(f"{args.file}:{number}: {prose[:200]}")
    print(f"{count} lines state a number, price, superlative, or test; each needs a source in .seo/site.md or on the page")


def cmd_mark(args):
    project = Project.locate()
    page = PageFolder(project, args.slug)
    missing = [s for s in args.source if not Path(s).exists()]
    if missing:
        raise SystemExit(f"no such source file: {', '.join(missing)}")
    if not page.stage_at_least("approved"):
        raise SystemExit(f"{page.slug}: the brief is not final yet")
    page.save(sources=args.source, preview_url=args.preview)
    if not page.stage_at_least("written"):
        page.advance("written", f"written in {', '.join(args.source)}")
    page.log(f"written: {', '.join(args.source)}; preview {args.preview}")
    print(f"{page.slug}: written, preview at {args.preview}")


def parser():
    p = argparse.ArgumentParser(prog="write.py", description=__doc__)
    sub = p.add_subparsers(dest="command", required=True)
    for name, fn, text in (("ready", cmd_ready, "fail unless the page's brief is complete and final"),
                           ("outline", cmd_outline, "fail while outline.md misses a section or holds a placeholder")):
        s = sub.add_parser(name, help=f"{text}; without a slug, the most recently updated page")
        s.add_argument("slug", nargs="?")
        s.set_defaults(func=fn)
    s = sub.add_parser("diff-gate", help="list elements of the old version or model page that the new source lost")
    s.add_argument("slug")
    s.add_argument("--old", required=True, help="a file, a URL, or git:<rev>:<path>")
    s.add_argument("--new", required=True, help="the new source file")
    s.set_defaults(func=cmd_diff_gate)
    s = sub.add_parser("claims", help="list lines that state a number, price, superlative, or test")
    s.add_argument("file")
    s.set_defaults(func=cmd_claims)
    s = sub.add_parser("mark", help="record the page as written: its source files and preview URL")
    s.add_argument("slug")
    s.add_argument("--source", action="append", required=True)
    s.add_argument("--preview", required=True)
    s.set_defaults(func=cmd_mark)
    return p


def main(argv=None):
    args = parser().parse_args(argv)
    args.func(args)
    return 0


if __name__ == "__main__":
    sys.exit(main())
