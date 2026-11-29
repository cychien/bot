---
name: seo-tech-check
description: Technical SEO check of a page as Google receives it - the raw HTML a crawler gets without JavaScript (status, indexability, title and description, one H1, canonical, hreflang both ways, structured data, image alt text, content present without scripts), its place in the sitemap, the site's internal links pointing to it, its Google index status, and its mobile performance. Use it before asking Google to index a new or changed page, when a page does not rank or is not indexed, or when the user asks for a technical SEO check or audit of a URL, even without the word "technical".
---

# Technical SEO check

A page can look perfect in the browser and still reach Google as an empty shell, a duplicate, or an orphan, and nothing warns you. This skill checks what a crawler actually receives, with the evidence for each finding, so a fix targets the real defect.

`DATA` is the **seo-data** skill's CLI; `TECH` means `python3 <this skill's folder>/scripts/tech.py`. Run both from the site's project, whose `.seo/` must exist (the `seo-site` skill sets it up).

## Steps

1. Run `DATA inspect --url <url>` for a live page (free), so the check can report Google's index status and chosen canonical. Use the page's canonical URL exactly, trailing slash included, because Search Console treats any other spelling as a different, unknown URL. Skip it for a preview URL Google cannot see.
2. Run `TECH check <url>`, adding `--keyword <target keyword>` when the page has one, `--slug <page slug>` when the page belongs to a page folder in `.seo/pages/`, `--inbound` to count the site's pages linking to it (at least 5 should, from body text), and `--skip-sitemap` for a preview URL. A preview needs no special build: on an origin other than the site's, a canonical or hreflang that names the production address passes, hreflang alternates and linking pages are fetched from the preview, and `--inbound` also counts pages the preview's own sitemap lists, such as a hub added in the same change, so a missing link shows before publishing. It prints one line per check, saves the report, and exits 1 on any FAIL.
3. When a browser automation CLI is available (such as `npx -y chrome-devtools-axi lighthouse --device mobile`), run a Lighthouse audit on the page at phone width, because a page that jumps or crawls on a phone loses the visitors the rankings bring. When the audit has no performance category, measure in the page itself at 390 pixels with network and CPU throttled: layout shift summed from `layout-shift` entries without recent input, the last `largest-contentful-paint`, and the navigation entry's `loadEventEnd`. Write the scores and timings under a `## Mobile audit` heading at the end of the report; a rerun of `TECH check` keeps that section.
4. For each FAIL, name the fix from its evidence: the tag, header, or missing link at fault and where in the project it comes from. A page whose content is missing from the raw HTML is rendered by JavaScript and needs server rendering or prerendering before anything else matters. Report a WARN as advice, not a blocker.
5. When this check gates a page another skill is shipping, rerun `TECH check` after each fix until it exits 0; never edit the check or its thresholds to make a page pass.

## Output

Reply in the user's language with the URL checked, the FAIL and WARN lines with their evidence and the fix for each, Google's index status and canonical when inspected, the mobile audit when run, and the path of the saved report.
