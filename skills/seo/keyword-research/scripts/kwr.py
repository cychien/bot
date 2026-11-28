#!/usr/bin/env python3
# guard: spend-gate
"""Keyword research data CLI. Every metric it reports comes from a saved API response under <run>/raw/."""
from __future__ import annotations

import argparse
import sys

from kwrlib import commands, spend
from kwrlib.http import ApiError
from kwrlib.store import BudgetError

DEFAULT_LOCATION = 2158
DEFAULT_LANGUAGE = "zh-TW"
PAID_COMMANDS = {"labs-ideas", "labs-suggestions", "labs-related", "labs-ranked", "labs-competitors", "labs-page-keywords",
                 "dfs-volume", "labs-difficulty", "labs-intent", "serp"}


def parser():
    p = argparse.ArgumentParser(prog="kwr.py", description=__doc__)
    sub = p.add_subparsers(dest="command", required=True)

    def command(name, fn, help_text, run=True):
        s = sub.add_parser(name, help=help_text, description=help_text)
        s.set_defaults(func=fn)
        if run:
            s.add_argument("--run", help="run folder; defaults to the newest under ./keyword-research/")
        return s

    def keyword_selection(s, top=False):
        group = s.add_mutually_exclusive_group(required=True)
        group.add_argument("--kept", action="store_true", help="keywords judged relevance >= 2 in judgments.csv")
        group.add_argument("--keyword", action="append", help="an explicit keyword; repeatable")
        if top:
            s.add_argument("--top", type=int, help="with --kept, only the N highest-volume keywords")

    s = command("connect", commands.cmd_connect, "store API credentials (the user runs this; it prompts)", run=False)
    s.add_argument("service", choices=["dataforseo", "google"])
    s.add_argument("--login", help="DataForSEO API login")
    s.add_argument("--client-secret", help="path of the Google OAuth desktop client JSON; defaults to the newest ~/Downloads/client_secret_*.json")
    s.add_argument("--customer-id", help="Google Ads customer id the keyword planner runs under")
    s.add_argument("--login-customer-id", help="manager account id, when access goes through one")

    command("doctor", commands.cmd_doctor, "show which data sources are connected and working", run=False)

    s = command("init", commands.cmd_init, "create a run folder with its brief", run=False)
    s.add_argument("--name", required=True)
    s.add_argument("--mode", choices=["scoped", "open"], required=True)
    s.add_argument("--scope", default="", help="the boundary in words, for scoped mode")
    s.add_argument("--seed", action="append")
    s.add_argument("--site")
    s.add_argument("--competitor", action="append", help="competitor domain; repeatable")
    s.add_argument("--location", type=int, default=DEFAULT_LOCATION, help="Google location code (2158 Taiwan)")
    s.add_argument("--language", default=DEFAULT_LANGUAGE, help="language code (zh-TW)")
    s.add_argument("--device", choices=["desktop", "mobile"], default="desktop")
    s.add_argument("--budget", type=float, required=True, help="DataForSEO spend cap in USD, from `kwr.py estimate`")
    s.add_argument("--serp-overlap", type=int, default=3, help="shared top-10 URLs that put two keywords in one cluster")
    s.add_argument("--dir")

    s = command("budget", commands.cmd_budget, "change the run's DataForSEO spend cap")
    s.add_argument("usd", type=float)

    command("status", commands.cmd_status, "show the run's records, spend, and progress")

    s = command("gsc", commands.cmd_gsc, "Search Console queries and query-page pairs for the site")
    s.add_argument("--days", type=int, default=90)
    s.add_argument("--max-rows", type=int, default=50000)
    s.add_argument("--property", help="Search Console property, such as sc-domain:example.com")

    s = command("estimate", commands.cmd_estimate, "price a whole run before starting it; spends nothing", run=False)
    s.add_argument("--seeds", type=int, required=True, help="seed keywords")
    s.add_argument("--heads", type=int, default=0, help="head terms expanded with suggestions and related searches")
    s.add_argument("--competitors", type=int, default=0, help="competitor domains mined with labs-ranked")
    s.add_argument("--kept", type=int, default=0, help="keywords expected to survive relevance judging")
    s.add_argument("--serp", type=int, default=0, help="live SERPs to fetch")
    s.add_argument("--page-keywords", type=int, default=0, help="first-result pages to mine with labs-page-keywords")

    s = command("autocomplete", commands.cmd_autocomplete, "Google autocomplete suggestions for each seed; free")
    s.add_argument("--seed", action="append")
    s.add_argument("--letters", action="store_true", help="also try the seed followed by each letter and digit")

    s = command("labs-ideas", commands.cmd_labs_ideas, "DataForSEO Labs keyword ideas from seeds")
    s.add_argument("--seed", action="append")
    s.add_argument("--limit", type=int, default=commands.LIMITS["labs-ideas"])

    s = command("labs-suggestions", commands.cmd_labs_suggestions, "DataForSEO Labs long-tail suggestions containing each seed")
    s.add_argument("--seed", action="append")
    s.add_argument("--limit", type=int, default=commands.LIMITS["labs-suggestions"])

    s = command("labs-related", commands.cmd_labs_related, "DataForSEO Labs related searches for each seed")
    s.add_argument("--seed", action="append")
    s.add_argument("--depth", type=int, default=1, choices=range(0, 5))
    s.add_argument("--limit", type=int, default=commands.LIMITS["labs-related"])

    s = command("labs-ranked", commands.cmd_labs_ranked, "keywords a competitor domain ranks for")
    s.add_argument("--target", action="append")
    s.add_argument("--limit", type=int, default=commands.LIMITS["labs-ranked"])

    s = command("labs-competitors", commands.cmd_labs_competitors, "domains that rank across the seeds' SERPs")
    s.add_argument("--seed", action="append")
    s.add_argument("--limit", type=int, default=commands.LIMITS["labs-competitors"])

    s = command("ads-ideas", commands.cmd_ads_ideas, "Google Ads keyword planner ideas")
    s.add_argument("--seed", action="append")
    s.add_argument("--url")
    s.add_argument("--site")
    s.add_argument("--limit", type=int, default=commands.LIMITS["ads-ideas"])

    s = command("ads-metrics", commands.cmd_ads_metrics, "Google Ads historical metrics, the volume of record")
    keyword_selection(s)

    s = command("dfs-volume", commands.cmd_dfs_volume, "Google Ads volume through DataForSEO, the cross-check")
    keyword_selection(s)

    s = command("labs-difficulty", commands.cmd_labs_difficulty, "DataForSEO keyword difficulty")
    keyword_selection(s)

    s = command("labs-intent", commands.cmd_labs_intent, "DataForSEO search intent")
    keyword_selection(s)

    s = command("serp", commands.cmd_serp, "live Google SERP for each keyword")
    keyword_selection(s, top=True)
    s.add_argument("--depth", type=int, default=10)

    s = command("labs-page-keywords", commands.cmd_labs_page_keywords,
                "other keywords the top-ranked page (skipping social and forum posts) ranks for: what Google treats as one page")
    keyword_selection(s, top=True)
    s.add_argument("--max-rank", type=int, default=5)
    s.add_argument("--url", help="the page to mine instead of the top-ranked one, for a single --keyword")
    s.add_argument("--attempts", type=int, default=commands.PAGE_ATTEMPTS, help="pages to try, best rank first, until the database knows one")
    s.add_argument("--limit", type=int, default=commands.LIMITS["labs-page-keywords"])

    command("build", commands.cmd_build, "rebuild keywords.csv, clusters.csv, competitors.csv, sources.csv from raw/")
    command("check", commands.cmd_check, "verify the CSVs are fresh and every number in report.md tables matches them")
    return p


def main(argv=None):
    args = parser().parse_args(argv)
    if spend.estimating() and args.command not in PAID_COMMANDS:
        spend.require(0, "nothing", f"{args.command} is free")
    try:
        args.func(args)
    except (ApiError, BudgetError) as e:
        print(str(e), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
