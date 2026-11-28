from __future__ import annotations

import csv
import io
import re
import unicodedata
from collections import Counter
from dataclasses import dataclass, field
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

MONTHS = {name: i for i, name in enumerate(
    ["JANUARY", "FEBRUARY", "MARCH", "APRIL", "MAY", "JUNE", "JULY", "AUGUST", "SEPTEMBER", "OCTOBER", "NOVEMBER", "DECEMBER"], 1)}
MIN_RELEVANCE_KEPT = 2
QUICK_WIN_POSITIONS = (4.0, 20.0)
JUDGMENT_SCALE = {0, 1, 2, 3}

KEYWORD_COLUMNS = [
    "keyword", "cluster_id", "pattern", "relevance", "business_value", "priority_score",
    "volume", "volume_source", "ads_volume", "dfs_ads_volume", "volume_gap_pct", "labs_volume",
    "kd", "intent", "ads_competition", "ads_bid_low", "ads_bid_high", "ads_currency", "dfs_cpc_usd",
    "peak_month", "seasonality_index", "recent_vs_avg_pct",
    "gsc_clicks", "gsc_impressions", "gsc_ctr_pct", "gsc_position", "gsc_top_page", "gsc_page_count", "quick_win",
    "serp_features", "serp_top_domains", "competitor_ranks", "discovered_by",
]
CLUSTER_COLUMNS = [
    "cluster_id", "primary_keyword", "keyword_count", "cluster_volume", "avg_kd", "dominant_intent",
    "serp_features", "gsc_best_page", "priority_score", "keywords", "secondary_keywords",
]
PATTERN_COLUMNS = ["pattern", "keyword_count", "pattern_volume", "avg_kd", "dominant_intent", "quick_wins", "keywords"]
COMPETITOR_COLUMNS = ["domain", "avg_position", "median_position", "rating", "etv", "keywords_count"]
SOURCE_COLUMNS = ["file", "source", "operation", "fetched_at", "window", "calls", "keywords", "cost_usd"]
UGC_DOMAINS = ("threads.com", "threads.net", "facebook.com", "instagram.com", "youtube.com", "tiktok.com", "x.com", "twitter.com",
               "reddit.com", "linkedin.com", "quora.com", "ptt.cc", "dcard.tw", "mobile01.com", "pixnet.net", "medium.com")
TRACKING_PARAMS = re.compile(r"^(utm_\w+|srsltid|gclid|fbclid|msclkid)$", re.I)


CJK = "぀-ヿ㐀-鿿豈-﫿가-힯"
CJK_GAP = re.compile(f"(?<=[{CJK}]) | (?=[{CJK}])")


def norm(keyword):
    spaced = " ".join(unicodedata.normalize("NFKC", str(keyword)).lower().split())
    return CJK_GAP.sub("", spaced)


def _int(value):
    return None if value in (None, "") else int(float(value))


def _micros(value):
    return None if value in (None, "") else round(int(value) / 1_000_000, 2)


@dataclass
class Observation:
    keyword: str
    fields: dict = field(default_factory=dict)
    sets: dict = field(default_factory=dict)


def _dfs_results(response):
    for task in response.get("tasks") or []:
        yield from task.get("result") or []


def _dfs_items(response):
    for result in _dfs_results(response):
        yield from result.get("items") or []


def _labs(item):
    info = item.get("keyword_info") or {}
    props = item.get("keyword_properties") or {}
    return {
        "labs_volume": _int(info.get("search_volume")),
        "kd": _int(props.get("keyword_difficulty")),
        "intent": (item.get("search_intent_info") or {}).get("main_intent"),
    }


def _ads_monthly(metrics):
    series = []
    for m in metrics.get("monthlySearchVolumes") or []:
        month = MONTHS.get(m.get("month")) if isinstance(m.get("month"), str) else _int(m.get("month"))
        series.append((int(m["year"]), month, _int(m.get("monthlySearches")) or 0))
    return series


