#!/usr/bin/env python3
# guard: spend-gate
"""Weekly Search Console review: the last 28 days against the 28 before, fetched through seo-data (free) unless already
saved, written to .seo/monitor/<date>.md, with the day-14 and day-28 checks of new pages recorded in their page.json."""
from __future__ import annotations

import argparse
import csv
import datetime as dt
import io
import json
import sys
from pathlib import Path

SEO_DATA = Path(__file__).resolve().parents[2] / "seo-data" / "scripts"
if not (SEO_DATA / "seodata").is_dir():
    sys.exit(f"seo-monitor needs the seo-data skill installed beside it (looked in {SEO_DATA.parent})")
sys.path.insert(0, str(SEO_DATA))

from seodata import commands, spend  # noqa: E402
from seodata.http import ApiError  # noqa: E402
from seodata.project import Project  # noqa: E402
from seodata.records import clean_url  # noqa: E402

GSC_LAG_DAYS = 3
WAIT_AFTER_EDIT_DAYS = 60
POSITION_MOVE = 1.0
FOLLOW_UPS = (14, 28)
TOP = 10
DIMENSIONS = ("page", "query")


def windows(days, today=None):
    end = (today or dt.date.today()) - dt.timedelta(days=GSC_LAG_DAYS)
    current = (end - dt.timedelta(days=days - 1), end)
    previous = (current[0] - dt.timedelta(days=days), current[0] - dt.timedelta(days=1))
    return current, previous


def _record(project, dims, window):
    for _, record in reversed(project.records("gsc", dims)):
        meta = record["meta"]
        if (meta.get("start_date"), meta.get("end_date")) == tuple(d.isoformat() for d in window) and not meta.get("page"):
            return record
    return None


def _records(project, current, previous):
    """The page and query records of both windows, fetching from Search Console only the ones not saved yet."""
    found, fetched = {}, 0
    for dims in DIMENSIONS:
        for label, window in (("now", current), ("before", previous)):
            record = _record(project, dims, window)
            if not record:
                try:
                    path, _ = commands.fetch_gsc(project, [dims], *window)
                except ApiError as e:
                    raise SystemExit(f"could not fetch Search Console {dims} rows for {window[0]}..{window[1]}, so no report "
                                     f"was written: {e}") from None
                record, fetched = json.loads(path.read_text()), fetched + 1
            found[(dims, label)] = record
    return found, fetched


def _rows(record):
    rows = {}
    for call in record["calls"]:
        for row in call["response"].get("rows") or []:
            key = clean_url(row["keys"][0]) if row["keys"][0].startswith("http") else row["keys"][0]
            rows[key] = {"clicks": int(row.get("clicks", 0)), "impressions": int(row.get("impressions", 0)),
                         "ctr_pct": round(float(row.get("ctr", 0)) * 100, 2), "position": round(float(row.get("position", 0)), 1)}
    return rows


def _totals(rows):
    clicks = sum(r["clicks"] for r in rows.values())
    impressions = sum(r["impressions"] for r in rows.values())
    position = sum(r["position"] * r["impressions"] for r in rows.values()) / impressions if impressions else 0
    return {"clicks": clicks, "impressions": impressions, "ctr_pct": round(clicks / impressions * 100, 2) if impressions else 0,
            "position": round(position, 1)}


def diagnose(now, before):
    if before["position"] and now["position"] - before["position"] > POSITION_MOVE:
        return "ranking dropped: improve the page"
    if now["ctr_pct"] < before["ctr_pct"] and abs(now["position"] - before["position"]) <= POSITION_MOVE:
        return "CTR dropped at the same rank: the title, or an AI answer above it"
    return "fewer searches: demand fell"


def _table(columns, rows):
    head = "| " + " | ".join(columns) + " |\n|" + "---|" * len(columns) + "\n"
    return head + "".join("| " + " | ".join(str(r.get(c, "")) for c in columns) + " |\n" for r in rows)


def _inventory(project):
    path = project.root / "inventory.csv"
    return {clean_url(r["url"]): r for r in csv.DictReader(io.StringIO(path.read_text()))} if path.is_file() else {}


def follow_ups(project, pages_now, today):
    """(rows, unlisted): page folders whose day-14 or day-28 check is due, recorded from the current window, and the
    published pages whose page.json names no live URL to check."""
    due, unlisted = [], []
    for page_json in sorted((project.root / "pages").glob("*/page.json")):
        page = json.loads(page_json.read_text())
        if not page.get("published"):
            continue
        if not page.get("url"):
            unlisted.append(page_json.parent.name)
            continue
        age = (today - dt.date.fromisoformat(page["published"])).days
        checks = page.setdefault("checks", {})
        for day in FOLLOW_UPS:
            if age >= day and not checks.get(f"day{day}"):
                metrics = pages_now.get(clean_url(page["url"]), {"clicks": 0, "impressions": 0, "ctr_pct": 0, "position": 0})
                checks[f"day{day}"] = {"date": today.isoformat(), **metrics}
                due.append({"page": page_json.parent.name, "url": page["url"], "check": f"day {day}", **metrics})
        page_json.write_text(json.dumps(page, ensure_ascii=False, indent=1) + "\n")
    return due, unlisted


