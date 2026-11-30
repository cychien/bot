#!/usr/bin/env python3
"""Download a documentation site's pages as text files, with an index to split the reading by section.

usage: docs.py DOCS_URL --out DIR [--max-pages N] [--jobs N] [--timeout S]

DOCS_URL is the docs root, such as https://docs.astral.sh/uv/. The page list comes from the first source that has one:
  1. llms.txt whose links are markdown pages, each fetched raw;
  2. llms-full.txt, split into pages at its top-level headings;
  3. llms.txt whose links are HTML pages, each converted to text;
  4. sitemap.xml or the navigation (the links under DOCS_URL on its page), whichever lists more pages under DOCS_URL,
     each converted to text.
llms.txt, llms-full.txt, and sitemap.xml are looked for at DOCS_URL, then at the site root.

Writes DIR/<section>/<page>.md, one file per page, and DIR/index.md listing section, title, words, path, and URL per page,
then the failures. Prints the source, the page and word counts, each section's pages and words, the failures, and the
index path. A rerun replaces what an earlier run wrote in DIR.

Exit codes: 0 every page saved, 1 some pages failed, 2 no page list found or nothing saved.
"""
import argparse
import collections
import concurrent.futures
import html.parser
import http.client
import pathlib
import re
import shutil
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET

USER_AGENT = "Mozilla/5.0 (compatible; docs.py)"
ACCEPT = "text/markdown, text/plain;q=0.9, text/html;q=0.8, */*;q=0.5"
RETRY_CODES = {429, 500, 502, 503, 504}
MARKER = ".docs-py"
MARKDOWN_SUFFIXES = (".md", ".mdx", ".txt")
ASSET_SUFFIXES = (".png", ".jpg", ".jpeg", ".gif", ".svg", ".webp", ".ico", ".css", ".js", ".json", ".xml", ".zip",
                  ".pdf", ".woff", ".woff2", ".mp4")
MAX_SITEMAPS = 20
FAILURES_PRINTED = 20
LLMS_MARKDOWN = "llms.txt (markdown pages)"
MARKDOWN_SOURCES = {LLMS_MARKDOWN, "llms-full.txt"}
LIST_LINK = re.compile(r"^\s*[-*+]\s+\[([^\]]+)\]\(\s*<?([^)\s>]+)>?(?:\s+\"[^\"]*\")?\s*\)")
HEADING = re.compile(r"^(#{2,6})\s+(.+?)\s*#*\s*$")
LINK = re.compile(r"\[([^\]]+)\]\(\s*<?([^)\s>]+)>?(?:\s+\"[^\"]*\")?\s*\)")
FENCE = re.compile(r"^\s*(```|~~~)")
FRONT_MATTER_URL = re.compile(r"^---\n(?:[\w-]+:.*\n)*?url:\s*(\S+)\n(?:[\w-]+:.*\n)*?---\n", re.M)
SOURCE_LINE = re.compile(r"^(?:Source|URL):\s*(\S+)\s*$", re.I)


class FetchError(Exception):
    pass


Response = collections.namedtuple("Response", "url content_type text")
Page = collections.namedtuple("Page", "url section title")
Resolved = collections.namedtuple("Resolved", "source url title pages bodies off_site listing")


def fetch(url, timeout, accept=ACCEPT):
    request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": accept})
    for attempt in (1, 2):
        try:
            with urllib.request.urlopen(request, timeout=timeout) as response:
                body = response.read()
                try:
                    text = body.decode(response.headers.get_content_charset() or "utf-8", errors="replace")
                except LookupError:
                    text = body.decode("utf-8", errors="replace")
                return Response(response.geturl(), response.headers.get("Content-Type", ""), text)
        except urllib.error.HTTPError as e:
            if e.code in RETRY_CODES and attempt == 1:
                time.sleep(1)
                continue
            raise FetchError(f"HTTP {e.code}") from None
        except (urllib.error.URLError, OSError, http.client.HTTPException) as e:
            if attempt == 1:
                time.sleep(1)
                continue
            raise FetchError(str(getattr(e, "reason", e))) from None


def is_html(response):
    return "html" in response.content_type.lower() or response.text.lstrip()[:15].lower().startswith(("<!doctype", "<html"))


def try_fetch(url, timeout, accept=ACCEPT):
    try:
        return fetch(url, timeout, accept)
    except FetchError:
        return None