def _ads(metrics, currency):
    return {
        "ads_volume": _int(metrics.get("avgMonthlySearches")) or 0,
        "ads_monthly": _ads_monthly(metrics),
        "ads_competition": metrics.get("competition"),
        "ads_bid_low": _micros(metrics.get("lowTopOfPageBidMicros")),
        "ads_bid_high": _micros(metrics.get("highTopOfPageBidMicros")),
        "ads_currency": currency,
    }


def observations(record):
    source, operation = record["source"], record["operation"]
    meta = record.get("meta") or {}
    for call in record["calls"]:
        request, response = call["request"], call["response"]
        if source == "gsc" and operation == "query":
            for row in response.get("rows") or []:
                yield Observation(row["keys"][0], {
                    "gsc_clicks": _int(row.get("clicks")),
                    "gsc_impressions": _int(row.get("impressions")),
                    "gsc_ctr_pct": round(float(row.get("ctr", 0)) * 100, 2),
                    "gsc_position": round(float(row.get("position", 0)), 1),
                }, {"discovered_by": "gsc"})
        elif source == "dataforseo" and operation in ("keyword_ideas", "keyword_suggestions"):
            for item in _dfs_items(response):
                yield Observation(item["keyword"], _labs(item), {"discovered_by": "dataforseo_labs"})
        elif source == "dataforseo" and operation == "related_keywords":
            for item in _dfs_items(response):
                data = item.get("keyword_data") or {}
                if data.get("keyword"):
                    yield Observation(data["keyword"], _labs(data), {"discovered_by": "dataforseo_labs"})
        elif source == "dataforseo" and operation == "ranked_keywords":
            target = request["target"]
            for item in _dfs_items(response):
                data = item.get("keyword_data") or {}
                serp_item = (item.get("ranked_serp_element") or {}).get("serp_item") or {}
                if data.get("keyword"):
                    yield Observation(data["keyword"], _labs(data), {
                        "discovered_by": f"competitor:{target}",
                        "competitor_ranks": f"{target}#{serp_item.get('rank_group')}",
                    })
        elif source == "dataforseo" and operation == "page_keywords":
            for item in _dfs_items(response):
                data = item.get("keyword_data") or {}
                if data.get("keyword"):
                    yield Observation(data["keyword"], _labs(data), {
                        "discovered_by": f"top_page_of:{request['tag']}", "same_page_as": norm(request["tag"])})
        elif source == "google_suggest" and operation == "autocomplete":
            suggestions = response[1] if isinstance(response, list) and len(response) > 1 else []
            for text in suggestions:
                yield Observation(text, {}, {"discovered_by": "google_autocomplete"})
        elif source == "dataforseo" and operation == "search_volume":
            for item in _dfs_results(response):
                monthly = [(m["year"], m["month"], m.get("search_volume") or 0) for m in item.get("monthly_searches") or []]
                yield Observation(item["keyword"], {
                    "dfs_ads_volume": _int(item.get("search_volume")),
                    "dfs_ads_monthly": monthly,
                    "dfs_cpc_usd": item.get("cpc"),
                })
        elif source == "dataforseo" and operation == "keyword_difficulty":
            for item in _dfs_items(response):
                yield Observation(item["keyword"], {"kd": _int(item.get("keyword_difficulty"))})
        elif source == "dataforseo" and operation == "search_intent":
            for item in _dfs_items(response):
                yield Observation(item["keyword"], {"intent": (item.get("keyword_intent") or {}).get("label")})
        elif source == "dataforseo" and operation == "serp":
            for result in _dfs_results(response):
                organic = _organic_pages(result)
                features = sorted(set(result.get("item_types") or []) - {"organic"})
                domains = list(dict.fromkeys(host for host, _ in organic if host))
                yield Observation(request["keyword"], {
                    "serp_features": ";".join(features),
                    "serp_top_domains": ";".join(domains[:3]),
                    "serp_pages": [page for _, page in organic],
                })
        elif source == "google_ads" and operation in ("keyword_ideas", "historical_metrics"):
            requested = {norm(k) for k in request.get("keywords", [])}
            for result in response.get("results") or []:
                metrics = result.get("keywordIdeaMetrics") if operation == "keyword_ideas" else result.get("keywordMetrics")
                fields = _ads(metrics, meta.get("currency_code")) if metrics is not None else {}
                if operation == "keyword_ideas":
                    yield Observation(result["text"], fields, {"discovered_by": "google_ads_ideas"})
                    continue
                if not fields:
                    continue
                for text in {result["text"], *(result.get("closeVariants") or [])}:
                    if norm(text) in requested:
                        yield Observation(text, fields)


