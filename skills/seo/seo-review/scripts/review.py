#!/usr/bin/env python3
"""An independent review of a page: the filled prompt for a fresh reviewer, the check that its report is complete, and the
repair-round limit, recorded in the page's page.json."""
from __future__ import annotations

import argparse
import re
import shutil
import sys
from pathlib import Path
from urllib.parse import urlsplit

SEO_DATA = Path(__file__).resolve().parents[2] / "seo-data" / "scripts"
if not (SEO_DATA / "seodata").is_dir():
    sys.exit(f"seo-review needs the seo-data skill installed beside it (looked in {SEO_DATA.parent})")
sys.path.insert(0, str(SEO_DATA))

from seodata.pages import PageFolder, changed_since_review, gaps, source_hashes  # noqa: E402
from seodata.project import Project, now_iso  # noqa: E402

SKILL = Path(__file__).resolve().parents[1]
TEMPLATE = SKILL / "assets" / "review-template.md"
PROMPT = SKILL / "references" / "editor-prompt.md"
SECTIONS = ["Verdict", "Scores", "Defects", "Parent comparison"]
VERDICT = re.compile(r"^Verdict:\s*(pass|fail)\b", re.I | re.M)
SCORE_ROW = re.compile(r"^\|\s*[^|]+\|\s*(\d+)\s*\|", re.M)
MAX_FAILED_REVIEWS = 3


def latest_slug(project):
    found = sorted((project.root / "pages").glob("*/page.json"), key=lambda p: p.stat().st_mtime)
    if not found:
        raise SystemExit("no page in .seo/pages/; pass --url to review a page without one")
    return found[-1].parent.name


def _review_file(project, slug, url):
    if slug:
        return PageFolder(project, slug).root / "review.md"
    name = re.sub(r"[^a-z0-9]+", "-", f"{urlsplit(url).netloc}{urlsplit(url).path}".lower()).strip("-")
    return project.root / "reviews" / f"{name}.md"


def parent_comparison(parent):
    if not parent:
        return 'It replaces and copies no page, so there is no parent: write "no parent" in that section.'
    return f"Compare it with {parent}, block by block, for anything the new page lost."


def cmd_prompt(args):
    project = Project.locate()
    page = PageFolder(project, args.slug) if args.slug else None
    data = page.data if page else {}
    url = args.url or data.get("preview_url") or data.get("url")
    if not url:
        raise SystemExit("no URL to review: pass --url, or mark the page written with its preview URL first")
    review = _review_file(project, args.slug, url)
    review.parent.mkdir(parents=True, exist_ok=True)
    if review.exists():
        rounds = len(list(review.parent.glob("review-*.md"))) + 1
        review.rename(review.with_name(f"review-{rounds}.md"))
    shutil.copyfile(TEMPLATE, review)
    if page:
        page.save(review_started={"at": now_iso(), "sources": source_hashes(data.get("sources") or [])})
    fills = {
        "<brief and serp files, or \"none: judge against the live results page\">":
            f"{page.root / 'brief.md'} and {page.root / 'serp.md'}" if page else "none: judge against the live results page",
        "<site.md path>": str(project.root / "site.md"),
        "<page url>": url,
        "<parent comparison>": parent_comparison(args.parent or (data.get("diff_gate") or {}).get("old")),
        "<language>": args.language or project.config.get("language_code", "en"),
        "<review file>": str(review),
        "<template path>": str(review),
    }
    prompt = PROMPT.read_text()
    for placeholder, value in fills.items():
        prompt = prompt.replace(placeholder, value)
    print(prompt)