def docs_root(url):
    parts = urllib.parse.urlsplit(url if "://" in url else "https://" + url)
    path = parts.path or "/"
    if not path.endswith("/"):
        last = path.rsplit("/", 1)[-1]
        path = path.rsplit("/", 1)[0] + "/" if "." in last else path + "/"
    return urllib.parse.urlunsplit((parts.scheme, parts.netloc, path, "", ""))


def candidates(root, name):
    origin = urllib.parse.urljoin(root, "/")
    return [root + name] if origin == root else [root + name, origin + name]


def host(url):
    return urllib.parse.urlsplit(url).netloc.lower()


def path_of(url):
    return urllib.parse.urlsplit(url).path


def without_fragment(url):
    parts = urllib.parse.urlsplit(url)
    return urllib.parse.urlunsplit((parts.scheme, parts.netloc, parts.path, parts.query, ""))


def is_llms_file(url):
    return re.search(r"/llms(-[\w-]+)?\.txt$", path_of(url)) is not None


class Scope:
    def __init__(self, root, *found):
        self.hosts = {host(root)} | {host(u) for u in found}
        self.prefix = path_of(root)

    def on_site(self, url):
        return host(url) in self.hosts

    def under_root(self, url):
        return self.on_site(url) and path_of(url).startswith(self.prefix)


def read_llms_txt(response, scope):
    title, section, listed, seen = "", "", [], set()
    for line in response.text.splitlines():
        heading = HEADING.match(line)
        if line.startswith("# ") and not title:
            title = line[2:].strip()
        elif heading:
            section = heading.group(2)
        elif LIST_LINK.match(line):
            match = LIST_LINK.match(line)
            url = without_fragment(urllib.parse.urljoin(response.url, match.group(2)))
            if not is_llms_file(url) and url not in seen:
                seen.add(url)
                listed.append(Page(url, section, match.group(1).strip()))
    hosts = collections.Counter(host(p.url) for p in listed)
    dominant = {hosts.most_common(1)[0][0]} if hosts else set()
    pages = [p for p in listed if scope.on_site(p.url) or host(p.url) in dominant]
    if pages and max(collections.Counter(p.section for p in pages).values()) * 2 > len(pages):
        pages = by_path(pages)
    return title, pages, len(listed) - len(pages)


def common_directory(directories):
    common = directories[0] if directories else []
    for d in directories[1:]:
        while d[:len(common)] != common:
            common = common[:-1]
    return common


def by_path(pages):
    directories = [path_of(p.url).rsplit("/", 1)[0].split("/") for p in pages]
    keys = path_sections(directories, len(common_directory(directories)))
    return [page._replace(section=key or "(top)") for page, key in zip(pages, keys)]


def path_sections(directories, depth):
    keys = [d[depth] if len(d) > depth else "" for d in directories]
    if not keys:
        return keys
    top, count = collections.Counter(keys).most_common(1)[0]
    if top and len(directories) / 2 < count < len(directories):
        members = [i for i, key in enumerate(keys) if key == top]
        inner = path_sections([directories[i] for i in members], depth + 1)
        for i, key in zip(members, inner):
            keys[i] = f"{top}/{key}" if key else top
    return keys


def split_llms_full(text, base_url):
    text = FRONT_MATTER_URL.sub(lambda m: f"\0url {m.group(1)}\n", text)
    chunks, current, fenced, pending_url = [], None, False, None
    for line in text.splitlines():
        if line.startswith("\0url "):
            pending_url = line[5:]
            continue
        if FENCE.match(line):
            fenced = not fenced
        if not fenced and line.startswith("# "):
            current = {"title": line[2:].strip(), "url": pending_url, "lines": [line]}
            chunks.append(current)
            pending_url = None
            continue
        if current is not None:
            if current["url"] is None and len(current["lines"]) < 4 and SOURCE_LINE.match(line):
                current["url"] = SOURCE_LINE.match(line).group(1)
            current["lines"].append(line)
    if any(chunk["url"] for chunk in chunks):
        merged = []
        for chunk in chunks:
            if merged and not chunk["url"]:
                merged[-1]["lines"].extend(["", *chunk["lines"]])
            else:
                merged.append(chunk)
        chunks = merged
    pages = []
    for chunk in chunks:
        body = "\n".join(chunk["lines"]).strip() + "\n"
        if len(body.split()) <= len(chunk["title"].split()) + 1:
            continue
        url = urllib.parse.urljoin(base_url, chunk["url"]) if chunk["url"] else ""
        pages.append((Page(url, "", chunk["title"]), body))
    if pages and all(p.url for p, _ in pages):
        pages = list(zip(by_path([p for p, _ in pages]), [b for _, b in pages]))
    else:
        pages = [(p._replace(section="pages"), b) for p, b in pages]
    return pages