def _organic_pages(result, top=10):
    pages = []
    for item in result.get("items") or []:
        if item.get("type") == "organic" and (item.get("rank_group") or 0) <= top:
            page = _page_identity(item)
            if page[1] and page not in pages:
                pages.append(page)
    return pages


def _page_identity(item):
    url = item.get("url") or ""
    host = urlsplit(url).hostname or ""
    if host.removeprefix("www.") == "google.com" and urlsplit(url).path.startswith("/goto"):
        # Google's redirect links hide the target and change per session; the breadcrumb keeps the site.
        crumb = item.get("breadcrumb") or ""
        target_host = urlsplit(crumb.split("›")[0].split("·")[0].strip()).hostname or ""
        return target_host, f"{crumb.strip()}|{(item.get('title') or '').strip()}" if crumb else ""
    return host, _clean_url(url)


def _clean_url(url):
    parts = urlsplit(url.split("#")[0])
    query = urlencode([(k, v) for k, v in parse_qsl(parts.query, keep_blank_values=True) if not TRACKING_PARAMS.match(k)])
    return urlunsplit((parts.scheme, parts.netloc, parts.path.rstrip("/"), query, ""))


def top_page_urls(run, keyword):
    """The resolved pages of the newest saved SERP for keyword, best rank first, without social and forum posts, which
    keyword databases rarely track."""
    for _, record in reversed(run.records()):
        if record["source"] != "dataforseo" or record["operation"] != "serp":
            continue
        for call in record["calls"]:
            if norm(call["request"]["keyword"]) != keyword:
                continue
            for result in _dfs_results(call["response"]):
                organic = sorted((i for i in result.get("items") or [] if i.get("type") == "organic"), key=lambda i: i.get("rank_group") or 99)
                pages = []
                for item in organic:
                    url = item.get("url") or ""
                    host = (urlsplit(url).hostname or "").removeprefix("www.").removeprefix("m.")
                    if not urlsplit(url).path.startswith("/goto") and not any(host == d or host.endswith("." + d) for d in UGC_DOMAINS):
                        pages.append(_clean_url(url))
                return list(dict.fromkeys(pages))
    return []


def _gsc_pages(records):
    latest = [r for _, r in records if r["source"] == "gsc" and r["operation"] == "query_page"][-1:]
    pages = {}
    for record in latest:
        for call in record["calls"]:
            for row in call["response"].get("rows") or []:
                query, page = row["keys"]
                pages.setdefault(norm(query), []).append((int(row.get("clicks", 0)), int(row.get("impressions", 0)), page))
    return pages


def _monthly_stats(series):
    points = sorted((int(y), int(m), int(v)) for y, m, v in series if v is not None)[-12:]
    if len(points) < 12:
        return {}
    values = [v for _, _, v in points]
    mean = sum(values) / 12
    if not mean:
        return {}
    peak = max(points, key=lambda p: p[2])
    return {
        "peak_month": f"{peak[0]}-{peak[1]:02d}",
        "seasonality_index": round(max(values) / mean, 2),
        "recent_vs_avg_pct": round((sum(values[-3:]) / 3 / mean - 1) * 100),
    }


def read_judgments(root):
    path = root / "judgments.csv"
    if not path.is_file():
        return {}
    judgments = {}
    for line, row in enumerate(csv.DictReader(io.StringIO(path.read_text())), 2):
        entry = {}
        for column in ("relevance", "business_value"):
            raw = (row.get(column) or "").strip()
            if raw:
                if not raw.isdigit() or int(raw) not in JUDGMENT_SCALE:
                    raise SystemExit(f"judgments.csv:{line}: {column} must be 0-3, got {raw!r}")
                entry[column] = int(raw)
        if (row.get("pattern") or "").strip():
            entry["pattern"] = row["pattern"].strip()
        judgments[norm(row["keyword"])] = entry
    return judgments


