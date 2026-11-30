"""The live top results of a saved SERP as their raw HTML reads without JavaScript: each page's outline, text, and
structure, with every page that could not be read named and its reason given instead of guessed at."""
from __future__ import annotations

import codecs
import concurrent.futures
import csv
import http.client
import io
import json
import re
import time
import unicodedata
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from html.parser import HTMLParser
from urllib.parse import urlsplit

from seodata.records import clean_url

USER_AGENT = ("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) "
              "Chrome/131.0.0.0 Safari/537.36")
TIMEOUT_SECONDS = 20
WORKERS = 5
MAX_BYTES = 5_000_000
CHUNK_BYTES = 65536
MIN_WORDS = 150
SHARED_BY = 3
BLOCKING_STATUS = {401, 403, 429, 451, 503}
CHALLENGE_MARKERS = ("cf-chl", "challenge-platform", "captcha", "_incapsula_", "are you a robot", "verify you are human",
                     "just a moment", "access denied", "attention required")
CJK = re.compile(r"[぀-ヿ㐀-鿿豈-﫿가-힯]")
LATIN_WORD = re.compile(r"[A-Za-z0-9]+(?:['’][A-Za-z]+)?")
META_CHARSET = re.compile(rb"""<meta[^>]+charset\s*=\s*["']?\s*([A-Za-z0-9_-]+)""", re.I)
DATE = re.compile(r"^\d{4}-\d{2}-\d{2}")
HEADING_NUMBER = re.compile(r"^\s*(?:q\s*\d+|\d+(?:\.\d+)*|[一二三四五六七八九十]+)\s*[.、:：)）-]\s*", re.I)
VIDEO_HOSTS = re.compile(r"youtube\.com|youtube-nocookie\.com|youtu\.be|vimeo\.com|wistia")
SKIPPED = {"head", "script", "style", "noscript", "template", "svg", "iframe"}
CHROME = {"nav", "header", "footer", "aside"}
MAIN = {"main", "article"}
VOID = {"area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"}
BLOCKS = {"p", "div", "li", "ul", "ol", "section", "article", "main", "br", "tr", "table", "blockquote", "pre", "dd",
          "dt", "dl", "figure", "figcaption", "header", "footer", "nav", "aside", "details", "summary", "h4", "h5", "h6"}
HEADINGS = {"h1": 1, "h2": 2, "h3": 3}
PUBLISHED_META = {"article:published_time", "datepublished", "date", "pubdate", "publish-date", "parsely-pub-date"}
MODIFIED_META = {"article:modified_time", "datemodified", "og:updated_time", "last-modified"}
STRUCTURE_COLUMNS = ["rank", "url", "final_url", "status", "detail", "words", "title", "description", "h1", "h2_count", "h2s",
                     "h3_count", "schema_types", "published", "modified", "images", "tables", "videos", "file"]


def words(text):
    """Words as a reader counts them: each CJK character is one, and so is each Latin word."""
    return len(CJK.findall(text)) + len(LATIN_WORD.findall(CJK.sub(" ", text)))


