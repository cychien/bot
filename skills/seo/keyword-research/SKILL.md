---
name: keyword-research
description: Professional SEO keyword research - discover, measure, cluster, and prioritize the keywords a site should target in a market, with every number pulled live from the Google Ads API, DataForSEO, Google Search Console, and Google autocomplete and checked against the saved API responses, and every paid call approved by the user first. Use whenever the user asks for keyword research, keyword ideas, search volume, keyword difficulty, topic clusters, keyword patterns, a content gap against competitors, or which pages or articles to create for SEO, or says 關鍵字研究, 關鍵字分析, 找關鍵字, 搜尋量, or SEO 內容規劃, even when they only name a topic, a product, or a site.
---

# Keyword research

Find the keywords a site should target in one market, grouped into the pages that should rank for them and ordered by opportunity. Work the way a senior SEO does: start from the business, let real search data decide, read the SERP before trusting any model, and show your sources.

`KWR` below means `python3 <this skill's folder>/scripts/kwr.py`. Run it from the user's project; it writes each run to `./keyword-research/<date>-<name>/`. `KWR <command> -h` documents every command. Write every argument out in full, never through a shell variable or function, because the spend gate prices the exact command before it runs.

## Data rules

The user acts on these numbers with budget and headcount, so a wrong number is worse than a missing one.

- Every metric (volume, difficulty, CPC, clicks, impressions, position, SERP results) comes from a `KWR` fetch. It saves the raw API response under `raw/`, and `KWR build` derives the CSVs from `raw/` alone. Never state a metric from memory, a blog, a screenshot, or an estimate: training data is stale and cannot be traced.
- Your own knowledge enters only as seeds, which are hypotheses the data then tests, and as judgments (relevance, business value, pattern, intent read from the SERP, page mapping), which the report labels as judgments.
- A missing source stays missing. Report what it would have added; never fill the gap.
- The volume of record is Google Ads API historical metrics. DataForSEO's Google Ads volume is the cross-check, and the fallback when Google Ads is not connected; `volume_source` says which one a row uses. DataForSEO Labs volume (`labs_volume`) is a modeled estimate: use it only to decide what to fetch next.
- DataForSEO costs money, and guard's spend gate puts the decision with the user: the first paid call of a run is denied with its price, the run's budget, and a ticket id, until the user sends a message starting with `spend ok <id>`; later calls within that budget run, and a call past it is denied again. When a call is denied, tell the user the price and budget and stop; once they approve, run the same command again, unchanged. Never type the approval yourself or route around the gate. Without guard's hooks a paid call refuses to run, so tell the user to install autorun's hooks (the `autorun` skill) or to run the command in their own terminal.
- Credentials live in the git-ignored `.env` in this skill's folder, and shell variables of the same names override it. Never print, copy, or ask the user to paste them into the conversation.

## Steps

1. Run `KWR doctor`. DataForSEO is required: if it is missing or failing, stop and walk the user through `references/setup.md` in their language, ending with the exact `connect` command for them to run with a `!` prefix. Google Ads and Search Console are optional: if either is missing, tell the user what the run loses (Google Ads: first-party volume and the cross-check; Search Console: quick wins and existing pages), point them to the setup doc, and continue.
2. Settle the brief from the conversation and the site, and ask only for what you cannot infer:
   - The offer, the audience, and the goal (sales, leads, signups, or awareness), because they decide relevance and business value.
   - The market: default Taiwan (`--location 2158`) and Traditional Chinese (`--language zh-TW`); confirm when the offer points elsewhere.
   - The mode. Scoped when the user names a topic, product line, seed list, URL, or site section: research only inside that boundary and record it with `--scope`. Open otherwise: discover where the site can win.
   - Known competitors.
   Read the site's main pages to learn its offer and vocabulary.
