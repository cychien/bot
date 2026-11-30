#!/usr/bin/env python3
"""The site's SEO profile in .seo/: site.md, the facts every SEO skill reads, and inventory.csv, every page the site has."""
from __future__ import annotations

import argparse
import csv
import gzip
import io
import re
import sys
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET
from pathlib import Path
from urllib.parse import urljoin, urlsplit

SEO_DATA = Path(__file__).resolve().parents[2] / "seo-data" / "scripts"
if not (SEO_DATA / "seodata").is_dir():
    sys.exit(f"seo-site needs the seo-data skill installed beside it (looked in {SEO_DATA.parent})")
sys.path.insert(0, str(SEO_DATA))

from seodata.project import Project, privacy  # noqa: E402
from seodata.records import clean_url  # noqa: E402
from seodata.pages import leftover_placeholders, template_placeholders  # noqa: E402

TEMPLATE = Path(__file__).resolve().parents[1] / "assets" / "site-template.md"
REQUIRED_SECTIONS = ["Business", "Product facts", "Voice", "Calls to action", "Stack and publishing", "House rules"]
COMMENT = re.compile(r"<!--.*?-->", re.S)
MANUAL_COLUMNS = ["target_keyword", "cluster_id", "page_type", "status", "last_edited", "notes"]
COLUMNS = ["url", "in_sitemap", "lastmod", "gsc_clicks", "gsc_impressions", "gsc_ctr_pct", "gsc_position", "top_query", *MANUAL_COLUMNS]
SITEMAP_LIMIT = 50
USER_AGENT = "Mozilla/5.0 (compatible; seo-site inventory)"
NS = "{http://www.sitemaps.org/schemas/sitemap/0.9}"


def fetch(url, timeout=30):
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        body = resp.read()
    return gzip.decompress(body) if url.endswith(".gz") or body[:2] == b"\x1f\x8b" else body


def sitemap_roots(site):
    origin = f"{urlsplit(site).scheme or 'https'}://{urlsplit(site).netloc or site}"
    try:
        robots = fetch(urljoin(origin, "/robots.txt")).decode(errors="replace")
        listed = [line.split(":", 1)[1].strip() for line in robots.splitlines() if line.lower().startswith("sitemap:")]
    except (urllib.error.URLError, OSError):
        listed = []
    return listed or [urljoin(origin, "/sitemap.xml")]


def sitemap_urls(site):
    """{page url: lastmod} from the site's sitemaps, following sitemap indexes; and the sitemaps that failed."""
    pages, failed, queue, seen = {}, [], sitemap_roots(site), set()
    while queue and len(seen) < SITEMAP_LIMIT:
        url = queue.pop(0)
        if url in seen:
            continue
        seen.add(url)
        try:
            root = ET.fromstring(fetch(url))
        except (urllib.error.URLError, OSError, ET.ParseError) as e:
            failed.append(f"{url}: {e}")
            continue
        if root.tag.endswith("sitemapindex"):
            queue += [loc.text.strip() for loc in root.iter(f"{NS}loc") if loc.text]
            continue
        for entry in root.iter(f"{NS}url"):
            loc, lastmod = entry.find(f"{NS}loc"), entry.find(f"{NS}lastmod")
            if loc is not None and loc.text:
                pages[clean_url(loc.text.strip())] = (lastmod.text or "").strip() if lastmod is not None else ""
    return pages, failed


def _latest(project, operation):
    found = project.records("gsc", operation)
    return found[-1][1] if found else None


def gsc_pages(project):
    """{page url: metrics} from the newest Search Console page record, its window, and each page's top query."""
    pages, window = {}, ""
    record = _latest(project, "page")
    if record:
        window = f"{record['meta']['start_date']}..{record['meta']['end_date']}"
        for call in record["calls"]:
            for row in call["response"].get("rows") or []:
                pages[clean_url(row["keys"][0])] = {
                    "gsc_clicks": int(row.get("clicks", 0)), "gsc_impressions": int(row.get("impressions", 0)),
                    "gsc_ctr_pct": round(float(row.get("ctr", 0)) * 100, 2), "gsc_position": round(float(row.get("position", 0)), 1)}
    top = {}
    record = _latest(project, "query_page")
    if record:
        for call in record["calls"]:
            for row in call["response"].get("rows") or []:
                query, page = row["keys"]
                key = (int(row.get("clicks", 0)), int(row.get("impressions", 0)))
                if key > top.get(clean_url(page), ((-1, -1), ""))[0]:
                    top[clean_url(page)] = (key, query)
    return pages, window, {page: query for page, (_, query) in top.items()}