class TextOf(html.parser.HTMLParser):
    SKIP = {"script", "style", "noscript", "svg", "template", "head", "button", "nav", "aside", "footer"}
    BLOCK = {"p", "div", "section", "article", "main", "ul", "ol", "table", "tr", "blockquote", "dl", "dt", "dd",
             "figure", "figcaption", "hr", "details", "summary"}
    HEADINGS = {"h1": 1, "h2": 2, "h3": 3, "h4": 4, "h5": 5, "h6": 6}

    def __init__(self, focus):
        super().__init__(convert_charrefs=True)
        self.focus = focus
        self.skip_tags = self.SKIP | ({"header"} if focus is None else set())
        self.focus_depth = self.skip_depth = self.pre_depth = 0
        self.out, self.title, self.h1 = [], "", None
        self.in_title = self.in_h1 = False

    def capturing(self):
        return self.skip_depth == 0 and (self.focus is None or self.focus_depth > 0)

    def handle_starttag(self, tag, attrs):
        if tag == "title":
            self.in_title = True
        if tag == self.focus:
            self.focus_depth += 1
        if tag in self.skip_tags:
            self.skip_depth += 1
            return
        if not self.capturing():
            return
        if tag in self.HEADINGS:
            self.out.append("\n\n" + "#" * self.HEADINGS[tag] + " ")
            if tag == "h1" and self.h1 is None:
                self.in_h1, self.h1 = True, ""
        elif tag == "li":
            self.out.append("\n- ")
        elif tag == "pre":
            self.out.append("\n\n```\n")
            self.pre_depth += 1
        elif tag == "code" and not self.pre_depth:
            self.out.append("`")
        elif tag == "br":
            self.out.append("\n")
        elif tag in ("td", "th"):
            self.out.append(" | ")
        elif tag in self.BLOCK:
            self.out.append("\n\n")

    def handle_endtag(self, tag):
        if tag == "title":
            self.in_title = False
        if tag in self.skip_tags:
            self.skip_depth = max(0, self.skip_depth - 1)
            return
        if self.capturing():
            if tag == "pre" and self.pre_depth:
                self.pre_depth -= 1
                self.out.append("```\n\n" if self.out and self.out[-1].endswith("\n") else "\n```\n\n")
            elif tag == "code" and not self.pre_depth:
                self.out.append("`")
            elif tag in self.HEADINGS or tag in self.BLOCK:
                self.out.append("\n\n")
            if tag == "h1":
                self.in_h1 = False
        if tag == self.focus:
            self.focus_depth = max(0, self.focus_depth - 1)

    def handle_data(self, data):
        if self.in_title:
            self.title += data
        if not self.capturing() or data.strip() == "\u00b6":
            return
        if self.in_h1:
            self.h1 += data
        if not self.pre_depth:
            data = re.sub(r"\s+", " ", data)
            if not self.out or self.out[-1].endswith((" ", "\n")):
                data = data.lstrip()
        if data:
            self.out.append(data)

    def text(self):
        joined = re.sub(r"[ \t]+\n", "\n", "".join(self.out))
        return re.sub(r"\n{3,}", "\n\n", joined).strip() + "\n"


def html_to_text(markup):
    focus = "main" if re.search(r"<main[\s>]", markup, re.I) else "article" if re.search(r"<article[\s>]", markup, re.I) else None
    parser = TextOf(focus)
    parser.feed(markup)
    parser.close()
    title = " ".join((parser.h1 or parser.title or "").split())
    return title, parser.text()


def read_sitemap(response, scope, timeout, jobs):
    try:
        tree = ET.fromstring(response.text.strip().encode())
    except ET.ParseError:
        return []
    locs = [e.text.strip() for e in tree.iter() if e.tag.endswith("loc") and e.text]
    if not tree.tag.endswith("sitemapindex"):
        return locs
    children = [u for u in locs if not u.endswith(".gz")][:MAX_SITEMAPS]
    urls = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=jobs) as pool:
        for child in pool.map(lambda u: try_fetch(u, timeout), children):
            if child and not is_html(child):
                urls.extend(read_sitemap(child, scope, timeout, jobs))
    return urls


