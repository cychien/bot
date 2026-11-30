#!/usr/bin/env python3
"""Keyword research state in the project's .seo/keywords/, built only from the raw records seo-data saved."""
from __future__ import annotations

import argparse
import sys
from pathlib import Path

SEO_DATA = Path(__file__).resolve().parents[2] / "seo-data" / "scripts"
if not (SEO_DATA / "seodata").is_dir():
    sys.exit(f"keyword-research needs the seo-data skill installed beside it (looked in {SEO_DATA.parent})")
sys.path.insert(0, str(SEO_DATA))

from kwrlib import build, free  # noqa: E402
from seodata.project import Project, now_iso  # noqa: E402

KEPT_FILE = "kept.txt"


def cmd_start(args):
    research = build.Research(Project.locate())
    settings = research.settings
    run = {"started": now_iso(), "mode": args.mode, "scope": args.scope, "seeds": args.seed or [], "competitors": args.competitor or []}
    settings["runs"] = [*settings.get("runs", []), run]
    settings["serp_min_overlap"] = args.serp_overlap
    research.save_settings(settings)
    print(f"recorded a {args.mode} run in {research.root / 'research.json'} ({len(settings['runs'])} runs so far)")


def cmd_build(args):
    research = build.Research(Project.locate())
    outputs = build.render(research)
    research.root.mkdir(parents=True, exist_ok=True)
    for name, text in outputs.items():
        (research.root / name).write_text(text)
    print(f"built {research.root}: {outputs['keywords.csv'].count(chr(10)) - 1} keywords, {outputs['clusters.csv'].count(chr(10)) - 1} clusters")


def cmd_kept(args):
    research = build.Research(Project.locate())
    keywords = build.kept_keywords(research, args.top)
    if not keywords:
        raise SystemExit(f"no keyword has relevance >= {build.MIN_RELEVANCE_KEPT} in judgments.csv; judge relevance first")
    path = Path(args.out) if args.out else research.root / KEPT_FILE
    path.write_text("\n".join(keywords) + "\n")
    print(f"wrote {len(keywords)} kept keywords to {path}")


def cmd_free_candidates(args):
    research = build.Research(Project.locate())
    found = free.pool(research)
    if not found:
        raise SystemExit("no free discovery records: fetch Search Console queries, Google Ads ideas, and autocomplete first")
    keywords = sorted(k for k in found if free.measurable(k))
    research.root.mkdir(parents=True, exist_ok=True)
    path = research.root / free.CANDIDATES_FILE
    path.write_text("\n".join(keywords) + "\n")
    by_source = {s: sum(1 for k in keywords if s in found[k]) for s in free.DISCOVERY.values()}
    print(f"wrote {len(keywords)} candidates to {path}: " + ", ".join(f"{n} from {s}" for s, n in by_source.items()))
    if len(keywords) < len(found):
        print(f"left out {len(found) - len(keywords)} over {free.MAX_CHARS} characters or {free.MAX_WORDS} words, which Google Ads cannot measure")


def cmd_free_rank(args):
    research = build.Research(Project.locate())
    candidates = free.rank(research)
    ranking, selection = research.root / free.RANKING_FILE, research.root / free.SELECTION_FILE
    ranking.write_text(free.ranking_csv(candidates))
    selection.write_text(free.selection_md(candidates, selection.read_text() if selection.is_file() else ""))
    counts = {}
    for candidate in candidates:
        counts[candidate.status] = counts.get(candidate.status, 0) + 1
    print(f"{len(candidates)} candidates: " + ", ".join(f"{n} {status}" for status, n in counts.items()))
    unmeasured = counts.get("not measured", 0)
    if unmeasured:
        print(f"{unmeasured} have no Google Ads volume on record: run `seo_data.py ads-metrics --keywords-file "
              f"{research.root / free.CANDIDATES_FILE}`")
    unrated = [c for c in candidates if c.status == "unrated"]
    if unrated:
        print(f"rate relevance in {research.root / 'judgments.csv'}, highest volume first (all {len(unrated)} in {ranking}):")
        for candidate in unrated[:args.show]:
            print(f"  {candidate.keyword}  {candidate.monthly_searches} searches  {';'.join(sorted(candidate.found_by))}")
    ranked = [c for c in candidates if c.status == free.RANKED][:free.TOP]
    if ranked:
        print(f"top {len(ranked)}, written to {selection}:")
    for c in ranked:
        print(f"  {c.rank}. {c.keyword}  {c.monthly_searches} searches  relevance {c.relevance}  score {c.score}  "
              f"{c.gsc_impressions} impressions")


def cmd_check(args):
    research = build.Research(Project.locate())
    errors = free.check(research) if args.free else build.check(research)
    for error in errors:
        print(error)
    if errors:
        raise SystemExit(1)
    if args.free:
        print(f"{research.root / free.SELECTION_FILE}: the ranking matches the API records and the pick is recorded")
    else:
        print(f"{research.root}: every number in report.md tables matches the API-derived CSVs")


def parser():
    p = argparse.ArgumentParser(prog="kwr.py", description=__doc__)
    sub = p.add_subparsers(dest="command", required=True)
    s = sub.add_parser("start", help="record what this research run covers")
    s.add_argument("--mode", choices=["scoped", "open"], required=True)
    s.add_argument("--scope", default="", help="the boundary in words, for scoped mode")
    s.add_argument("--seed", action="append")
    s.add_argument("--competitor", action="append")
    s.add_argument("--serp-overlap", type=int, default=3, help="shared top-10 pages that put two keywords in one cluster")
    s.set_defaults(func=cmd_start)
    s = sub.add_parser("build", help="rebuild the keyword CSVs from the project's raw records")
    s.set_defaults(func=cmd_build)
    s = sub.add_parser("kept", help="write the kept keywords (relevance 2-3), highest volume first, for seo_data.py --keywords-file")
    s.add_argument("--top", type=int)
    s.add_argument("--out")
    s.set_defaults(func=cmd_kept)
    s = sub.add_parser("free-candidates", help="pool the keywords Search Console, Google Ads ideas, and autocomplete returned "
                                               f"into {free.CANDIDATES_FILE}")
    s.set_defaults(func=cmd_free_candidates)
    s = sub.add_parser("free-rank", help=f"rank the candidates judged relevant into {free.SELECTION_FILE}, every candidate's "
                                         f"status into {free.RANKING_FILE}")
    s.add_argument("--show", type=int, default=20, help="unrated candidates to print")
    s.set_defaults(func=cmd_free_rank)
    s = sub.add_parser("check", help="verify the CSVs are fresh and every number in report.md tables matches them")
    s.add_argument("--free", action="store_true", help=f"check the free-source selection instead: {free.RANKING_FILE} and "
                                                       f"{free.SELECTION_FILE} fresh, a candidate ranked, and the pick recorded")
    s.set_defaults(func=cmd_check)
    return p


def main(argv=None):
    args = parser().parse_args(argv)
    args.func(args)
    return 0


if __name__ == "__main__":
    sys.exit(main())
