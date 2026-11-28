---
name: seo-data
description: The shared data layer of the SEO skills - connects to Google Search Console, the Google Ads API, DataForSEO, and Google autocomplete, keeps the account credentials, saves every raw API response in the project's .seo/ folder, and puts every paid call behind the user's approval. Use it to connect or check those accounts (DataForSEO, Google Ads, Search Console), to create a project's .seo/ folder, to fetch search data any SEO task needs, or when another SEO skill points here, even if the user only asks why an SEO data source fails.
---

# SEO data

The other SEO skills fetch every number through this skill, so the credentials live in one place, money leaves through one gate, and every number traces to a saved response.

`DATA` below means `python3 <this skill's folder>/scripts/seo_data.py`. `DATA <command> -h` documents every command. Write every argument out in full, never through a shell variable or function, because the spend gate prices the exact command before it runs.

## Project

A site's SEO state lives in `.seo/` at its project root, committed with the project by default; a user who wants it local adds `.seo/` to `.gitignore`. `DATA` finds the nearest `.seo/` at or above the working directory, the way git finds `.git`, and refuses to run without one, so one site's data never lands in another's. `DATA init --site <url>` creates it, with the market defaulting to Taiwan (`--location 2158`) and Traditional Chinese (`--language zh-TW`); `DATA config --set key=value` changes the site, market, device, Search Console property, or the project's Google Ads customer id.

- `.seo/config.json` holds those settings, and the Search Console property the first fetch detects.
- `.seo/raw/` holds every API response, one file per fetch, never edited. Each record carries its market, so changing the market starts a clean slate without deleting history.
- `.seo/budget.json` holds the spend budgets.

## Credentials

Account credentials come from, lowest precedence first: the `.env` beside this skill's `.env.example`, the project's `.seo/.env` (git-ignored; for a site that bills to its own accounts), then shell variables of the same names. Never print, copy, or ask the user to paste them into the conversation.

1. Run `DATA doctor`. It names the credential files and the project in effect and checks DataForSEO (required for paid data), the Google Ads API, and Search Console.
2. For anything missing or failing, walk the user through `references/setup.md` in their language, ending with the exact `connect` command for them to run with a `!` prefix (`--project` saves into the project's `.seo/.env`).

## Fetching

- Free: `gsc` (Search Console rows by any dimensions and window, optionally for one page), `inspect` (URL inspection: index status, canonicals, last crawl), `ads-ideas` and `ads-metrics` (Google Ads keyword planner; the volume of record), `autocomplete`.
- Paid (DataForSEO): `labs-ideas`, `labs-suggestions`, `labs-related`, `labs-ranked` (a competitor's keywords), `labs-competitors`, `labs-page-keywords` (what a ranking page also ranks for), `labs-difficulty`, `labs-intent`, `dfs-volume` (the Google Ads cross-check), and `serp` (live results with real URLs).
- Commands that take keywords accept `--keyword` (repeatable) or `--keywords-file`. Pass `--stale-days <n>` on a refresh so keywords fetched within that window are not bought again.

## Spending

Every paid call goes through guard's spend gate: it is denied with its price and a ticket id until the user sends a message that starts with `ok <id>`. When a call is denied, tell the user the price and stop; once they approve, run the same command again, unchanged. Never type the approval yourself or route around the gate.

For a series of paid calls, price it first (`DATA estimate` for keyword research), tell the user the total, and open a budget with `DATA budget start <usd> --for "<what it pays for>"`: the user then approves the budget once, calls within it run, and one past it is refused until the user agrees to a new one. `DATA budget close` ends it. Without guard's hooks a paid call refuses to run; tell the user to install autorun's hooks (the `autorun` skill) or to run the command in their own terminal.