def nav_links(response, scope):
    hrefs = re.findall(r"<a\s[^>]*?href\s*=\s*[\"']([^\"'#][^\"']*)[\"']", response.text, re.I)
    urls = [without_fragment(response.url)]
    for href in hrefs:
        url = without_fragment(urllib.parse.urljoin(response.url, href))
        if scope.under_root(url) and not path_of(url).lower().endswith(ASSET_SUFFIXES) and url not in urls:
            urls.append(url)
    return urls


def pages_from_urls(urls, scope):
    seen, pages = set(), []
    for url in urls:
        url = without_fragment(url)
        if scope.under_root(url) and url not in seen and not path_of(url).lower().endswith(ASSET_SUFFIXES):
            seen.add(url)
            pages.append(Page(url, "", ""))
    return by_path(pages)


def resolve(root, timeout, jobs):
    llms = next((r for r in (try_fetch(u, timeout) for u in candidates(root, "llms.txt"))
                 if r and not is_html(r) and any(LIST_LINK.match(line) for line in r.text.splitlines())), None)
    llms_title, llms_pages, off_site = "", [], 0
    if llms:
        llms_title, llms_pages, off_site = read_llms_txt(llms, Scope(root, llms.url))
        markdown = [p for p in llms_pages if path_of(p.url).lower().endswith(MARKDOWN_SUFFIXES)]
        if llms_pages and len(markdown) * 2 >= len(llms_pages):
            return Resolved(LLMS_MARKDOWN, llms.url, llms_title, llms_pages, {}, off_site, llms.text)
    full_urls = candidates(root, "llms-full.txt")
    if llms:
        full_urls += [u for u in (urllib.parse.urljoin(llms.url, m[1]) for m in LINK.findall(llms.text))
                      if re.search(r"/llms-full\.txt$", path_of(u)) and u not in full_urls]
    for url in full_urls:
        full = try_fetch(url, timeout)
        if full and not is_html(full):
            split = split_llms_full(full.text, full.url)
            if split:
                pages = [p for p, _ in split]
                bodies = {i: body for i, (_, body) in enumerate(split)}
                return Resolved("llms-full.txt", full.url, llms_title, pages, bodies, 0, llms.text if llms else None)
    if llms_pages:
        return Resolved("llms.txt (html pages)", llms.url, llms_title, llms_pages, {}, off_site, llms.text)
    mapped = []
    for url in candidates(root, "sitemap.xml"):
        sitemap = try_fetch(url, timeout)
        if sitemap and not is_html(sitemap):
            scope = Scope(root, sitemap.url)
            mapped = pages_from_urls(read_sitemap(sitemap, scope, timeout, jobs), scope)
            if mapped:
                break
    home = try_fetch(root, timeout, accept="text/html")
    linked = []
    if home and is_html(home):
        linked = pages_from_urls(nav_links(home, Scope(root, home.url)), Scope(root, home.url))
    if mapped and len(mapped) >= len(linked):
        return Resolved("sitemap.xml", sitemap.url, "", mapped, {}, 0, None)
    if linked:
        return Resolved("navigation", home.url, html_to_text(home.text)[0], linked, {}, 0, None)
    return None


def download(page, timeout, accept):
    response = fetch(page.url, timeout, accept)
    if is_html(response):
        title, text = html_to_text(response.text)
    else:
        text = response.text.strip() + "\n"
        heading = next((line[2:].strip() for line in text.splitlines() if line.startswith("# ")), "")
        title = heading
    if not text.split():
        raise FetchError("empty page")
    return title, text


def slug(text, fallback="page"):
    cleaned = re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")
    return cleaned[:80].strip("-") or fallback


def page_slug(page, common):
    if not page.url:
        return slug(page.title)
    segments = path_of(page.url).split("/")
    parts = segments[len(common):]
    section_parts = page.section.split("/")
    for start in range(len(segments) - len(section_parts)):
        if segments[start:start + len(section_parts)] == section_parts:
            parts = segments[start + len(section_parts):]
    if parts:
        parts[-1] = re.sub(r"\.(md|mdx|txt|html?)$", "", parts[-1], flags=re.I)
        if parts[-1] == "index" and len(parts) > 1:
            parts.pop()
    return slug("-".join(parts), fallback=slug(page.title))


def prepare(out):
    if out.exists() and any(out.iterdir()):
        if not (out / MARKER).exists():
            sys.exit(f"docs: {out} holds files docs.py did not write; give an empty or new --out")
        shutil.rmtree(out)
    out.mkdir(parents=True, exist_ok=True)
    (out / MARKER).write_text("written by docs.py; a rerun replaces this folder\n")


