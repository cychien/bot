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

from kwrlib import build  # noqa: E402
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


def cmd_check(args):
    research = build.Research(Project.locate())
    errors = build.check(research)
    for error in errors:
        print(error)
    if errors:
        raise SystemExit(1)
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
    s = sub.add_parser("check", help="verify the CSVs are fresh and every number in report.md tables matches them")
    s.set_defaults(func=cmd_check)
    return p


def main(argv=None):
    args = parser().parse_args(argv)
    args.func(args)
    return 0


if __name__ == "__main__":
    sys.exit(main())
