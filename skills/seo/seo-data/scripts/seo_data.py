#!/usr/bin/env python3
# guard: spend-gate
"""SEO data for the project in this folder: every fetch saves its raw API response under .seo/raw/, and every paid call
waits for the user's approval through guard's spend gate."""
from __future__ import annotations

import argparse
import sys

from seodata import commands, spend
from seodata.http import ApiError
from seodata.project import BudgetError

DEFAULT_LOCATION = 2158
DEFAULT_LANGUAGE = "zh-TW"
PAID_COMMANDS = {"labs-ideas", "labs-suggestions", "labs-related", "labs-ranked", "labs-competitors", "labs-page-keywords",
                 "dfs-volume", "labs-difficulty", "labs-intent", "serp"}


def parser():
    p = argparse.ArgumentParser(prog="seo_data.py", description=__doc__)
    sub = p.add_subparsers(dest="command", required=True)

    def command(name, fn, help_text):
        s = sub.add_parser(name, help=help_text, description=help_text)
        s.set_defaults(func=fn)
        return s

    def keyword_selection(s, stale=True):
        s.add_argument("--keyword", action="append", help="a keyword; repeatable")
        s.add_argument("--keywords-file", help="a file with one keyword per line")
        if stale:
            s.add_argument("--stale-days", type=int, help="skip keywords this command fetched within this many days")

    def seed_selection(s):
        s.add_argument("--seed", action="append", help="a seed keyword; repeatable")
        s.add_argument("--seeds-file", help="a file with one seed per line; anything after a tab on a line is a note")

    s = command("connect", commands.cmd_connect, "store account credentials (the user runs this; it prompts or opens a browser)")
    s.add_argument("service", choices=["dataforseo", "google"])
    s.add_argument("--login", help="DataForSEO API login")
    s.add_argument("--client-secret", help="path of the Google OAuth desktop client JSON; defaults to the newest ~/Downloads/client_secret_*.json")
    s.add_argument("--customer-id", help="Google Ads customer id the keyword planner runs under")
    s.add_argument("--login-customer-id", help="manager account id, when access goes through one")
    s.add_argument("--project", action="store_true", help="save into this project's .seo/.env instead of the skill's .env")

    command("doctor", commands.cmd_doctor, "show the credentials and project in effect and whether each source works")

    s = command("init", commands.cmd_init, "create .seo/ for the site in this folder")
    s.add_argument("--site", required=True)
    s.add_argument("--location", type=int, default=DEFAULT_LOCATION, help="Google location code (2158 Taiwan)")
    s.add_argument("--language", default=DEFAULT_LANGUAGE, help="language code (zh-TW)")
    s.add_argument("--dir", help="the project folder; defaults to this one")

    s = command("config", commands.cmd_config, "show or change the project's settings")
    s.add_argument("--set", action="append", metavar="KEY=VALUE")

    s = command("budget", commands.cmd_budget, "open, close, or show the budget one approval covers")
    s.add_argument("action", choices=["start", "close", "show"])
    s.add_argument("usd", type=float, nargs="?")
    s.add_argument("--for", dest="label", help="what the budget pays for")

    command("status", commands.cmd_status, "show the project, its budget, and its records")

    s = command("estimate", commands.cmd_estimate, "price a keyword research run before starting it; spends nothing")
    s.add_argument("--seeds", type=int, required=True, help="seed keywords")
    s.add_argument("--heads", type=int, default=0, help="head terms expanded with suggestions and related searches")
    s.add_argument("--competitors", type=int, default=0, help="competitor domains mined with labs-ranked")
    s.add_argument("--kept", type=int, default=0, help="keywords expected to survive relevance judging")
    s.add_argument("--serp", type=int, default=0, help="live SERPs to fetch")
    s.add_argument("--page-keywords", type=int, default=0, help="top pages to mine with labs-page-keywords")

    s = command("gsc", commands.cmd_gsc, "Search Console performance rows for the site; free")
    s.add_argument("--dimensions", default="query", help="comma-separated: query, page, date, device, country")
    s.add_argument("--days", type=int, default=90, help="the window ending three days ago, when no --start/--end")
    s.add_argument("--start", help="YYYY-MM-DD")
    s.add_argument("--end", help="YYYY-MM-DD")
    s.add_argument("--page", help="only rows for this page URL")
    s.add_argument("--max-rows", type=int, default=50000)
    s.add_argument("--property", help="Search Console property, such as sc-domain:example.com")

    s = command("inspect", commands.cmd_inspect, "Search Console URL inspection: index status, canonical, last crawl; free")
    s.add_argument("--url", action="append", required=True)
    s.add_argument("--property")

    s = command("autocomplete", commands.cmd_autocomplete, "Google autocomplete suggestions for each seed; free")
    seed_selection(s)
    s.add_argument("--letters", action="store_true", help="also try each seed followed by each letter and digit")
    s.add_argument("--letters-for", action="append", metavar="SEED", help="also try this seed followed by each letter and digit; repeatable")

    s = command("labs-ideas", commands.cmd_labs_ideas, "DataForSEO Labs keyword ideas from seeds")
    seed_selection(s)
    s.add_argument("--limit", type=int, default=commands.LIMITS["labs-ideas"])

    s = command("labs-suggestions", commands.cmd_labs_suggestions, "DataForSEO Labs long-tail suggestions containing each seed")
    seed_selection(s)
    s.add_argument("--limit", type=int, default=commands.LIMITS["labs-suggestions"])

    s = command("labs-related", commands.cmd_labs_related, "DataForSEO Labs related searches for each seed")
    seed_selection(s)
    s.add_argument("--depth", type=int, default=1, choices=range(0, 5))
    s.add_argument("--limit", type=int, default=commands.LIMITS["labs-related"])

    s = command("labs-ranked", commands.cmd_labs_ranked, "keywords a competitor domain ranks for")
    s.add_argument("--target", action="append", required=True)
    s.add_argument("--limit", type=int, default=commands.LIMITS["labs-ranked"])

    s = command("labs-competitors", commands.cmd_labs_competitors, "domains that rank across the seeds' SERPs")
    seed_selection(s)
    s.add_argument("--limit", type=int, default=commands.LIMITS["labs-competitors"])

    s = command("ads-ideas", commands.cmd_ads_ideas, "Google Ads keyword planner ideas from seeds, a page, or a site; free")
    seed_selection(s)
    s.add_argument("--per-seed", action="store_true", help="ask for each seed's ideas on its own instead of the seeds' shared ideas")
    s.add_argument("--url")
    s.add_argument("--site")
    s.add_argument("--limit", type=int, default=commands.LIMITS["ads-ideas"])

    s = command("ads-metrics", commands.cmd_ads_metrics, "Google Ads historical metrics, the volume of record; free")
    keyword_selection(s)

    s = command("dfs-volume", commands.cmd_dfs_volume, "Google Ads volume through DataForSEO, the cross-check")
    keyword_selection(s)

    s = command("labs-difficulty", commands.cmd_labs_difficulty, "DataForSEO keyword difficulty")
    keyword_selection(s)

    s = command("labs-intent", commands.cmd_labs_intent, "DataForSEO search intent")
    keyword_selection(s)

    s = command("serp", commands.cmd_serp, "live Google SERP for each keyword, with resolved result URLs")
    keyword_selection(s)
    s.add_argument("--depth", type=int, default=10)

    s = command("labs-page-keywords", commands.cmd_labs_page_keywords,
                "other keywords the top-ranked page (skipping social and forum posts) ranks for: what Google treats as one page")
    keyword_selection(s)
    s.add_argument("--max-rank", type=int, default=5)
    s.add_argument("--url", help="the page to mine instead of the top-ranked one, for a single --keyword")
    s.add_argument("--attempts", type=int, default=commands.PAGE_ATTEMPTS, help="pages to try, best rank first, until the database knows one")
    s.add_argument("--limit", type=int, default=commands.LIMITS["labs-page-keywords"])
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
