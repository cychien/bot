#!/usr/bin/env python3
"""Check what Google receives for a page: the raw HTML a crawler gets without JavaScript, its tags, its place in the
sitemap and the site's links, and its index status. Every finding quotes its evidence; any FAIL exits 1."""
from __future__ import annotations

import argparse
import csv
import datetime as dt
import io
import json
import re
import sys
import urllib.error
import urllib.request
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import urljoin, urlsplit

HERE = Path(__file__).resolve()
for sibling in ("seo-data", "seo-site"):
    scripts = HERE.parents[2] / sibling / "scripts"
    if not scripts.is_dir():
        sys.exit(f"seo-tech-check needs the {sibling} skill installed beside it (looked in {scripts.parent})")
    sys.path.insert(0, str(scripts))

from seo_site import sitemap_urls  # noqa: E402
from seodata.project import Project  # noqa: E402
from seodata.records import clean_url, norm  # noqa: E402

GOOGLEBOT = "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)"
CJK = re.compile(r"[぀-ヿ㐀-鿿豈-﫿가-힯＀-￯]")
TITLE_UNITS = 60
DESCRIPTION_UNITS = 160
MIN_TEXT_CHARS = 200
MIN_INBOUND = 5
INBOUND_PAGE_LIMIT = 200
SKIPPED_TEXT = {"head", "title", "script", "style", "noscript", "template", "svg"}


def units(text):
    """Display width the way SERP truncation counts it: a CJK character takes about two Latin ones."""
    return sum(2 if CJK.match(c) else 1 for c in text)


