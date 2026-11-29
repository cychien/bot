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

Every step uses free sources only (Search Console, the Google Ads keyword planner, Google autocomplete), and each saves its response in `.seo/raw/`.

1. **Searches the site already gets.** Run `DATA gsc --dimensions query` and `DATA gsc --dimensions query,page`. Every query with impressions is a candidate.
2. **Seeds.** Write 10-30 seeds by the `keyword-research` skill's seed rules (its step 6): the category, the problems the product solves, its use cases, and for software the page types buyers search, as searchers type them in the market's language. Take each from a fact in `.seo/site.md` or a Search Console query, and save them with that source in `.seo/keywords/free-seeds.txt`, one `seed<TAB>source` per line. Seeds feed the tools; they are not candidates.
3. **Expand with the tools.** Run `DATA ads-ideas --site <the site's domain>`, `DATA ads-ideas --seed <seed>` for each seed, and `DATA autocomplete --seed <seed>` for each seed, adding `--letters` for the 3-5 seeds closest to the offer.
4. **Candidates.** The pool is exactly the keywords those responses returned, plus the Search Console queries. Write them to `.seo/keywords/free-candidates.txt` and measure them all with `DATA ads-metrics --keywords-file .seo/keywords/free-candidates.txt` (free).
5. **Judge.** Rate each keyword's relevance 0-3 by the `keyword-research` skill's rules (its step 8): 0 when the searcher needs something the product does not do, or for a competitor's brand. Read the autocomplete responses for what else a term means; a bare term with several meanings (such as `utm`, which is also a virtual machine and a firewall) needs the qualified form (`utm 是什麼`) as the target, with the bare term as a secondary keyword.
6. **Drop** anything rated below 2, anything with no Google Ads volume, and anything a page in `.seo/inventory.csv` already targets or ranks for, because a second page would compete with it.
7. **Rank** by average monthly searches × relevance / 3, breaking ties with Search Console impressions. Group keywords that are plainly one question (`utm`, `utm 是什麼`, `utm 參數`) under the strongest, the rest becoming its secondary keywords.
8. **Record** `.seo/keywords/free-selection.md`: a table of the top 10 with keyword, monthly searches, relevance, the `.seo/raw/` file each came from, and one line on why; then the pick and why it beats the runner-up.
9. **Pick.** Interactive: show the top 3-5 with their numbers and recommend one. Autonomous: take the top one and say so in the brief.

Say in the brief what this procedure could not measure: keyword difficulty and which keywords Google ranks the same pages for. The brief's live results page (its step 4) is the first look at competition, and the `keyword-research` skill adds the rest when the user runs it.
