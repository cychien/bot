---
name: seo-site
description: Set up and refresh a site's SEO profile in its project - the .seo/ folder, site.md with the business, product facts, brand voice, proof assets, house rules, and how the project builds and publishes pages, and inventory.csv listing every page with its sitemap and Search Console data. Use it before any other SEO work on a site that has no .seo/ yet, when another SEO skill asks for it, when the product, brand, or stack changes, or when the user asks what pages the site has or how they perform, even if they never say "inventory".
---

# SEO site profile

Every SEO skill reads two files this skill keeps: `.seo/site.md`, the facts a page may state and how pages get built, and `.seo/inventory.csv`, the pages that already exist. Getting them right once keeps every later brief, page, and review from inventing a feature, guessing a stack, or building a page the site already has.

`DATA` is the **seo-data** skill's CLI; `SITE` means `python3 <this skill's folder>/scripts/seo_site.py`. Run both from the site's project.

## Steps

1. Load the `seo-data` skill and run `DATA doctor`; Search Console is needed for the inventory's performance columns, and its absence is worth telling the user, not a reason to stop.
2. When the project has no `.seo/site.md`, run `SITE init --site <url>`, with the market flags when the site does not serve Taiwan in Traditional Chinese. Take the URL from the project's config or the user.
3. Fill `site.md` from evidence, in the user's language, naming each fact's source:
   - Read the project: its README, package manifest, framework config, content folders, and two or three existing pages, to fill "Stack and publishing" exactly, including the model page a writer should copy and what makes a page live.
   - Read the live site's main pages (home, product, pricing, about) for the offer, product facts, prices with today's check date, voice, and calls to action.
   - Ask the user only for what neither shows: usually the goal, the audience when the site is vague about it, what the product does not do, and which proof assets a page may use. In an autonomous run, infer each from the site and the project, route the ones you are unsure of through the `autorun` skill's `ask --kind direction`, write what it returns, and name the fact's source as inferred, so the user can correct it. Keep "House rules" and add the user's own.
4. Mandatory: run `../seo-site/scripts/seo_site.py check` and fill every gap it names, because the other skills stop on an incomplete profile.
5. With Search Console connected, run `DATA gsc --dimensions page` and `DATA gsc --dimensions query,page` (both free).
6. Run `SITE inventory`. It merges the sitemap and the newest Search Console data into `.seo/inventory.csv`, keeping the hand-kept columns (`target_keyword`, `cluster_id`, `page_type`, `status`, `last_edited`, `notes`) of pages it already listed.
7. Fill the hand-kept columns for pages that lack them: `target_keyword` from `top_query` or the page's title, `page_type` (home, product, category, article, tool, comparison, other), and `last_edited` from the project's git history when the page's source is in the repo.

On a refresh, skip what is still true: update `site.md` only where the product, prices, brand, or stack changed, and rerun steps 5 and 6.

## Output

Reply in the user's language with:

- What `site.md` now says about the offer, the product's limits, and how pages are built and published, with every fact you could not source and had to ask about.
- The inventory's size, its Search Console window, pages with impressions missing from the sitemap, and sitemaps that failed to load.
- That `.seo/` is meant to be committed with the project, and that adding the line `/.seo/` to `.git/info/exclude` keeps it local without committing an ignore rule.
