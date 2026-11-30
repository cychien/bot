"""The seo-brief skill's free-source keyword procedure: pool the keywords free tools returned, then rank the candidates
judged relevant by Google Ads volume. Relevance stays a judgment in judgments.csv; only the pooling and the arithmetic live here."""
from __future__ import annotations

import csv
import io
import re
from dataclasses import dataclass, field

from seodata.records import norm, requested_keywords

from . import build

DISCOVERY = {("google_ads", "keyword_ideas"): "google_ads_ideas", ("google_suggest", "autocomplete"): "google_autocomplete",
             ("gsc", "query"): "gsc"}
CANDIDATES_FILE = "free-candidates.txt"
RANKING_FILE = "free-ranking.csv"
SELECTION_FILE = "free-selection.md"
PICK_HEADING = "## Pick"
PICK_LINE = re.compile(rf"^{PICK_HEADING}\s*$", re.M)
COMMENT = re.compile(r"<!--.*?-->", re.S)
TOP = 10
MAX_CHARS = 80
MAX_WORDS = 10
RANKED = "ranked"
RANKING_COLUMNS = ["keyword", "status", "rank", "score", "monthly_searches", "relevance", "gsc_impressions", "found_by", "raw", "owner"]
SELECTION_COLUMNS = ["#", "keyword", "monthly_searches", "relevance", "gsc_impressions", "score", "found_by", "raw"]
PICK_TEMPLATE = (f"{PICK_HEADING}\n\n<!-- One line per row above on why it ranks there. Group keywords that are plainly one question "
                 "under the strongest, the rest becoming its secondary keywords. Then the pick and why it beats the runner-up. -->\n")


def measurable(keyword):
    return len(keyword) <= MAX_CHARS and len(keyword.split()) <= MAX_WORDS


def pool(research):
    """{keyword: sources that returned it} over the project's free discovery records in its market."""
    found = {}
    for _, record in research.records():
        source = DISCOVERY.get((record["source"], record["operation"]))
        if not source:
            continue
        for obs in build.observations(record):
            key = norm(obs.keyword)
            if key:
                found.setdefault(key, set()).add(source)
    return found


@dataclass
class Candidate:
    keyword: str
    found_by: set = field(default_factory=set)
    monthly_searches: int | None = None
    raw: str = ""
    measured_by_history: bool = False
    gsc_impressions: int = 0
    relevance: int | None = None
    owner: str = ""
    status: str = ""
    score: int | None = None
    rank: int | None = None


def _owners(project):
    path = project.root / "inventory.csv"
    owners = {}
    for row in csv.DictReader(io.StringIO(path.read_text())) if path.is_file() else []:
        for column in ("target_keyword", "top_query"):
            if (row.get(column) or "").strip():
                owners.setdefault(norm(row[column]), row["url"])
    return owners


def _measure(research, candidates):
    """Google Ads volume, the historical metrics over the ideas' own, and Search Console impressions; newest record wins."""
    for path, record in research.records():
        kind = (record["source"], record["operation"])
        history = kind == ("google_ads", "historical_metrics")
        if kind not in (("google_ads", "keyword_ideas"), ("google_ads", "historical_metrics"), ("gsc", "query")):
            continue
        measured = {}
        for obs in build.observations(record):
            candidate = candidates.get(norm(obs.keyword))
            if not candidate:
                continue
            if kind == ("gsc", "query"):
                candidate.gsc_impressions = obs.fields.get("gsc_impressions") or 0
            elif "ads_volume" in obs.fields:
                measured[candidate.keyword] = obs.fields["ads_volume"]
        if history:
            measured = {**{k: 0 for k in requested_keywords(record) if k in candidates}, **measured}
        for keyword, volume in measured.items():
            candidate = candidates[keyword]
            if history or not candidate.measured_by_history:
                candidate.monthly_searches, candidate.raw = volume, f"raw/{path.name}"
                candidate.measured_by_history = candidate.measured_by_history or history


def _status(candidate):
    if candidate.owner:
        return "owned by an inventory page"
    if candidate.monthly_searches is None:
        return "not measured"
    if not candidate.monthly_searches:
        return "no Google Ads volume"
    if candidate.relevance is None:
        return "unrated"
    if candidate.relevance < build.MIN_RELEVANCE_KEPT:
        return f"relevance below {build.MIN_RELEVANCE_KEPT}"
    return RANKED