@dataclass
class Dataset:
    rows: dict
    clusters: list
    competitors: dict
    sources: list


def assemble(run):
    records = run.records()
    rows, sources, competitors = {}, [], {}
    for path, record in records:
        seen = set()
        for obs in observations(record):
            key = norm(obs.keyword)
            if not key:
                continue
            seen.add(key)
            row = rows.setdefault(key, {"keyword": key, "discovered_by": set(), "competitor_ranks": set(), "same_page_as": set()})
            for name, value in obs.fields.items():
                if value is not None:
                    row[name] = value
            for name, value in obs.sets.items():
                row[name].add(value)
        if record["source"] == "dataforseo" and record["operation"] == "serp_competitors":
            for call in record["calls"]:
                for item in _dfs_items(call["response"]):
                    competitors[item["domain"]] = {
                        c: round(v, 1) if isinstance(v, float) else v for c in COMPETITOR_COLUMNS for v in [item.get(c)]}
        sources.append({
            "file": f"raw/{path.name}", "source": record["source"], "operation": record["operation"],
            "fetched_at": record["fetched_at"], "calls": len(record["calls"]), "keywords": len(seen),
            "window": f"{record['meta']['start_date']}..{record['meta']['end_date']}" if "start_date" in record.get("meta", {}) else None,
            "cost_usd": round(sum(c.get("cost_usd", 0.0) for c in record["calls"]), 4),
        })
    for row in rows.values():
        if not row["discovered_by"]:
            row["discovered_by"].add("requested")

    pages = _gsc_pages(records)
    judgments = read_judgments(run.root)
    for key, row in rows.items():
        row.update(judgments.get(key, {}))
        if row.get("ads_volume") is not None:
            row["volume"], row["volume_source"], monthly = row["ads_volume"], "google_ads_api", row.get("ads_monthly")
        elif row.get("dfs_ads_volume") is not None:
            row["volume"], row["volume_source"], monthly = row["dfs_ads_volume"], "dataforseo_google_ads", row.get("dfs_ads_monthly")
        else:
            monthly = None
        row.update(_monthly_stats(monthly or []))
        a, b = row.get("ads_volume"), row.get("dfs_ads_volume")
        if a is not None and b is not None and max(a, b):
            row["volume_gap_pct"] = round(abs(a - b) / max(a, b) * 100)
        if key in pages:
            ranked = sorted(pages[key], reverse=True)
            row["gsc_top_page"] = ranked[0][2]
            row["gsc_page_count"] = len(ranked)
        position = row.get("gsc_position")
        if position is not None and QUICK_WIN_POSITIONS[0] <= position <= QUICK_WIN_POSITIONS[1]:
            row["quick_win"] = "yes"
        inputs = [row.get(k) for k in ("volume", "kd", "relevance", "business_value")]
        if None not in inputs:
            volume, kd, relevance, value = inputs
            row["priority_score"] = round(volume * relevance / 3 * value / 3 * (100 - kd) / 100)

    serp_pages = {k: r["serp_pages"] for k, r in rows.items() if r.get("serp_pages")}
    clusters = _cluster(rows, serp_pages, int(run.brief.get("serp_min_overlap", 3)))
    return Dataset(rows, clusters, competitors, sources)


def _cluster(rows, serp_pages, min_overlap):
    members = [k for k in serp_pages if rows[k].get("relevance") != 0]
    order = sorted(members, key=lambda k: (-(rows[k].get("volume") if rows[k].get("volume") is not None else -1), k))
    assigned, clusters = {}, []
    for hub in order:
        if hub in assigned:
            continue
        cluster_id = f"c{len(clusters) + 1:02d}"
        group = [hub]
        assigned[hub] = cluster_id
        hub_pages = set(serp_pages[hub])
        for other in order:
            if other not in assigned and len(hub_pages & set(serp_pages[other])) >= min_overlap:
                assigned[other] = cluster_id
                group.append(other)
        clusters.append((cluster_id, group))
    for key, cluster_id in assigned.items():
        rows[key]["cluster_id"] = cluster_id
    return clusters


