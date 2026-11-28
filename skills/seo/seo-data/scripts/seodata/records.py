"""Reading the raw records: keyword normalization, DataForSEO result shapes, SERP pages, and data freshness."""
from __future__ import annotations

import datetime as dt
import re
import unicodedata
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

CJK = "぀-ヿ㐀-鿿豈-﫿가-힯"
CJK_GAP = re.compile(f"(?<=[{CJK}]) | (?=[{CJK}])")
TRACKING_PARAMS = re.compile(r"^(utm_\w+|srsltid|gclid|fbclid|msclkid)$", re.I)
UGC_DOMAINS = ("threads.com", "threads.net", "facebook.com", "instagram.com", "youtube.com", "tiktok.com", "x.com", "twitter.com",
               "reddit.com", "linkedin.com", "quora.com", "ptt.cc", "dcard.tw", "mobile01.com", "pixnet.net", "medium.com")


def norm(keyword):
    spaced = " ".join(unicodedata.normalize("NFKC", str(keyword)).lower().split())
    return CJK_GAP.sub("", spaced)


def dfs_results(response):
    for task in response.get("tasks") or []:
        yield from task.get("result") or []


def dfs_items(response):
    for result in dfs_results(response):
        yield from result.get("items") or []


def clean_url(url):
    parts = urlsplit(url.split("#")[0])
    query = urlencode([(k, v) for k, v in parse_qsl(parts.query, keep_blank_values=True) if not TRACKING_PARAMS.match(k)])
    return urlunsplit((parts.scheme, parts.netloc, parts.path.rstrip("/"), query, ""))


def page_identity(item):
    """(host, page key) of an organic SERP result."""
    url = item.get("url") or ""
    host = urlsplit(url).hostname or ""
    if host.removeprefix("www.") == "google.com" and urlsplit(url).path.startswith("/goto"):
        # Google's redirect links hide the target and change per session; the breadcrumb keeps the site.
        crumb = item.get("breadcrumb") or ""
        target_host = urlsplit(crumb.split("›")[0].split("·")[0].strip()).hostname or ""
        return target_host, f"{crumb.strip()}|{(item.get('title') or '').strip()}" if crumb else ""
    return host, clean_url(url)


def organic_pages(result, top=10):
    pages = []
    for item in result.get("items") or []:
        if item.get("type") == "organic" and (item.get("rank_group") or 0) <= top:
            page = page_identity(item)
            if page[1] and page not in pages:
                pages.append(page)
    return pages


def is_ugc(url):
    host = (urlsplit(url).hostname or "").removeprefix("www.").removeprefix("m.")
    return any(host == d or host.endswith("." + d) for d in UGC_DOMAINS)


def in_market(record, market):
    return record.get("market") in (None, market)


def requested_keywords(record):
    """The keywords each call of a record asked about, normalized."""
    found = []
    for call in record["calls"]:
        request = call.get("request") or {}
        found += [norm(k) for k in request.get("keywords") or []]
        found += [norm(request[k]) for k in ("keyword", "tag") if request.get(k)]
    return found


def latest_serp(project, keyword):
    """The newest saved SERP result for a keyword in the project's market, or None."""
    market = project.market
    for _, record in reversed(project.records("dataforseo", "serp")):
        if not in_market(record, market):
            continue
        for call in record["calls"]:
            if norm(call["request"]["keyword"]) == keyword:
                return next(iter(dfs_results(call["response"])), None)
    return None


def top_page_urls(project, keyword):
    """The resolved pages of the newest saved SERP for keyword, best rank first, without social and forum posts, which
    keyword databases rarely track."""
    result = latest_serp(project, keyword)
    if not result:
        return []
    organic = sorted((i for i in result.get("items") or [] if i.get("type") == "organic"), key=lambda i: i.get("rank_group") or 99)
    pages = [clean_url(i["url"]) for i in organic
             if i.get("url") and not urlsplit(i["url"]).path.startswith("/goto") and not is_ugc(i["url"])]
    return list(dict.fromkeys(pages))


def fresh_keywords(project, source, operation, days):
    """Keywords this operation already fetched for the project's market within the last `days` days."""
    cutoff = dt.datetime.now(dt.timezone.utc) - dt.timedelta(days=days)
    fresh = set()
    for _, record in project.records(source, operation):
        if in_market(record, project.market) and dt.datetime.fromisoformat(record["fetched_at"]) >= cutoff:
            fresh.update(requested_keywords(record))
    return fresh