def cmd_report(args):
    project = Project.locate()
    today = dt.date.today()
    current, previous = windows(args.days, today)
    found, fetched = _records(project, current, previous)
    pages_now, pages_before = _rows(found[("page", "now")]), _rows(found[("page", "before")])
    queries_now, queries_before = _rows(found[("query", "now")]), _rows(found[("query", "before")])
    inventory = _inventory(project)
    zero = {"clicks": 0, "impressions": 0, "ctr_pct": 0, "position": 0}

    totals = [{"window": f"{w[0]}..{w[1]}", **_totals(rows)} for w, rows in ((current, pages_now), (previous, pages_before))]
    lost = []
    for url in set(pages_now) | set(pages_before):
        now, before = pages_now.get(url, zero), pages_before.get(url, zero)
        if now["clicks"] < before["clicks"]:
            lost.append({"page": url, "clicks_before": before["clicks"], "clicks_now": now["clicks"], "position_before": before["position"],
                         "position_now": now["position"], "ctr_before": before["ctr_pct"], "ctr_now": now["ctr_pct"],
                         "diagnosis": diagnose(now, before)})
    lost.sort(key=lambda r: r["clicks_now"] - r["clicks_before"])
    gained = sorted(({"page": url, "impressions_before": pages_before.get(url, zero)["impressions"], "impressions_now": r["impressions"],
                      "position_now": r["position"]} for url, r in pages_now.items()
                     if r["impressions"] > pages_before.get(url, zero)["impressions"]),
                    key=lambda r: r["impressions_before"] - r["impressions_now"])
    entered = sorted(({"query": q, "position_before": queries_before.get(q, {}).get("position", "-"), "position_now": r["position"],
                       "impressions_now": r["impressions"]} for q, r in queries_now.items()
                      if r["position"] <= 10 and (q not in queries_before or queries_before[q]["position"] > 10)),
                     key=lambda r: -r["impressions_now"])
    recent = []
    for url, row in inventory.items():
        edited = row.get("last_edited") or ""
        if edited and (today - dt.date.fromisoformat(edited[:10])).days < WAIT_AFTER_EDIT_DAYS:
            recent.append({"page": url, "last_edited": edited[:10]})
    due, unlisted = follow_ups(project, pages_now, today)

    sections = [f"# Search Console review {today}\n",
                f"Current window {current[0]}..{current[1]} against {previous[0]}..{previous[1]}. Numbers come from the saved records; "
                "the actions at the end are judgments.\n",
                "## Totals\n", _table(["window", "clicks", "impressions", "ctr_pct", "position"], totals),
                "## Pages that lost clicks\n", _table(["page", "clicks_before", "clicks_now", "position_before", "position_now", "ctr_before",
                                                         "ctr_now", "diagnosis"], lost[:TOP]) if lost else "None.\n",
                "## Pages that gained impressions\n", _table(["page", "impressions_before", "impressions_now", "position_now"], gained[:TOP])
                if gained else "None.\n",
                "## Queries that entered the top 10\n", _table(["query", "position_before", "position_now", "impressions_now"], entered[:TOP])
                if entered else "None.\n",
                f"## Edited in the last {WAIT_AFTER_EDIT_DAYS} days: wait\n", _table(["page", "last_edited"], recent) if recent else "None.\n",
                "## Follow-ups recorded\n", _table(["page", "url", "check", "clicks", "impressions", "position"], due) if due else "None.\n",
                *(["## Published pages with no live URL\n", "".join(
                    f"- {slug}: run the seo-page skill's `publish.py landed {slug} --url <live url>`, or set `url` in its page.json\n"
                    for slug in unlisted)] if unlisted else []),
                "## Actions\n", "<!-- Five actions ranked by business value, each naming its page or query and the evidence above. -->\n"]
    folder = project.root / "monitor"
    folder.mkdir(parents=True, exist_ok=True)
    path = folder / f"{today}.md"
    path.write_text("\n".join(sections))
    print(f"fetched {fetched} of {len(found)} Search Console records, reused the rest from .seo/raw/")
    print(f"wrote {path}: {len(lost)} pages lost clicks, {len(gained)} gained impressions, {len(entered)} queries entered the top 10, "
          f"{len(recent)} recently edited, {len(due)} follow-ups recorded")


def parser():
    p = argparse.ArgumentParser(prog="monitor.py", description=__doc__)
    sub = p.add_subparsers(dest="command", required=True)
    s = sub.add_parser("report", help="fetch the windows not saved yet (free) and write .seo/monitor/<date>.md")
    s.add_argument("--days", type=int, default=28)
    s.set_defaults(func=cmd_report)
    return p


def main(argv=None):
    args = parser().parse_args(argv)
    if spend.estimating():
        spend.require(0, "nothing", f"{args.command} is free")
    args.func(args)
    return 0


if __name__ == "__main__":
    sys.exit(main())