3. Price the run with `KWR estimate`, giving the seeds, head terms, competitors, kept keywords, SERPs, and first-result pages you plan. Tell the user the DataForSEO total and the budget it proposes, then run `KWR init` with that `--budget`. The spend gate asks the user to approve that budget at the first paid call.
4. If there is a site and Search Console is connected, run `KWR gsc`. Its queries show how searchers already find the site.
5. Write 10-30 seeds: head terms in the market's language as searchers type them. For zh-TW, use Taiwan vocabulary rather than mainland terms, and add the English, brand, or mixed-language terms locals actually search. Cover the category, the problems it solves, and its use cases. For a software product, also seed each page type buyers search, most purchase-ready first: alternatives to a competitor, comparisons (X vs Y), integrations with tools the product really connects to, constraints it truly meets (free, no card, open source), pricing, use cases, the problems it solves, and features it leads on. In scoped mode, take seeds only from inside the scope. In open mode, also seed from top Search Console queries and from competitors: run `KWR labs-competitors`, keep 2-4 domains that sell the same thing (not marketplaces, media, or wikis), and run `KWR labs-ranked --target <domain>` for each.
6. Expand: `KWR autocomplete` (free), `KWR labs-ideas`, `KWR labs-suggestions` for the 3-8 most important heads, `KWR labs-related` when adjacent topics matter, and with Google Ads connected `KWR ads-ideas` from the seeds and from the site (`--site <domain>` or `--url`). Then run `KWR build`.
7. Judge relevance in `<run>/judgments.csv` with columns `keyword,relevance,business_value,note,pattern`, on 0-3: 3 is the offer itself, 2 is a close fit the site can serve well, 1 is tangential, 0 is irrelevant. A keyword whose searcher needs something the product does not do gets 0 however close it sounds, because a page that promises what the product cannot deliver ranks for nobody who buys. Give 0 to anything outside a scoped run's boundary, and to competitor brand terms unless the user wants comparison pages. Rate keywords in `keywords.csv` order (highest `labs_volume` first until judged) until the rest have too little volume to matter for this site, and rate every keyword with `gsc_impressions`. Unrated keywords drop out of the remaining steps.
8. Measure the kept keywords (relevance 2-3): `KWR ads-metrics --kept`, `KWR dfs-volume --kept`, `KWR labs-difficulty --kept`, then `KWR build`. Where `volume_gap_pct` exceeds 30, the two Google Ads readings disagree: keep the volume of record and flag the keyword in the report.
9. Fetch live SERPs with `KWR serp --kept`, adding `--top <n>` when there are more than about 150 kept keywords. Keywords that share at least `serp_min_overlap` (default 3) of their top-10 URLs land in one cluster, because Google already ranks the same pages for them, so one page should target them all. Then run `KWR labs-page-keywords --keyword <primary keyword>` for the primary keyword of the biggest cluster: it lists the other keywords the top-ranked page (skipping social and forum posts) already ranks top 5 for, trying the next ranked page when DataForSEO does not track one, and `clusters.csv` adds them as `secondary_keywords`, the full set that page should cover. Its database misses many pages in smaller markets, so run it for the other clusters only when this first one found keywords. Run `KWR build`.
10. Analyze each cluster, highest `cluster_volume` first, from the CSV columns and the saved SERPs in `raw/*-serp.json`:
   - Intent from what ranks: product and category pages mean transactional, reviews and lists mean commercial, guides mean informational. When the SERP disagrees with the `intent` column, which is a model, the SERP wins.
   - The page format the SERP rewards, which is the format to build.
   - Click potential: `ai_overview`, `featured_snippet`, `local_pack`, `shopping`, and video results take clicks from organic listings.
   - Feasibility from `kd` and `serp_top_domains`: a top 3 of marketplaces, government sites, or large media is hard to break into, and a young site should start with the narrower, more specific clusters.
   - The page: optimize `gsc_best_page` when it matches the intent, otherwise plan a new page. A keyword with `gsc_page_count` of 2 or more and split clicks is cannibalized; recommend which page keeps it.
   - Timing: with `seasonality_index` at 1.5 or higher, publish two to three months before `peak_month`.
   Then fill `business_value` (0-3, how directly ranking would serve the goal) for every kept keyword, and run `KWR build`. `priority_score` is `volume × relevance/3 × business_value/3 × (100 - kd)/100`, blank while any input is missing. Rows with `quick_win` = yes rank 4-20 already and usually pay off first.
11. Find patterns: kept keywords with the same intent where only one slot changes and Google ranks the same kind of page for each, such as `[competitor] alternative`, `[A] vs [B]`, `[product] + [integration]`, or `[service] [city]`. Write the shared template in the `pattern` column of `judgments.csv` and run `KWR build`; `patterns.csv` totals each pattern over its kept rows. A pattern is a finding, not a plan to mass-produce pages: Google's spam policies target many near-identical pages (scaled content abuse, doorway pages), and a young site publishing many at once looks like exactly that. For each pattern, name what each page must hold that only it can say (real differences, its own screenshots, prices, or examples), keep only the variants the product truly serves, and recommend building one page by hand first and adding the rest slowly once it earns impressions.
12. Copy `assets/report-template.md` to `<run>/report.md` and fill it in the user's language. Put every number in a table whose key column is `keyword`, `cluster_id`, `pattern`, `domain`, or `file`, with metric columns named exactly as in the matching CSV (`keywords.csv`, `clusters.csv`, `patterns.csv`, `competitors.csv`, `sources.csv`). Prose may point at those numbers but never introduces one. A `#` column may number rows.
13. Mandatory: run `../keyword-research/scripts/kwr.py check`. It fails when a CSV is stale or edited by hand, or when a number in a report table does not match the CSVs. Fix the report, or rerun `KWR build`, and do not deliver until it passes.

## Output

Reply in the user's language with:

- The path to `report.md`, and the 3-5 actions you recommend first.
- The sources this run used, any that were missing and what that cost the analysis, the date range of the Search Console data, and the total DataForSEO spend against the approved budget.
- Every judgment the user should check: the relevance and business-value calls that moved the ranking most, the product-fit calls that removed keywords, cluster-to-page mappings, patterns and the variants kept, and keywords whose two Google Ads readings disagree.
- Any step you skipped, and why.