def cmd_init(args):
    folder = Path(args.dir or ".").resolve()
    existing = folder / ".seo" / "config.json"
    created = not existing.is_file()
    project = Project.create(folder, args.site, args.location, args.language) if created else Project(existing.parent)
    site_md = project.root / "site.md"
    if site_md.exists():
        raise SystemExit(f"{site_md} already exists; edit it instead")
    site_md.write_text(TEMPLATE.read_text())
    print(f"{project.root} has {site_md.name} to fill in" + (f"; {privacy()}" if created else ""))


def cmd_inventory(args):
    project = Project.locate()
    path = project.root / "inventory.csv"
    kept = {r["url"]: r for r in csv.DictReader(io.StringIO(path.read_text()))} if path.is_file() else {}
    sitemap, failed = sitemap_urls(project.config["site"])
    gsc, window, top = gsc_pages(project)
    rows = []
    for url in sorted(set(sitemap) | set(gsc) | set(kept)):
        row = {"url": url, "in_sitemap": "yes" if url in sitemap else "no", "lastmod": sitemap.get(url, ""), "top_query": top.get(url, "")}
        row.update(gsc.get(url, {}))
        row.update({c: kept.get(url, {}).get(c, "") for c in MANUAL_COLUMNS})
        rows.append(row)
    rows.sort(key=lambda r: (-(r.get("gsc_clicks") or 0), -(r.get("gsc_impressions") or 0), r["url"]))
    out = io.StringIO()
    writer = csv.DictWriter(out, COLUMNS, lineterminator="\n", restval="")
    writer.writeheader()
    writer.writerows(rows)
    path.write_text(out.getvalue())
    missing = sum(1 for r in rows if r["in_sitemap"] == "no" and r.get("gsc_impressions"))
    print(f"wrote {path}: {len(rows)} pages, {len(sitemap)} in the sitemap, {len(gsc)} with Search Console data"
          + (f" ({window})" if window else " (none fetched: run seo_data.py gsc --dimensions page first)")
          + (f"; {missing} pages with impressions are missing from the sitemap" if missing else ""))
    for failure in failed:
        print(f"sitemap failed: {failure}", file=sys.stderr)


def problems(site_md):
    if not site_md.is_file():
        return [f"{site_md}: missing; create it with `seo_site.py init` or copy the template"]
    text = COMMENT.sub("", site_md.read_text())
    found = [f"{site_md}: section `## {s}` is missing" for s in REQUIRED_SECTIONS if not re.search(rf"^## {re.escape(s)}\s*$", text, re.M)]
    placeholders = template_placeholders(TEMPLATE)
    for line_no, line in enumerate(text.splitlines(), 1):
        for placeholder in leftover_placeholders(line, placeholders):
            found.append(f"{site_md}: line {line_no} still holds the placeholder {placeholder}; fill it from the project, the site, or the user")
    return found


def cmd_check(args):
    project = Project.locate()
    found = problems(project.root / "site.md")
    for problem in found:
        print(problem)
    if found:
        raise SystemExit(1)
    print(f"{project.root / 'site.md'}: complete")


def parser():
    p = argparse.ArgumentParser(prog="seo_site.py", description=__doc__)
    sub = p.add_subparsers(dest="command", required=True)
    s = sub.add_parser("init", help="create .seo/ with config.json and a site.md to fill in")
    s.add_argument("--site", required=True)
    s.add_argument("--location", type=int, default=2158, help="Google location code (2158 Taiwan)")
    s.add_argument("--language", default="zh-TW")
    s.add_argument("--dir")
    s.set_defaults(func=cmd_init)
    s = sub.add_parser("inventory", help="rebuild inventory.csv from the sitemap and the newest Search Console page data")
    s.set_defaults(func=cmd_inventory)
    s = sub.add_parser("check", help="fail while site.md misses a section or still holds a placeholder")
    s.set_defaults(func=cmd_check)
    return p


def main(argv=None):
    args = parser().parse_args(argv)
    args.func(args)
    return 0


if __name__ == "__main__":
    sys.exit(main())
