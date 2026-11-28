# Keyword research: <topic>

<!-- Write in the user's language. Every number sits in a table keyed by keyword, cluster_id, pattern, domain, or file, under a column named as in the CSVs. Columns not in a CSV hold judgments in words. Delete these comments. -->

## Brief

- Market: <location name> (<location code>), <language>
- Mode: <scoped: the boundary | open>
- Site: <url or none>
- Goal: <what ranking should achieve for the business>
- Sources: <connected sources; missing ones and what the analysis lost>

## Recommendations

<!-- 3-5 actions in priority order, each naming its cluster_id and the page to create or change, and why it comes first. -->

1. 

## Priority clusters

| cluster_id | primary_keyword | cluster_volume | avg_kd | dominant_intent | priority_score | page | format |
|---|---|---|---|---|---|---|---|

## Quick wins

<!-- Keywords with quick_win = yes. Omit the section when Search Console is not connected, and say so in the brief. -->

| keyword | gsc_position | gsc_impressions | gsc_clicks | gsc_top_page | action |
|---|---|---|---|---|---|

## Clusters

<!-- One subsection per cluster worth acting on: intent as the SERP shows it, the format that ranks, click potential given SERP features, feasibility given who ranks, the page to target, any cannibalization, and the cluster's secondary_keywords the page should also cover. -->

### <cluster_id> <primary keyword>

| keyword | volume | kd | intent | relevance | business_value | priority_score |
|---|---|---|---|---|---|---|

## Patterns

<!-- Each pattern from patterns.csv: the template, and in words what every page in it must hold that only that page can say, which variants to build, and the pace (one page by hand first, the rest slowly). Omit the section when no pattern was found. -->

| pattern | keyword_count | pattern_volume | avg_kd | dominant_intent | unique per page | build first |
|---|---|---|---|---|---|---|

## Competitors

| domain | avg_position | etv | keywords_count | note |
|---|---|---|---|---|

## Seasonality

<!-- Keywords with seasonality_index of 1.5 or more, and when to publish. -->

| keyword | peak_month | seasonality_index | recent_vs_avg_pct | publish by |
|---|---|---|---|---|

## Data notes

<!-- Keywords whose Google Ads readings disagree (volume_gap_pct over 30), then the caveats: Google Ads volume is a rounded 12-month average that groups close variants; kd and intent are DataForSEO models; Search Console omits anonymized queries; relevance and business_value are judgments. -->

| keyword | ads_volume | dfs_ads_volume | volume_gap_pct |
|---|---|---|---|

## Sources

| file | source | operation | fetched_at | window | cost_usd |
|---|---|---|---|---|---|