def rank(research):
    """Every candidate with its status; the ranked ones numbered by monthly searches x relevance / 3, ties by impressions."""
    path = research.root / CANDIDATES_FILE
    if not path.is_file():
        raise SystemExit(f"no {path}; pool the candidates with `kwr.py free-candidates` first")
    candidates = {k: Candidate(k) for k in (norm(line) for line in path.read_text().splitlines()) if k}
    for keyword, sources in pool(research).items():
        if keyword in candidates:
            candidates[keyword].found_by = sources
    _measure(research, candidates)
    judgments, owners = build.read_judgments(research.root), _owners(research.project)
    for candidate in candidates.values():
        candidate.relevance = judgments.get(candidate.keyword, {}).get("relevance")
        candidate.owner = owners.get(candidate.keyword, "")
        candidate.status = _status(candidate)
        if candidate.status == RANKED:
            candidate.score = round(candidate.monthly_searches * candidate.relevance / 3)
    ranked = sorted((c for c in candidates.values() if c.status == RANKED), key=lambda c: (-c.score, -c.gsc_impressions, c.keyword))
    for number, candidate in enumerate(ranked, 1):
        candidate.rank = number
    rest = sorted((c for c in candidates.values() if c.status != RANKED),
                  key=lambda c: (c.status != "unrated", -(c.monthly_searches or 0), -c.gsc_impressions, c.keyword))
    return ranked + rest


def _value(candidate, column):
    value = getattr(candidate, column, None)
    if isinstance(value, set):
        return ";".join(sorted(value))
    return "" if value is None else str(value)


def ranking_csv(candidates):
    out = io.StringIO()
    writer = csv.writer(out, lineterminator="\n")
    writer.writerow(RANKING_COLUMNS)
    for candidate in candidates:
        writer.writerow([_value(candidate, c) for c in RANKING_COLUMNS])
    return out.getvalue()


def selection_md(candidates, previous):
    top = [c for c in candidates if c.status == RANKED][:TOP]
    head = ("# Free-source keyword selection\n\n"
            f"Written by `kwr.py free-rank` from the {len(candidates)} candidates in `{CANDIDATES_FILE}`; `{RANKING_FILE}` lists every "
            "candidate with its status. Ranked by monthly searches (Google Ads) x relevance / 3, ties broken by Search Console "
            f"impressions. A rerun rewrites everything above `{PICK_HEADING}`.\n\n")
    table = "| " + " | ".join(SELECTION_COLUMNS) + " |\n|" + "---|" * len(SELECTION_COLUMNS) + "\n"
    for candidate in top:
        cells = [str(candidate.rank)] + [_value(candidate, c) for c in SELECTION_COLUMNS[1:]]
        table += "| " + " | ".join(cells) + " |\n"
    if not top:
        table = "No candidate is ranked yet: rate relevance in `judgments.csv` first.\n"
    pick = PICK_LINE.search(previous)
    kept = previous[pick.start():] if pick else PICK_TEMPLATE
    return f"{head}{table}\n{kept}"


def check(research):
    """What keeps the free selection from being delivered: stale or hand-edited outputs, nothing ranked, or no pick."""
    candidates_file = research.root / CANDIDATES_FILE
    if not candidates_file.is_file():
        return [f"{candidates_file}: missing; pool the candidates with `kwr.py free-candidates`"]
    candidates = rank(research)
    errors = []
    ranking, selection = research.root / RANKING_FILE, research.root / SELECTION_FILE
    if not ranking.is_file() or ranking.read_text() != ranking_csv(candidates):
        errors.append(f"{ranking}: stale or edited by hand; run `kwr.py free-rank` and never edit it")
    text = selection.read_text() if selection.is_file() else ""
    if not text or text != selection_md(candidates, text):
        errors.append(f"{selection}: stale or edited by hand above {PICK_HEADING}; run `kwr.py free-rank`")
    if not any(c.status == RANKED for c in candidates):
        errors.append(f"no candidate is ranked; rate relevance in {research.root / 'judgments.csv'} and run `kwr.py free-rank`")
    pick = PICK_LINE.search(text)
    if not pick or not COMMENT.sub("", text[pick.end():]).strip():
        errors.append(f"{selection}: {PICK_HEADING} is empty; record why each row ranks where it does, then the pick and why")
    return errors
