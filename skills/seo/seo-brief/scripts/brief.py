#!/usr/bin/env python3
# guard: spend-gate
"""A page's brief in .seo/pages/<slug>/: the data behind the decision, brief.md and serp.md, their completeness, and the
user's approval, which guard's gate takes only from the user."""
from __future__ import annotations

import argparse
import csv
import io
import shutil
import sys
from pathlib import Path

SEO_DATA = Path(__file__).resolve().parents[2] / "seo-data" / "scripts"
if not (SEO_DATA / "seodata").is_dir():
    sys.exit(f"seo-brief needs the seo-data skill installed beside it (looked in {SEO_DATA.parent})")
sys.path.insert(0, str(SEO_DATA))

from seodata import spend  # noqa: E402
from seodata.pages import PageFolder, gaps  # noqa: E402
from seodata.project import Project  # noqa: E402
from seodata.records import clean_url, latest_serp, norm, organic_pages  # noqa: E402

ASSETS = Path(__file__).resolve().parents[1] / "assets"
BRIEF_SECTIONS = ["Target", "Searcher", "Page type", "Promise", "Proof", "Title and description", "Sections", "Internal links",
                  "Open questions"]
SERP_SECTIONS = ["Results read", "Format", "Structure", "Proof seen", "Gaps", "AI answers", "Keep", "Make ours"]


def _csv(path):
    return list(csv.DictReader(io.StringIO(path.read_text()))) if path.is_file() else []


def cmd_new(args):
    project = Project.locate()
    page = PageFolder(project, args.slug)
    if args.action == "optimize" and not args.url:
        raise SystemExit("--action optimize needs --url, the page to optimize")
    if page.exists:
        if page.stage_at_least("approved"):
            raise SystemExit(f"page {args.slug} is past its brief; start a new slug for a new brief")
        page.save(keyword=norm(args.keyword), action=args.action, url=args.url)
        page.log(f"brief retargeted: {args.keyword} ({args.action})")
        print(f"updated {page.path}")
        return
    page.save(slug=args.slug, keyword=norm(args.keyword), action=args.action, url=args.url, stage="brief", history=[])
    for name in ("brief", "serp"):
        shutil.copyfile(ASSETS / f"{name}-template.md", page.root / f"{name}.md")
    page.log(f"brief started for {args.keyword} ({args.action})")
    print(f"created {page.root}: page.json, brief.md, serp.md to fill in")


def cmd_context(args):
    project = Project.locate()
    page = PageFolder(project, args.slug)
    keyword = page.data["keyword"]
    keywords = {r["keyword"]: r for r in _csv(project.root / "keywords" / "keywords.csv")}
    row = keywords.get(keyword)
    print(f"# {keyword}")
    if row:
        print("keyword data: " + ", ".join(f"{c}={row[c]}" for c in ("volume", "volume_source", "kd", "intent", "cluster_id",
                                                                       "serp_features", "gsc_position", "gsc_impressions") if row.get(c)))
        cluster = next((c for c in _csv(project.root / "keywords" / "clusters.csv") if c["cluster_id"] == row.get("cluster_id")), None)
        if cluster:
            print(f"cluster {cluster['cluster_id']}: {cluster['keywords']}; secondary: {cluster['secondary_keywords'] or 'none'}")
    else:
        print("keyword data: not in .seo/keywords/keywords.csv; run the keyword-research skill, or fetch this keyword with seo-data")
    ranking = []
    for _, record in reversed(project.records("gsc", "query_page")):
        for call in record["calls"]:
            ranking += [(int(r.get("impressions", 0)), int(r.get("clicks", 0)), r["keys"][1]) for r in call["response"].get("rows") or []
                        if norm(r["keys"][0]) == keyword]
        break
    for impressions, clicks, url in sorted(ranking, reverse=True):
        print(f"Search Console: {url} has {impressions} impressions and {clicks} clicks for it")
    targeted = [r["url"] for r in _csv(project.root / "inventory.csv") if norm(r.get("target_keyword") or "") == keyword]
    for url in targeted:
        print(f"inventory: {url} already targets it")
    if ranking or targeted:
        print("decision: an existing page already ranks for or targets this keyword; optimize it rather than create a competitor")
    else:
        print("decision: no page ranks for or targets it; create a new page")
    serp = latest_serp(project, keyword)
    if not serp:
        print(f"SERP: none saved; fetch it with `seo_data.py serp --keyword {keyword}`")
        return
    print(f"SERP features: {', '.join(sorted(set(serp.get('item_types') or []) - {'organic'})) or 'none'}")
    for item in sorted((i for i in serp.get("items") or [] if i.get("type") == "organic"), key=lambda i: i.get("rank_group") or 99)[:10]:
        print(f"{item.get('rank_group'):>2}. {clean_url(item.get('url') or '')}  {item.get('title', '')}")
    print(f"distinct top-10 pages: {len(organic_pages(serp))}")


def problems(page):
    data = page.data
    found = gaps(page.root / "brief.md", BRIEF_SECTIONS) + gaps(page.root / "serp.md", SERP_SECTIONS)
    if data.get("action") == "optimize" and not data.get("url"):
        found.append(f"{page.path}: an optimize brief names the page to optimize")
    return found


def latest_slug(project):
    found = sorted((project.root / "pages").glob("*/page.json"), key=lambda p: p.stat().st_mtime)
    if not found:
        raise SystemExit("no page in .seo/pages/; start one with `brief.py new`")
    return found[-1].parent.name


def cmd_check(args):
    project = Project.locate()
    page = PageFolder(project, args.slug or latest_slug(project))
    found = problems(page)
    for problem in found:
        print(problem)
    if found:
        raise SystemExit(1)
    print(f"{page.root}: brief.md and serp.md are complete")


def cmd_approve(args):
    page = PageFolder(Project.locate(), args.slug)
    found = problems(page)
    if found:
        raise SystemExit("the brief is not complete:\n" + "\n".join(found))
    data = page.data
    spend.require(0, "approve brief", f"{data['action']} a page for \"{data['keyword']}\" as .seo/pages/{args.slug}/brief.md describes",
                  ask=True)
    if not page.stage_at_least("approved"):
        page.advance("approved", "the user approved the brief")
    page.log("brief approved by the user")
    print(f"brief {args.slug} approved; the writer may start")


def parser():
    p = argparse.ArgumentParser(prog="brief.py", description=__doc__)
    sub = p.add_subparsers(dest="command", required=True)
    s = sub.add_parser("new", help="start a page folder with page.json and the brief and SERP templates")
    s.add_argument("slug")
    s.add_argument("--keyword", required=True)
    s.add_argument("--action", choices=["create", "optimize"], default="create")
    s.add_argument("--url", help="the page to optimize, or the URL a new page will have")
    s.set_defaults(func=cmd_new)
    for name, fn, text in (("context", cmd_context, "print the data behind the brief: keyword metrics, ranking pages, inventory, SERP"),
                           ("check", cmd_check, "fail while brief.md or serp.md misses a section or holds a placeholder; "
                                                "without a slug, the most recently updated page"),
                           ("approve", cmd_approve, "record the user's approval of the brief; guard asks the user first")):
        s = sub.add_parser(name, help=text)
        s.add_argument("slug", nargs="?" if name == "check" else None)
        s.set_defaults(func=fn)
    return p


def main(argv=None):
    args = parser().parse_args(argv)
    if spend.estimating() and args.command != "approve":
        spend.require(0, "nothing", f"{args.command} is free")
    args.func(args)
    return 0


if __name__ == "__main__":
    sys.exit(main())