class Page(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.title, self.lang, self.description, self.robots, self.canonical, self.og_image = None, None, None, "", None, None
        self.hreflang, self.h1, self.images, self.links, self.json_ld, self.text = {}, [], [], [], [], []
        self._stack, self._capture, self._buffer, self._link = [], None, [], None

    def handle_starttag(self, tag, attrs):
        a = {k: v or "" for k, v in attrs}
        self._stack.append(tag)
        rel = a.get("rel", "").lower().split()
        if tag == "html":
            self.lang = a.get("lang")
        elif tag == "meta" and a.get("name", "").lower() == "description":
            self.description = a.get("content", "")
        elif tag == "meta" and a.get("name", "").lower() in ("robots", "googlebot"):
            self.robots += " " + a.get("content", "").lower()
        elif tag == "meta" and a.get("property", "").lower() == "og:image":
            self.og_image = a.get("content", "")
        elif tag == "link" and "canonical" in rel:
            self.canonical = a.get("href")
        elif tag == "link" and "alternate" in rel and a.get("hreflang"):
            self.hreflang[a["hreflang"].lower()] = a.get("href", "")
        elif tag == "img":
            self.images.append(a)
        elif tag == "a" and a.get("href"):
            self.links.append({"href": a["href"], "rel": a.get("rel", ""), "text": ""})
            self._link = len(self.links) - 1
        if tag in ("title", "h1") or (tag == "script" and a.get("type", "").lower() == "application/ld+json"):
            self._capture, self._buffer = tag, []

    def handle_endtag(self, tag):
        if tag in self._stack:
            while self._stack.pop() != tag:
                pass
        if tag == "a":
            self._link = None
        if tag != self._capture:
            return
        text = "".join(self._buffer).strip()
        if tag == "title":
            self.title = " ".join(text.split())
        elif tag == "h1":
            self.h1.append(" ".join(text.split()))
        else:
            self.json_ld.append(text)
        self._capture, self._buffer = None, []

    def handle_data(self, data):
        if self._link is not None:
            self.links[self._link]["text"] += data
        if self._capture:
            self._buffer.append(data)
        if data.strip() and not any(t in SKIPPED_TEXT for t in self._stack):
            self.text.append(data.strip())


def fetch(url, timeout=30):
    """(status, final url, headers, body text) as a crawler gets them, following redirects."""
    req = urllib.request.Request(url, headers={"User-Agent": GOOGLEBOT, "Accept": "text/html"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            body = resp.read().decode(resp.headers.get_content_charset() or "utf-8", errors="replace")
            return resp.status, resp.geturl(), dict(resp.headers), body
    except urllib.error.HTTPError as e:
        return e.code, url, dict(e.headers or {}), e.read().decode(errors="replace")


def parse(body):
    page = Page()
    page.feed(body)
    return page


def internal(href, base):
    target = urljoin(base, href)
    return target if (urlsplit(target).hostname or "").removeprefix("www.") == (urlsplit(base).hostname or "").removeprefix("www.") else None


class Report:
    def __init__(self):
        self.lines = []

    def add(self, status, check, evidence):
        self.lines.append((status, check, evidence))

    @property
    def failed(self):
        return [line for line in self.lines if line[0] == "FAIL"]

    def markdown(self, url, when):
        rows = "\n".join(f"| {s} | {c} | {e.replace('|', '/')} |" for s, c, e in self.lines)
        return f"# Technical check: {url}\n\nChecked {when}.\n\n| result | check | evidence |\n|---|---|---|\n{rows}\n"


class Origins:
    """The site's production origin and the origin being checked. On a preview (a local or staging build), a canonical,
    hreflang, or link that names the production address is right, and the pages it names are fetched from the preview."""

    def __init__(self, site, checked):
        self.site, self.checked = _origin(site), _origin(checked)

    @property
    def preview(self):
        return bool(self.site) and _host(self.checked) != _host(self.site)

    def production(self, url):
        return self.site + _rest(url) if self.preview and _host(_origin(url)) == _host(self.checked) else url

    def local(self, url):
        return self.checked + _rest(url) if self.preview and _host(_origin(url)) == _host(self.site) else url

    def key(self, url):
        return clean_url(self.production(url)).replace("://www.", "://", 1)

    def same(self, a, b):
        return self.key(a) == self.key(b)


def _origin(url):
    parts = urlsplit(url or "")
    return f"{parts.scheme}://{parts.netloc}" if parts.scheme and parts.netloc else ""


def _host(origin):
    return urlsplit(origin).netloc.lower().removeprefix("www.")


def _rest(url):
    parts = urlsplit(url)
    return (parts.path or "/") + (f"?{parts.query}" if parts.query else "")


def check_page(url, keyword, report, origins=None):
    status, final, headers, body = fetch(url)
    origins = origins or Origins("", final)
    report.add("PASS" if status == 200 else "FAIL", "HTTP status", f"{status} for {url}" + (f", redirected to {final}" if final != url else ""))
    page = parse(body)
    robots = page.robots + " " + str(headers.get("X-Robots-Tag", "")).lower()
    report.add("FAIL" if "noindex" in robots else "PASS", "indexable", f"robots: {robots.strip() or 'none'}")
    title = page.title or ""
    report.add("PASS" if title else "FAIL", "title present", title or "no <title>")
    if title:
        width = units(title)
        report.add("PASS" if width <= TITLE_UNITS else "WARN", "title fits a result line", f"{width} units, limit {TITLE_UNITS}: {title}")
    description = page.description or ""
    report.add("PASS" if description else "WARN", "meta description present", description or "no meta description")
    if description:
        width = units(description)
        report.add("PASS" if width <= DESCRIPTION_UNITS else "WARN", "meta description fits", f"{width} units, limit {DESCRIPTION_UNITS}")
    report.add("PASS" if len(page.h1) == 1 else "FAIL", "exactly one H1", f"{len(page.h1)} H1: {' | '.join(page.h1) or 'none'}")
    if keyword:
        key = norm(keyword).replace(" ", "")
        report.add("PASS" if key in norm(title).replace(" ", "") else "FAIL", "keyword in title", f"{keyword} / {title}")
        report.add("PASS" if any(key in norm(h).replace(" ", "") for h in page.h1) else "WARN", "keyword in H1",
                   f"{keyword} / {' | '.join(page.h1) or 'none'}")
    canonical = urljoin(final, page.canonical) if page.canonical else None
    if not canonical:
        report.add("FAIL", "canonical", "no <link rel=canonical>")
    else:
        preview = origins.preview and clean_url(canonical) != clean_url(final)
        report.add("PASS" if origins.same(canonical, final) else "FAIL", "canonical points to itself",
                   f"{canonical} for {final}" + (" (a preview: it names the production address)" if preview and origins.same(canonical, final) else ""))
    report.add("PASS" if page.lang else "WARN", "html lang", page.lang or "no lang attribute")
    check_share_image(page, final, origins, report)
    for lang, href in sorted(page.hreflang.items()):
        alternate = urljoin(final, href)
        if origins.same(alternate, final):
            continue
        _, alt_final, _, alt_body = fetch(origins.local(alternate))
        back = {origins.key(urljoin(alt_final, h)) for h in parse(alt_body).hreflang.values()}
        report.add("PASS" if origins.key(final) in back else "FAIL", f"hreflang {lang} links back", alternate)
    types = []
    for block in page.json_ld:
        try:
            data = json.loads(block)
        except ValueError as e:
            report.add("FAIL", "structured data parses", f"invalid JSON-LD: {e}")
            continue
        items = data if isinstance(data, list) else data.get("@graph", [data]) if isinstance(data, dict) else []
        types += [str(i.get("@type")) for i in items if isinstance(i, dict) and i.get("@type")]
    report.add("PASS" if types else "WARN", "structured data", ", ".join(types) or "no JSON-LD")
    missing_alt = [i.get("src", "?") for i in page.images if "alt" not in i]
    report.add("PASS" if not missing_alt else "WARN", "images have alt text (alt=\"\" marks a decorative one)",
               f"{len(page.images)} images" + (f", missing alt: {', '.join(missing_alt[:5])}" if missing_alt else ""))
    text = " ".join(page.text)
    report.add("PASS" if len(text) >= MIN_TEXT_CHARS else "FAIL", "content in the raw HTML",
               f"{len(text)} characters of text without JavaScript, minimum {MIN_TEXT_CHARS}")
    outbound = {t for link in page.links if (t := internal(link["href"], final)) and clean_url(t) != clean_url(final)}
    report.add("PASS" if outbound else "WARN", "links to other pages of the site", f"{len(outbound)} internal links")
    return final


def check_share_image(page, final, origins, report):
    """A page's own og:image: a link to it pasted anywhere then shows the page, not the site's default card."""
    if not page.og_image:
        report.add("WARN", "share image", "no og:image, so a pasted link shows no picture")
        return
    image = urljoin(final, page.og_image)
    home = urljoin(final, "/")
    if origins.same(home, final):
        report.add("PASS", "share image", image)
        return
    _, home_final, _, home_body = fetch(origins.local(home))
    default = parse(home_body).og_image
    same = bool(default) and origins.same(urljoin(home_final, default), image)
    report.add("WARN" if same else "PASS", "share image", f"{image}" + (" is the home page's default; give the page its own" if same else ""))


def check_sitemap(project, final, report):
    pages, failed = sitemap_urls(project.config["site"])
    if failed and not pages:
        report.add("FAIL", "in the sitemap", "; ".join(failed))
        return
    report.add("PASS" if clean_url(final) in pages else "FAIL", "in the sitemap", f"{len(pages)} sitemap URLs")


def check_inbound(project, final, report, origins):
    """Count the site's pages that link here: the inventory's pages, and the pages the checked origin's own sitemap lists, so
    a page added in the same change (a new hub) counts before it is live. On a preview every page is fetched from it."""
    path = project.root / "inventory.csv"
    if not path.is_file():
        report.add("FAIL", "internal links pointing here", "no .seo/inventory.csv; run the seo-site skill's inventory first")
        return
    known = {origins.key(r["url"]): r["url"] for r in csv.DictReader(io.StringIO(path.read_text()))}
    built, _ = sitemap_urls(origins.checked if origins.preview else project.config["site"])
    for url in built:
        known.setdefault(origins.key(url), origins.production(url))
    urls = [u for key, u in known.items() if key != origins.key(final)][:INBOUND_PAGE_LIMIT]
    linking = []
    for url in urls:
        status, page_final, _, body = fetch(origins.local(url))
        if status == 200 and any(origins.same(t, final) for link in parse(body).links
                                 if (t := internal(origins.local(urljoin(page_final, link["href"])), page_final))):
            linking.append(url)
    report.add("PASS" if len(linking) >= MIN_INBOUND else "FAIL", "internal links pointing here",
               f"{len(linking)} of {len(urls)} site pages link here, minimum {MIN_INBOUND}" + (f": {', '.join(linking[:8])}" if linking else ""))


def check_index(project, final, report):
    for _, record in reversed(project.records("gsc", "inspect")):
        for call in record["calls"]:
            if clean_url(call["request"]["inspectionUrl"]) == clean_url(final):
                result = (call["response"].get("inspectionResult") or {}).get("indexStatusResult") or {}
                canonical = result.get("googleCanonical")
                report.add("PASS" if result.get("verdict") == "PASS" else "WARN", "Google index status",
                           f"{result.get('coverageState')} (inspected {record['fetched_at']}), last crawl {result.get('lastCrawlTime', 'never')}")
                if result.get("coverageState") and not result.get("lastCrawlTime"):
                    report.add("WARN", "Google has crawled the page", "never: submit the sitemap in Search Console and link the page "
                                                                      "from pages Google already knows")
                if canonical:
                    report.add("PASS" if clean_url(canonical) == clean_url(final) else "FAIL", "Google's canonical", canonical)
                return
    report.add("WARN", "Google index status", f"not inspected; run `seo_data.py inspect --url {final}` with this exact URL")


def cmd_check(args):
    project = Project.locate()
    report = Report()
    origins = Origins(project.config.get("site", ""), args.url)
    final = check_page(args.url, args.keyword, report, origins)
    if not args.skip_sitemap:
        check_sitemap(project, final, report)
    if args.inbound:
        check_inbound(project, final, report, origins)
    check_index(project, final, report)
    when = dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds")
    folder = project.root / "pages" / args.slug if args.slug else project.root / "tech"
    folder.mkdir(parents=True, exist_ok=True)
    name = "tech.md" if args.slug else re.sub(r"[^a-z0-9]+", "-", f"{urlsplit(final).netloc}{urlsplit(final).path}".lower()).strip("-") + ".md"
    target = folder / name
    kept = _added_sections(target)
    target.write_text(report.markdown(final, when) + kept)
    for status, check, evidence in report.lines:
        print(f"{status:<5} {check}: {evidence}")
    print(f"saved {folder / name}")
    if report.failed:
        raise SystemExit(1)


def _added_sections(path):
    """The sections a person or skill added below the generated table, such as `## Mobile audit`, kept on a rerun."""
    if not path.is_file():
        return ""
    text = path.read_text()
    start = text.find("\n## ")
    return "\n" + text[start + 1:] if start >= 0 else ""


def parser():
    p = argparse.ArgumentParser(prog="tech.py", description=__doc__)
    sub = p.add_subparsers(dest="command", required=True)
    s = sub.add_parser("check", help="check one page as a crawler sees it")
    s.add_argument("url")
    s.add_argument("--keyword", help="the page's target keyword, which the title must carry")
    s.add_argument("--slug", help="save the report as .seo/pages/<slug>/tech.md")
    s.add_argument("--inbound", action="store_true", help=f"count inventory pages linking here (minimum {MIN_INBOUND})")
    s.add_argument("--skip-sitemap", action="store_true", help="for a preview URL the sitemap cannot list yet")
    s.set_defaults(func=cmd_check)
    return p


def main(argv=None):
    args = parser().parse_args(argv)
    args.func(args)
    return 0


if __name__ == "__main__":
    sys.exit(main())