class Outline(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.title, self.description, self.published, self.modified = "", "", "", ""
        self.entries, self.json_ld, self.media = [], [], []
        self._stack, self._buffer, self._buffer_place, self._heading, self._capture = [], [], None, None, None

    def _place(self):
        return any(t in MAIN for t in self._stack), any(t in CHROME for t in self._stack)

    def _flush(self):
        text = " ".join("".join(self._buffer).split())
        if text:
            self.entries.append(("p", text, *self._buffer_place))
        self._buffer, self._buffer_place = [], None

    def handle_starttag(self, tag, attrs):
        a = {k.lower(): (v or "") for k, v in attrs}
        if tag == "meta":
            self._meta(a)
        elif tag == "time" and a.get("datetime") and not self.published:
            self.published = a["datetime"]
        elif tag in ("img", "table", "video") or (tag == "iframe" and VIDEO_HOSTS.search(a.get("src", ""))):
            self.media.append(("images" if tag == "img" else "tables" if tag == "table" else "videos", *self._place()))
        if tag in BLOCKS or tag in HEADINGS:
            self._flush()
        elif tag in ("td", "th") and self._buffer:
            self._buffer.append(" | ")
        if tag in HEADINGS and not self._heading:
            self._heading = (tag, [], self._place())
        if tag == "title" or (tag == "script" and a.get("type", "").lower() == "application/ld+json"):
            self._capture = (tag, [])
        if tag not in VOID:
            self._stack.append(tag)

    def _meta(self, a):
        name = (a.get("property") or a.get("name") or a.get("itemprop") or "").lower()
        content = a.get("content", "").strip()
        if name == "description" and not self.description:
            self.description = " ".join(content.split())
        elif name in PUBLISHED_META and not self.published:
            self.published = content
        elif name in MODIFIED_META and not self.modified:
            self.modified = content

    def handle_endtag(self, tag):
        if tag in BLOCKS:
            self._flush()
        if self._heading and tag == self._heading[0]:
            text = " ".join("".join(self._heading[1]).split())
            if text:
                self.entries.append((tag, text, *self._heading[2]))
            self._heading = None
        if self._capture and tag == self._capture[0]:
            text = "".join(self._capture[1]).strip()
            if tag == "title":
                self.title = self.title or " ".join(text.split())
            else:
                self.json_ld.append(text)
            self._capture = None
        if tag in self._stack:
            while self._stack.pop() != tag:
                pass

    def handle_data(self, data):
        if self._capture:
            self._capture[1].append(data)
        if not data.strip() or any(t in SKIPPED for t in self._stack):
            return
        if self._heading:
            self._heading[1].append(data)
            return
        if self._buffer_place is None:
            self._buffer_place = self._place()
        self._buffer.append(data)

    def close(self):
        super().close()
        self._flush()


def _schema(blobs):
    types, dates = [], {}

    def walk(node):
        if isinstance(node, list):
            for item in node:
                walk(item)
        elif isinstance(node, dict):
            found = node.get("@type")
            types.extend(found if isinstance(found, list) else [found] if found else [])
            for key in ("datePublished", "dateModified"):
                if isinstance(node.get(key), str):
                    dates.setdefault(key, node[key])
            for value in node.values():
                walk(value)

    for blob in blobs:
        try:
            walk(json.loads(blob))
        except ValueError:
            continue
    return list(dict.fromkeys(str(t) for t in types)), dates


def _day(value):
    return value[:10] if DATE.match(value or "") else ""


@dataclass
class Result:
    rank: int
    url: str
    final_url: str = ""
    status: str = "ok"
    detail: str = ""
    title: str = ""
    description: str = ""
    h1: list = field(default_factory=list)
    content: list = field(default_factory=list)
    words: int = 0
    schema_types: list = field(default_factory=list)
    published: str = ""
    modified: str = ""
    counts: dict = field(default_factory=dict)
    file: str = ""

    @property
    def h2s(self):
        return [text for kind, text in self.content if kind == "h2"]

    @property
    def readable(self):
        return self.status == "ok"


def analyze(result, html):
    parser = Outline()
    parser.feed(html)
    parser.close()
    types, dates = _schema(parser.json_ld)
    in_main = [e for e in parser.entries if e[2] and not e[3]]
    region = in_main if sum(words(e[1]) for e in in_main if e[0] == "p") >= MIN_WORDS else [e for e in parser.entries if not e[3]]
    result.title, result.description = parser.title, parser.description
    result.h1 = [e[1] for e in parser.entries if e[0] == "h1"]
    result.content = [(kind, text) for kind, text, _, _ in region if kind != "h1"]
    result.words = sum(words(text) for kind, text in result.content if kind == "p")
    result.schema_types = types
    result.published = _day(dates.get("datePublished") or parser.published)
    result.modified = _day(dates.get("dateModified") or parser.modified)
    main_only = region is in_main
    result.counts = {kind: sum(1 for k, is_main, is_chrome in parser.media if k == kind and not is_chrome and (is_main or not main_only))
                     for kind in ("images", "tables", "videos")}
    challenged = any(marker in html.lower() for marker in CHALLENGE_MARKERS)
    if result.words < MIN_WORDS:
        if challenged:
            result.status, result.detail = "blocked", "a bot check answered instead of the page"
        elif "<script" in html.lower():
            result.status, result.detail = "script-only", f"{result.words} words in the HTML; the rest needs JavaScript"
    return result


class FetchError(Exception):
    pass


def _decode(body, header_charset):
    declared = META_CHARSET.search(body[:4096])
    for candidate in (header_charset, declared and declared.group(1).decode("ascii"), "utf-8"):
        try:
            return body.decode(codecs.lookup(candidate).name, errors="replace")
        except (LookupError, TypeError):
            continue
    return body.decode("utf-8", errors="replace")


def _read(resp, deadline):
    chunks, size = [], 0
    while size < MAX_BYTES:
        if time.monotonic() > deadline:
            raise FetchError(f"timed out after {TIMEOUT_SECONDS}s")
        chunk = resp.read(CHUNK_BYTES)
        if not chunk:
            break
        chunks.append(chunk)
        size += len(chunk)
    return b"".join(chunks)[:MAX_BYTES]


def fetch(url, language):
    """(HTTP status, final URL, content type, decoded body), with the whole read bounded by TIMEOUT_SECONDS."""
    deadline = time.monotonic() + TIMEOUT_SECONDS
    request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": "text/html,application/xhtml+xml",
                                                   "Accept-Language": f"{language},{language.split('-')[0]};q=0.8"})
    try:
        with urllib.request.urlopen(request, timeout=TIMEOUT_SECONDS) as resp:
            body = _read(resp, deadline)
            return resp.status, resp.geturl(), resp.headers.get_content_type(), _decode(body, resp.headers.get_content_charset())
    except urllib.error.HTTPError as e:
        return e.code, url, "", ""
    except (urllib.error.URLError, http.client.HTTPException, OSError, ValueError) as e:
        reason = getattr(e, "reason", None) or e
        timed_out = isinstance(reason, TimeoutError) or "timed out" in str(reason)
        raise FetchError(f"timed out after {TIMEOUT_SECONDS}s" if timed_out else str(reason)) from None


