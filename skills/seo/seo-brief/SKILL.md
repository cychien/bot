---
name: seo-brief
description: Plan one SEO page before anyone writes it - decide from Search Console and the site's inventory whether to optimize an existing page or create a new one, read the live top 10 for the target keyword, and write the page's brief (searcher, page type, promise, proof, title, sections, internal links) and results-page analysis (what to keep, what only this site can show). Use it when the user wants to rank for a keyword, plan a page or article, decide what to write next, or improve a page that ranks badly, or when the seo-page or seo-monitor skill sends a keyword here, even if they never say "brief".
---

# SEO brief

Most SEO pages fail before a word is written: the wrong intent, the wrong format, or a promise the product cannot keep, and better copy fixes none of those. The brief settles them from the data and the live results before any writing starts. Only spending waits for the user: everything else here runs on its own, so an unattended run finishes.

`DATA` is the **seo-data** skill's CLI; `BRIEF` means `python3 <this skill's folder>/scripts/brief.py`. Run both from the site's project; the page's files live in `.seo/pages/<slug>/`.

## Steps

1. Mandatory: run `../seo-site/scripts/seo_site.py check`, and when it fails, complete the profile with the `seo-site` skill first, because the brief's promise rests on its product facts.
2. Settle the target keyword from evidence, never from a guess, following `references/keyword-selection.md`: the keyword the user named, else the keyword research or a monitor report, else run the `keyword-research` skill, and only when the user declines its paid calls, the free-source procedure in that file. Pick a short ASCII slug for the page.
3. Run `BRIEF new <slug> --keyword <keyword>`.
4. Make sure the data is current, buying only what is stale: `DATA serp --keyword <keyword> --stale-days 7`, the keyword's metrics with `DATA ads-metrics` and `DATA labs-difficulty` (`--keyword <keyword> --stale-days 30`) when keyword research has not covered it, and `DATA gsc --dimensions query,page` (free). Optionally run `DATA labs-page-keywords --keyword <keyword>` for the top page's secondary keywords. Paid calls follow the **seo-data** skill's spending rules: never skip or swap a call for its price; tell the user the price and let them decide.
5. Run `BRIEF context <slug>` and follow its decision: when a page already ranks for or targets the keyword, rerun `BRIEF new <slug> --keyword <keyword> --action optimize --url <that page>`, because a second page would compete with the first.
6. Read the top results, the pages themselves not only their titles, and fill `serp.md`: the format Google rewards, the recurring sections, the proof they show, what all of them miss or leave out of date, any AI answer and the pages it cites, what to keep, and what only this site can add. Never copy a result's sentences, tables, or structure.
7. Fill `brief.md` from `serp.md` and `.seo/site.md`: one searcher and their task, the page type the results reward, a promise the product facts back, the proof that exists and the proof missing, a title with the keyword that fits a result line, sections in the order the searcher needs them with word budgets, and five inventory pages that will link here. When the product does not do what the searcher wants, stop and tell the user instead of briefing a page that would promise it.
8. Mandatory: run `../seo-brief/scripts/brief.py check` and fill every gap it names.
9. Show the user the brief in a few lines (target, action, page type, promise, title, sections, and any open question with the answer you chose), then run `BRIEF approve <slug>`, which records the brief as final without waiting. Settle open questions yourself from the data and `site.md`, and say which way you settled each. A user who later asks for changes gets them in the brief, and the page is written again from it.

## Output

Reply in the user's language with the brief's path, the create-or-optimize decision and its evidence, the page type and promise, the proof still missing, and each open question with the answer you chose.