def _cluster_row(cluster_id, group, rows):
    members = [rows[k] for k in group]
    secondary = sorted((r for k, r in rows.items() if k not in group and r["same_page_as"] & set(group) and r.get("relevance") != 0),
                       key=lambda r: (-(r.get("labs_volume") or 0), r["keyword"]))
    volumes = [m["volume"] for m in members if m.get("volume") is not None]
    kds = [m["kd"] for m in members if m.get("kd") is not None]
    intents = Counter(m["intent"] for m in members if m.get("intent"))
    priorities = [m["priority_score"] for m in members if m.get("priority_score") is not None]
    with_pages = [m for m in members if m.get("gsc_top_page")]
    best_page = max(with_pages, key=lambda m: (m.get("gsc_clicks") or 0, m.get("gsc_impressions") or 0))["gsc_top_page"] if with_pages else None
    return {
        "cluster_id": cluster_id,
        "primary_keyword": group[0],
        "keyword_count": len(group),
        "cluster_volume": sum(volumes) if volumes else None,
        "avg_kd": round(sum(kds) / len(kds), 1) if kds else None,
        "dominant_intent": intents.most_common(1)[0][0] if intents else None,
        "serp_features": rows[group[0]].get("serp_features"),
        "gsc_best_page": best_page,
        "priority_score": sum(priorities) if priorities else None,
        "keywords": "; ".join(group),
        "secondary_keywords": "; ".join(r["keyword"] for r in secondary),
    }


def _pattern_rows(rows):
    by_pattern = {}
    for row in rows.values():
        if row.get("pattern") and (row.get("relevance") or 0) >= MIN_RELEVANCE_KEPT:
            by_pattern.setdefault(row["pattern"], []).append(row)
    found = []
    for pattern, members in by_pattern.items():
        members.sort(key=lambda r: (-(r.get("volume") if r.get("volume") is not None else -1), r["keyword"]))
        volumes = [m["volume"] for m in members if m.get("volume") is not None]
        kds = [m["kd"] for m in members if m.get("kd") is not None]
        intents = Counter(m["intent"] for m in members if m.get("intent"))
        found.append({
            "pattern": pattern,
            "keyword_count": len(members),
            "pattern_volume": sum(volumes) if volumes else None,
            "avg_kd": round(sum(kds) / len(kds), 1) if kds else None,
            "dominant_intent": intents.most_common(1)[0][0] if intents else None,
            "quick_wins": sum(1 for m in members if m.get("quick_win")),
            "keywords": "; ".join(m["keyword"] for m in members),
        })
    return sorted(found, key=lambda r: (-(r["pattern_volume"] or -1), r["pattern"]))


def _cell(value):
    if value is None:
        return ""
    if isinstance(value, set):
        return ";".join(sorted(value))
    return str(value)


def _csv(columns, rows):
    out = io.StringIO()
    writer = csv.writer(out, lineterminator="\n")
    writer.writerow(columns)
    for row in rows:
        writer.writerow([_cell(row.get(c)) for c in columns])
    return out.getvalue()


def _sort_key(row):
    return (row.get("relevance") == 0,
            -(row.get("priority_score") if row.get("priority_score") is not None else -1),
            -(row.get("volume") if row.get("volume") is not None else -1),
            -(row.get("labs_volume") or 0), row["keyword"])


def render(run):
    data = assemble(run)
    keyword_rows = sorted(data.rows.values(), key=_sort_key)
    cluster_rows = sorted((_cluster_row(cid, group, data.rows) for cid, group in data.clusters),
                          key=lambda r: (-(r["priority_score"] or -1), -(r["cluster_volume"] or -1), r["cluster_id"]))
    competitor_rows = sorted(data.competitors.values(), key=lambda r: -(r.get("etv") or 0))
    total = {"file": "TOTAL", "calls": sum(s["calls"] for s in data.sources),
             "cost_usd": round(sum(s["cost_usd"] for s in data.sources), 4)}
    return {
        "keywords.csv": _csv(KEYWORD_COLUMNS, keyword_rows),
        "clusters.csv": _csv(CLUSTER_COLUMNS, cluster_rows),
        "competitors.csv": _csv(COMPETITOR_COLUMNS, competitor_rows),
        "sources.csv": _csv(SOURCE_COLUMNS, [*data.sources, total]),
        "patterns.csv": _csv(PATTERN_COLUMNS, _pattern_rows(data.rows)),
    }