def cell(text):
    return text.replace("|", "\\|").replace("\n", " ")


def main():
    parser = argparse.ArgumentParser(prog="docs.py", description="Download a docs site's pages as text, with an index.")
    parser.add_argument("docs_url", metavar="DOCS_URL", help="the docs root, such as https://docs.astral.sh/uv/")
    parser.add_argument("--out", required=True, metavar="DIR", help="folder for the pages and index.md")
    parser.add_argument("--max-pages", type=int, default=300, help="most pages to download (default %(default)d)")
    parser.add_argument("--jobs", type=int, default=8, help="parallel downloads (default %(default)d)")
    parser.add_argument("--timeout", type=float, default=20, help="seconds per request (default %(default)g)")
    args = parser.parse_args()

    root = docs_root(args.docs_url)
    resolved = resolve(root, args.timeout, args.jobs)
    if resolved is None:
        print(f"docs: found no llms.txt, llms-full.txt, sitemap.xml, or navigation links at {root}", file=sys.stderr)
        sys.exit(2)
    source, source_url, site_title, pages, bodies, off_site, listing = resolved
    total = len(pages)
    pages = pages[:args.max_pages]

    out = pathlib.Path(args.out).resolve()
    prepare(out)
    if listing:
        (out / "llms.txt").write_text(listing)

    results, failures = [None] * len(pages), []
    with concurrent.futures.ThreadPoolExecutor(max_workers=args.jobs) as pool:
        accept = ACCEPT if source in MARKDOWN_SOURCES else "text/html"
        futures = {i: pool.submit(download, p, args.timeout, accept) for i, p in enumerate(pages) if i not in bodies}
        for i, page in enumerate(pages):
            try:
                if i in bodies:
                    results[i] = (page.title, bodies[i])
                else:
                    results[i] = futures[i].result()
            except FetchError as e:
                failures.append((page, str(e)))

    common = common_directory([path_of(p.url).rsplit("/", 1)[0].split("/") for p in pages if p.url])
    rows, used = [], set()
    for page, result in zip(pages, results):
        if result is None:
            continue
        fetched_title, text = result
        title = page.title or fetched_title
        name = page_slug(page._replace(title=title), common)
        title = title or name
        section_dir = slug(page.section, fallback="top")
        candidate, n = f"{section_dir}/{name}.md", 2
        while candidate in used:
            candidate, n = f"{section_dir}/{name}-{n}.md", n + 1
        used.add(candidate)
        (out / candidate).parent.mkdir(parents=True, exist_ok=True)
        (out / candidate).write_text(text)
        rows.append((page.section, title, len(text.split()), candidate, page.url))

    words = sum(r[2] for r in rows)
    sections = collections.OrderedDict()
    for section, _, count, _, _ in rows:
        pages_in, words_in = sections.get(section, (0, 0))
        sections[section] = (pages_in + 1, words_in + count)

    index = [f"# {site_title or root}", "", f"Source: {source} {source_url}",
             f"Pages: {len(rows)} saved, {len(failures)} failed, {words:,} words", "",
             "| Section | Title | Words | Path | URL |", "| --- | --- | --- | --- | --- |"]
    index += [f"| {cell(s)} | {cell(t)} | {w} | {p} | {u} |" for s, t, w, p, u in rows]
    if failures:
        index += ["", "## Failed", ""] + [f"- {p.url} ({reason})" for p, reason in failures]
    (out / "index.md").write_text("\n".join(index) + "\n")

    print(f"source: {source} {source_url}")
    capped = f" (capped at --max-pages {args.max_pages} of {total})" if total > len(pages) else ""
    skipped = f", {off_site} off-site link{'' if off_site == 1 else 's'} skipped" if off_site else ""
    print(f"pages: {len(rows)} saved, {len(failures)} failed{capped}{skipped}")
    print(f"words: {words:,}")
    print("sections:")
    for section, (count, section_words) in sections.items():
        print(f"  {section}: {count} page{'' if count == 1 else 's'}, {section_words:,} words")
    for page, reason in failures[:FAILURES_PRINTED]:
        print(f"failed: {page.url} ({reason})")
    if len(failures) > FAILURES_PRINTED:
        print(f"failed: {len(failures) - FAILURES_PRINTED} more, listed in the index")
    print(f"index: {out / 'index.md'}")
    sys.exit(2 if not rows else 1 if failures else 0)


if __name__ == "__main__":
    main()
