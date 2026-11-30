# Choosing the target keyword

A page's keyword comes from what searchers really typed, measured by a tool, never from what sounds plausible. Every keyword this file lets through traces to a saved response in `.seo/raw/`. A keyword you thought of is only ever a seed for a tool, never a candidate on its own.

`DATA` is the **seo-data** skill's CLI. Run it from the site's project.

## Where the keyword comes from, in order

1. The keyword the user named. Measure it with `DATA ads-metrics --keyword <keyword>` (free) so the brief cites its volume.
2. Keyword research already on disk: `.seo/keywords/keywords.csv`, the highest `priority_score` or a `quick_win` that no page in `.seo/inventory.csv` targets yet.
3. A `seo-monitor` report that names a keyword to act on.
4. None of these: run the `keyword-research` skill. Interactive, its first paid call stops with the price for the user to approve; autonomous, it runs within the daily budget.
5. The user declines the paid research or wants it later, or an autonomous run's daily budget cannot cover even a reduced run: follow the free-source procedure below.

## Free-source procedure

Every step uses free sources only (Search Console, the Google Ads keyword planner, Google autocomplete), and each saves its response in `.seo/raw/`. `KWR` is the `keyword-research` skill's `../keyword-research/scripts/kwr.py`, which does the pooling and the arithmetic; the judgments stay yours.

1. **Searches the site already gets.** Run `DATA gsc --dimensions query` and `DATA gsc --dimensions query,page`. Every query with impressions is a candidate.
2. **Seeds.** Write 10-30 seeds by the `keyword-research` skill's seed rules (its step 6): the category, the problems the product solves, its use cases, and for software the page types buyers search, as searchers type them in the market's language. Take each from a fact in `.seo/site.md` or a Search Console query, and save them with that source in `.seo/keywords/free-seeds.txt`, one `seed<TAB>source` per line. Seeds feed the tools; they are not candidates.
3. **Expand with the tools**, each in one command over every seed: `DATA ads-ideas --site <the site's domain> --seeds-file .seo/keywords/free-seeds.txt --per-seed` (the site's ideas and each seed's own), and `DATA autocomplete --seeds-file .seo/keywords/free-seeds.txt --letters-for <seed>`, with a `--letters-for` for each of the 3-5 seeds closest to the offer.
4. **Candidates.** Run `KWR free-candidates`: it writes `.seo/keywords/free-candidates.txt`, exactly the keywords those responses and the Search Console queries returned. Measure them all with `DATA ads-metrics --keywords-file .seo/keywords/free-candidates.txt` (free).
5. **Drop and list.** Run `KWR free-rank`. It sets aside every candidate a page in `.seo/inventory.csv` already targets or ranks for (its `target_keyword` or `top_query`), because a second page would compete with it, and every candidate with no Google Ads volume. It writes each candidate's status to `.seo/keywords/free-ranking.csv` and prints the unrated ones, highest volume first.
6. **Judge.** Rate relevance 0-3 in `.seo/keywords/judgments.csv` (columns `keyword,relevance,business_value,note,pattern`) by the `keyword-research` skill's rules (its step 8), in the order `free-rank` printed, until the rest have too little volume to matter: 0 when the searcher needs something the product does not do, or for a competitor's brand. Read the autocomplete responses in `.seo/raw/` for what else a term means; a bare term with several meanings (such as `utm`, which is also a virtual machine and a firewall) needs the qualified form (`utm 是什麼`) as the target, with the bare term as a secondary keyword.
7. **Rank.** Run `KWR free-rank` again. It drops anything rated below 2, ranks the rest by average monthly searches × relevance / 3 with ties broken by Search Console impressions, and writes the top 10 to `.seo/keywords/free-selection.md` with the `.seo/raw/` file each volume came from.
8. **Record** under `## Pick` in `free-selection.md` (a rerun keeps that section): one line per row on why it ranks there; the keywords that are plainly one question (`utm`, `utm 是什麼`, `utm 參數`) grouped under the strongest, the rest becoming its secondary keywords; then the pick and why it beats the runner-up. Run `KWR check --free`, which fails until the ranking is fresh and the pick is recorded.
9. **Pick.** Interactive: show the top 3-5 with their numbers and recommend one. Autonomous: take the top one and say so in the brief.

Say in the brief what this procedure could not measure: keyword difficulty and which keywords Google ranks the same pages for. The brief's live results page (its step 4) is the first look at competition, and the `keyword-research` skill adds the rest when the user runs it.