def kept_keywords(run, top=None):
    rows = [r for r in assemble(run).rows.values() if (r.get("relevance") or 0) >= MIN_RELEVANCE_KEPT]
    rows.sort(key=lambda r: (-(r.get("volume") if r.get("volume") is not None else r.get("labs_volume") or 0), r["keyword"]))
    return [r["keyword"] for r in (rows[:top] if top else rows)]


TABLE_KEYS = [("cluster_id", "clusters.csv"), ("domain", "competitors.csv"), ("file", "sources.csv"), ("keyword", "keywords.csv"),
              ("pattern", "patterns.csv")]
ORDINAL_HEADER = "#"
NUMERIC_CELL = re.compile(r"^[-+]?(?:US\$|NT\$|\$)?\d[\d,]*(?:\.\d+)?%?$")
SEPARATOR = re.compile(r"^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$")


def _cells(line):
    inner = line.strip().strip("|")
    return [c.strip().replace("`", "").strip("*").strip() for c in re.split(r"(?<!\\)\|", inner)]


def _tables(markdown):
    lines = markdown.splitlines()
    i = 0
    while i < len(lines) - 1:
        if lines[i].lstrip().startswith("|") and SEPARATOR.match(lines[i + 1]):
            header = [h.lower() for h in _cells(lines[i])]
            body, j = [], i + 2
            while j < len(lines) and lines[j].lstrip().startswith("|"):
                body.append((j + 1, _cells(lines[j])))
                j += 1
            yield header, body
            i = j
        else:
            i += 1


def _number(text):
    cleaned = re.sub(r"^[-+]?(US\$|NT\$|\$)", "", text).replace(",", "").rstrip("%")
    sign = -1 if text.startswith("-") else 1
    decimals = len(cleaned.split(".")[1]) if "." in cleaned else 0
    return sign * float(cleaned.lstrip("+-")), decimals


def _check_report(report, outputs):
    errors = []
    data = {name: list(csv.DictReader(io.StringIO(text))) for name, text in outputs.items()}
    for header, body in _tables(report.read_text()):
        key_column, source = next(((k, f) for k, f in TABLE_KEYS if k in header), (None, None))
        index = {}
        columns = set()
        if source:
            columns = set(data[source][0].keys()) if data[source] else set()
            normalize = norm if key_column == "keyword" else str
            index = {normalize(r[key_column]): r for r in data[source]}
        for line, cells in body:
            row = None
            if source:
                key_cell = dict(zip(header, cells)).get(key_column, "")
                row = index.get(normalize(key_cell))
                if row is None:
                    errors.append(f"report.md:{line}: {key_column} {key_cell!r} is not in {source}")
                    continue
            for column, cell in zip(header, cells):
                if column in (key_column, ORDINAL_HEADER) or not NUMERIC_CELL.match(cell):
                    continue
                if column not in columns:
                    errors.append(f"report.md:{line}: column {column!r} holds number {cell!r} that no CSV column backs; "
                                  f"use a column from {source or 'a keyed CSV'} or drop the number")
                    continue
                expected = row[column]
                if expected == "":
                    errors.append(f"report.md:{line}: {column} {cell!r} but {source} has no value")
                    continue
                shown, decimals = _number(cell)
                if abs(shown - float(expected)) > 0.5 * 10 ** -decimals + 1e-9:
                    errors.append(f"report.md:{line}: {column} {cell!r} but {source} has {expected}")
    return errors


def check(run):
    errors = []
    if not run.records():
        return [f"{run.raw_dir}: no API records; every number must come from a kwr.py fetch"]
    outputs = render(run)
    for name, text in outputs.items():
        path = run.root / name
        if not path.is_file() or path.read_text() != text:
            errors.append(f"{path}: stale or edited by hand; run `kwr.py build` and never edit it")
    report = run.root / "report.md"
    if not report.is_file():
        errors.append(f"{report}: missing; write the report from the template")
    else:
        errors += _check_report(report, outputs)
    return errors
