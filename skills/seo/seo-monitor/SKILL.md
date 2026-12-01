---
name: seo-monitor
description: Weekly SEO review of a site from Search Console - the last 28 days against the 28 before, which pages lost clicks and whether the ranking or the click-through fell, which pages gained impressions, which queries entered the top 10, which pages to leave alone after a recent edit, the day-14 and day-28 checks of newly published pages, and five actions ranked by business value, saved in .seo/monitor/. Use it every week (it can run on a schedule), or whenever the user asks how SEO is going, why traffic dropped, or what to work on next, even if they never say "monitor".
---

# SEO monitor

Google answers a change in weeks, so a weekly look at the same numbers is how SEO learns what worked. This review separates a lost ranking from a lost click-through, because they need opposite fixes, and keeps hands off pages still settling after an edit.

`DATA` is the **seo-data** skill's CLI; `MON` means `python3 <this skill's folder>/scripts/monitor.py`. Run both from the site's project; Search Console must be connected (`DATA doctor`).

## Steps

1. When `.seo/inventory.csv` is older than a week, refresh it with the `seo-site` skill's inventory step, so recent edits and new pages count.
2. When a page waits on a pull request (stage `pr-opened`, in a repository that lands through the `land` skill), first run the `seo-page` skill's `../seo-page/scripts/publish.py landed --all`, which marks each page whose pull request merged as published on the merge's date, so its day-14 and day-28 checks count from the day it went live. Then run `MON report`. It fetches, through seo-data and for free, the Search Console pages and queries of the current and previous windows that `.seo/raw/` does not hold yet, then writes `.seo/monitor/<date>.md` with the totals, the pages that lost clicks with a diagnosis, the pages that gained impressions, the queries that entered the top 10, the recently edited pages, and the follow-ups it recorded into each page's `page.json`. When a fetch fails, it writes no report and names the window.
3. Write the report's Actions section: five actions ranked by business value, not by traffic, each naming its page or query and the line of the report it rests on. A lost ranking calls for a better page (the `seo-brief` skill), a lost click-through at the same rank for a better title, unless an AI answer now sits above the result; a page that just entered the top 10 is the cheapest win, so queue it for a brief; a page edited in the last 60 days waits; a page that has had its brief for three months and still sits outside the top 3 needs links.
4. To run this every week, offer the user a schedule that runs this skill each Monday (in Claude Code, `/schedule`). In an autonomous run, state that offer in the report as a suggestion, never as a closing question.

## Output

Reply in the user's language with the path of the report, the totals' change, the five actions, and every follow-up recorded for a new page. Say when Search Console data is missing a window instead of reporting on half of it.
