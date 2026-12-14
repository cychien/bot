---
name: seo-data
description: The shared data layer of the SEO skills - connects to Google Search Console, the Google Ads API, DataForSEO, and Google autocomplete, keeps the account credentials, saves every raw API response in the project's .seo/ folder, and puts every paid call behind the user's approval. Use it to connect or check those accounts (DataForSEO, Google Ads, Search Console), to create a project's .seo/ folder, to fetch search data any SEO task needs, or when another SEO skill points here, even if the user only asks why an SEO data source fails.
---

# SEO data

The other SEO skills fetch every number through this skill, so the credentials live in one place, money leaves through one gate, and every number traces to a saved response.

`DATA` below means `python3 <this skill's folder>/scripts/seo_data.py`. `DATA <command> -h` documents every command. Write every argument out in full, never through a shell variable or function, because the spend gate prices the exact command before it runs.

## Project

A site's SEO state lives in `.seo/` at its project root, committed with the project by default; a user who wants it local adds the line `/.seo/` to the repository's `.git/info/exclude`, which no commit carries, unlike `.gitignore`. `DATA` finds the nearest `.seo/` at or above the working directory, the way git finds `.git`, and in a linked worktree, which lacks an uncommitted `.seo/`, the one in the main checkout, and refuses to run without one, so one site's data never lands in another's. `DATA init --site <url>` creates it, with the market defaulting to Taiwan (`--location 2158`) and Traditional Chinese (`--language zh-TW`); `DATA config --set key=value` changes the site, market, device, Search Console property, or the project's Google Ads customer id.

- `.seo/config.json` holds those settings, and the Search Console property the first fetch detects.
- `.seo/raw/` holds every API response, one file per fetch, never edited. Each record carries its market, so changing the market starts a clean slate without deleting history.
- `.seo/budget.json` holds the spend budgets.

## Credentials

Account credentials come from, lowest precedence first: the `.env` beside this skill's `.env.example`, the project's `.seo/.env` (git-ignored; for a site that bills to its own accounts), then shell variables of the same names. Never print, copy, or ask the user to paste them into the conversation.

When the machine is connected to the gateway (`../guard/scripts/guard.py gateway status` says so), every DataForSEO call goes through it: the gateway holds the DataForSEO credentials, prices the call itself, and runs it only when the user approved that call with their passkey or allowed the autonomous run it belongs to. A held call first waits up to 45 seconds for the user's passkey (run on a bot's Sprite, the request also opens a card in that bot's chat) and goes on once they approve it, as the tools MCP server's `run` does, so give such a command a Bash timeout of at least two minutes; still unanswered, it fails with an approval link and a sentinel command that waits for the user's answer. Working with the user, hand them the link, start that wait in the background, and end your turn; it wakes you once they answer, so they never have to tell you, and on exit 0 you rerun the same command unchanged. In an autonomous run, never wait on a single call's link: do the work from free sources and say in the report what the paid data would have added. A held call that names the run's pending grant is the exception: wait for the grant in the background as the message says. guard's spend gate prices these calls at $0 and never asks in the conversation, because the gateway is the one place that approves them. Search Console and Google Ads go through the gateway too, free and without approval: it holds the Google OAuth client and refresh token and offers only read-only calls, so nothing on this machine can change the Ads account. Never set DATAFORSEO_* or the SEO_GOOGLE_CLIENT_* and SEO_GOOGLE_REFRESH_TOKEN credentials on a machine with a gateway, and never call these services by any other route.

1. Run `DATA doctor`. It names the credential files and the project in effect and checks the gateway or DataForSEO (one is required for paid data), the Google Ads API, and Search Console.
2. For anything missing or failing, walk the user through `references/setup.md` in their language, ending with the exact `connect` command for them to run with a `!` prefix (`--project` saves into the project's `.seo/.env`). An autonomous run cannot run `connect`: it carries on with the sources that work and lists each missing one with its `connect` command in the final report.

## Fetching

- Free: `gsc` (Search Console rows by any dimensions and window, optionally for one page), `inspect` (URL inspection: index status, canonicals, last crawl), `ads-ideas` and `ads-metrics` (Google Ads keyword planner; the volume of record), `autocomplete`.
- Paid (DataForSEO): `labs-ideas`, `labs-suggestions`, `labs-related`, `labs-ranked` (a competitor's keywords), `labs-competitors`, `labs-page-keywords` (what a ranking page also ranks for), `labs-difficulty`, `labs-intent`, `dfs-volume` (the Google Ads cross-check), and `serp` (live results with real URLs).
- Commands that take keywords accept `--keyword` (repeatable) or `--keywords-file`. Pass `--stale-days <n>` on a refresh so keywords fetched within that window are not bought again.
- Commands that take seeds accept `--seed` (repeatable) or `--seeds-file` (one seed per line; text after a tab is a note). Run one command over all the seeds rather than one per seed: `ads-ideas --per-seed` asks for each seed's own ideas in that one command, `autocomplete --letters-for <seed>` adds the letter expansions for the seeds named, and `labs-ranked` takes a `--target` per domain.

## Spending

Every paid call goes through guard's spend gate, and follows the guard skill's "How an agent spends" rules. Never type an approval yourself or route around the gate.

- **Interactive.** With the user present; an autonomous run follows the next item instead. A paid call is denied with its price and a ticket id until the user sends a message that starts with `ok <id>`. Price the work, tell the user, and stop; once they approve, run the same command again, unchanged. Never choose a spending limit yourself, and never skip, shrink, or swap a paid call because of its price. For a series of paid calls, price the whole series first (`DATA estimate` for keyword research; the sum of the gate's quoted prices otherwise) and open a budget at exactly that estimate with `DATA budget start <estimate> --for "<what it pays for>"`, so the one approval covers the series the user was quoted. A call past it is refused: tell the user its price and stop. `DATA budget close` ends it.
- **Autonomous.** Nothing waits for the user over money: the gate itself approves a paid call while today's spend stays within the daily budget the user set (the user sets it with setup-config, `../setup-config/SKILL.md`; `guard.py spend today` shows what is left). A denied call means the day's budget cannot cover it: price a cheaper plan that still serves the task (fewer keywords, seeds, or SERPs; `--stale-days` to reuse what was fetched; the optional calls dropped) and run that, and when nothing fits, do the task from the free sources (`gsc`, `inspect`, `ads-ideas`, `ads-metrics`, `autocomplete`). Say in the report what the paid data would have added.

Without guard's hooks a paid call refuses to run; tell the user to install autorun's hooks (the `autorun` skill) or to run the command in their own terminal.