def read(result, language):
    try:
        status, result.final_url, content_type, html = fetch(result.url, language)
    except FetchError as e:
        result.status, result.detail = "failed", str(e)
        return result
    if status in BLOCKING_STATUS:
        result.status, result.detail = "blocked", f"HTTP {status}"
    elif status >= 400:
        result.status, result.detail = "failed", f"HTTP {status}"
    elif content_type not in ("text/html", "application/xhtml+xml"):
        result.status, result.detail = "failed", f"not a web page ({content_type})"
    else:
        try:
            analyze(result, html)
        except Exception as e:
            result.status, result.detail = "failed", f"could not parse the HTML ({type(e).__name__}: {e})"
    return result


def organic_results(serp, top):
    """Result per distinct organic page in the top ranks; a result Google only gave as a redirect cannot be fetched."""
    organic = sorted((i for i in serp.get("items") or [] if i.get("type") == "organic"), key=lambda i: i.get("rank_group") or 99)
    return _results(((i.get("rank_group") or 0, i.get("url") or "") for i in organic), top)


def listed_results(text, top):
    """Result per distinct page in a results list saved by hand: one URL per line in rank order, `#` lines as notes."""
    urls = [line.strip() for line in text.splitlines() if line.strip() and not line.lstrip().startswith("#")]
    return _results(enumerate(urls, 1), top)


def _results(ranked_urls, top):
    found, seen = [], set()
    for rank, url in ranked_urls:
        if rank > top:
            break
        parts = urlsplit(url)
        if (parts.hostname or "").removeprefix("www.") == "google.com" and parts.path.startswith("/goto"):
            found.append(Result(rank, url, status="unresolved", detail="Google gave only a redirect; fetch the SERP again"))
            continue
        if clean_url(url) in seen:
            continue
        seen.add(clean_url(url))
        found.append(Result(rank, url))
    return found


def read_all(results, language):
    pending = [r for r in results if r.status == "ok"]
    with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, min(WORKERS, len(pending)))) as pool:
        list(pool.map(lambda r: read(r, language), pending))
    return results


def _heading_key(text):
    bare = HEADING_NUMBER.sub("", unicodedata.normalize("NFKC", text).lower())
    return re.sub(r"[\W_]+", "", bare)


def shared_headings(results):
    """H2s that three or more readable results share once numbering, case, and punctuation are set aside."""
    by_key = {}
    for result in results:
        for heading in dict.fromkeys(result.h2s):
            key = _heading_key(heading)
            if key:
                by_key.setdefault(key, {}).setdefault(result.rank, heading)
    shared = [(len(ranks), next(iter(ranks.values())), sorted(ranks)) for ranks in by_key.values() if len(ranks) >= SHARED_BY]
    return sorted(shared, key=lambda s: (-s[0], s[2]))


def page_markdown(result):
    facts = [f"Result {result.rank}: {result.url}"]
    if result.final_url and clean_url(result.final_url) != clean_url(result.url):
        facts.append(f"Redirected to: {result.final_url}")
    facts += [f"Title: {result.title}", f"Description: {result.description}", f"Words: {result.words}",
              f"Published: {result.published or 'not stated'}; modified: {result.modified or 'not stated'}",
              f"Schema: {', '.join(result.schema_types) or 'none'}",
              f"Images: {result.counts['images']}; tables: {result.counts['tables']}; videos: {result.counts['videos']}"]
    body = [f"# {h1}" for h1 in result.h1[:1]]
    for kind, text in result.content:
        body.append(f"{'#' * int(kind[1])} {text}" if kind in ("h2", "h3") else text)
    return "\n".join(facts) + "\n\n---\n\n" + "\n\n".join(body) + "\n"


def structure_csv(results):
    out = io.StringIO()
    writer = csv.writer(out, lineterminator="\n")
    writer.writerow(STRUCTURE_COLUMNS)
    for r in results:
        writer.writerow([r.rank, r.url, r.final_url, r.status, r.detail, r.words if r.readable else "", r.title, r.description,
                         " | ".join(r.h1), len(r.h2s) if r.readable else "", " | ".join(r.h2s),
                         sum(1 for kind, _ in r.content if kind == "h3") if r.readable else "", ";".join(r.schema_types),
                         r.published, r.modified, *(r.counts[k] if r.readable else "" for k in ("images", "tables", "videos")), r.file])
    return out.getvalue()