def cmd_record(args):
    project = Project.locate()
    slug = None if args.file else (args.slug or latest_slug(project))
    path = Path(args.file) if args.file else PageFolder(project, slug).root / "review.md"
    found = gaps(path, SECTIONS, TEMPLATE)
    text = path.read_text() if path.is_file() else ""
    verdict = VERDICT.search(text)
    if path.is_file() and not verdict:
        found.append(f"{path}: no `Verdict: pass` or `Verdict: fail` line")
    scores = [int(s) for s in SCORE_ROW.findall(text.split("## Scores", 1)[-1].split("## Defects", 1)[0])]
    if path.is_file() and (len(scores) < 7 or any(not 1 <= s <= 10 for s in scores)):
        found.append(f"{path}: the Scores table needs all seven criteria scored 1 to 10")
    for problem in found:
        print(problem)
    if found:
        raise SystemExit(1)
    result = verdict.group(1).lower()
    if not slug:
        print(f"{path}: complete, verdict {result}")
        return
    page = PageFolder(project, slug)
    data = page.data
    read = (data.get("review_started") or {}).get("sources")
    if read is None:
        read = source_hashes(data.get("sources") or [])
    reviews = [*data.get("reviews", []), {"at": now_iso(), "verdict": result, "sources": read}]
    page.save(reviews=reviews)
    page.log(f"review {result}")
    if result == "pass":
        if not page.stage_at_least("reviewed"):
            page.advance("reviewed", "an independent review passed the page")
        print(f"{slug}: review passed")
        return
    failed = len([r for r in reviews if r["verdict"] == "fail"])
    if failed >= MAX_FAILED_REVIEWS:
        page.save(repairs_exhausted=True)
        page.log(f"repair loop over after {failed} failed reviews; the page stays unpublished")
        print(f"{slug}: {failed} reviews failed and the {MAX_FAILED_REVIEWS - 1} repair rounds are spent, so repairing stops here. "
              f"Do not publish and do not wait for the user: finish the run, and list each defect from {path} in the final "
              "output with the smallest fix it names, so the user can decide.")
        return
    print(f"{slug}: review failed ({failed} of {MAX_FAILED_REVIEWS - 1} repair rounds used); fix the defects locally and review again")


def cmd_passed(args):
    project = Project.locate()
    page = PageFolder(project, args.slug or latest_slug(project))
    data = page.data
    reviews = data.get("reviews") or []
    if data.get("repairs_exhausted") and (not reviews or reviews[-1]["verdict"] != "pass"):
        raise SystemExit(f"{page.slug}: the repair rounds are spent and the latest review did not pass; the page stays unpublished, "
                         "and its defects go in the final output")
    if not reviews or reviews[-1]["verdict"] != "pass":
        raise SystemExit(f"{page.slug}: the latest review did not pass; fix the defects and review again")
    changed = changed_since_review(data)
    if changed:
        raise SystemExit(f"{page.slug}: {', '.join(changed)} changed after the last review; review the page again")
    print(f"{page.slug}: the latest review passed and the page has not changed since")


def cmd_settled(args):
    """Exit 0 once the review loop has an outcome: a pass the source still matches, or spent repair rounds."""
    project = Project.locate()
    page = PageFolder(project, args.slug or latest_slug(project))
    data = page.data
    reviews = data.get("reviews") or []
    if data.get("repairs_exhausted") and (not reviews or reviews[-1]["verdict"] != "pass"):
        print(f"{page.slug}: settled without a pass: the repair rounds are spent, so the page stays unpublished and its defects "
              "go in the final output")
        return
    cmd_passed(args)


def parser():
    p = argparse.ArgumentParser(prog="review.py", description=__doc__)
    sub = p.add_subparsers(dest="command", required=True)
    s = sub.add_parser("prompt", help="print the filled prompt for a fresh reviewer and set up its report file")
    s.add_argument("slug", nargs="?")
    s.add_argument("--url", help="the live or preview URL; defaults to the page's preview, then its URL")
    s.add_argument("--parent", help="the page this one copied or replaced, or its previous version, to compare with")
    s.add_argument("--language")
    s.set_defaults(func=cmd_prompt)
    s = sub.add_parser("record", help="check the review report and record its verdict; without a slug, the most recent page")
    s.add_argument("slug", nargs="?")
    s.add_argument("--file", help="a review report outside a page folder")
    s.set_defaults(func=cmd_record)
    s = sub.add_parser("passed", help="fail unless the latest review passed and the page has not changed since")
    s.add_argument("slug", nargs="?")
    s.set_defaults(func=cmd_passed)
    s = sub.add_parser("settled", help="pass once the review loop has an outcome: a pass the page still matches, or spent repair rounds")
    s.add_argument("slug", nargs="?")
    s.set_defaults(func=cmd_settled)
    return p


def main(argv=None):
    args = parser().parse_args(argv)
    args.func(args)
    return 0


if __name__ == "__main__":
    sys.exit(main())
