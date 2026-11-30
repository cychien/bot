---
name: seo-page
description: Produce one SEO page end to end, the way an agency would - brief it, write it in the project, check what Google receives, have a fresh reviewer judge it, repair locally for at most two rounds, publish, then verify the live page. Use it when the user wants a page or article that ranks for a keyword, wants to turn keyword research into pages, or asks to create, rewrite, or ship an SEO page, even if they only name the keyword or the topic.
---

# SEO page

One page, five jobs: the strategist decides what it is for, the writer builds it, the technical check proves Google can read it, a fresh editor judges it, and only then does it go live. Each job is its own skill with its own file and gate in `.seo/pages/<slug>/`, so a stalled run resumes from the files, and nothing ships on the writer's word.

`DATA` is the **seo-data** skill's CLI; `PUBLISH` means `python3 <this skill's folder>/scripts/publish.py`. Run both from the site's project.

## Steps

1. Mandatory: run `../seo-site/scripts/seo_site.py check`, and complete the profile with the `seo-site` skill when it fails.
2. Follow the `seo-brief` skill for the keyword, through the final brief. For a site in several languages, each language's page is its own page folder with its own brief, because searchers in each language type and expect different things.
3. Follow the `seo-write` skill to write the page and preview it.
4. Follow the `seo-tech-check` skill on the preview URL with `--slug <slug> --skip-sitemap --inbound --keyword <keyword>`, and fix every FAIL in the page's source until it passes, so a missing inbound link is fixed before publishing rather than after.
5. Follow the `seo-review` skill for the page, so a fresh reviewer judges it.
6. When the review fails, fix each defect with the smallest change it names, keep every approved decision and everything the defect says to preserve, rerun the technical check, and review again with a fresh reviewer. Two repair rounds at most: when the third review fails too, `review.py record` ends the loop and the page stays unpublished. Do not ask the user or wait; run step 7, whose check passes once the loop has ended, skip steps 8-9, and finish, listing each remaining defect, its evidence, and the smallest fix it names in the output, so the user decides what to do with the page.
7. Mandatory: run `../seo-review/scripts/review.py settled`, which passes once the review loop has an outcome: a passing review the source still matches, or spent repair rounds. It fails while the latest review did not pass or the source changed after it. Once a review passes, publish what it passed: any edit voids the pass and starts another round, so note its remaining defects in the report as follow-ups instead of editing the page.
8. Publish with `PUBLISH publish <slug> --command "<what makes a page live, from site.md>"`. It refuses while the review or technical check is missing or failing; working with the user, run it at once. Publishing cannot be undone, so an autonomous run publishes only when the user allowed this exact command line up front, with the `autorun` skill's `start --allow "<this command line>"` while they were still present. Otherwise it stops at ready to publish: skip step 9 and put the exact command in the output for the user to run. Report any element the diff gate listed as lost.
9. Once the page is live: run `../seo-site/scripts/seo_site.py inventory` so the inventory lists the new page and any page added with it, `DATA inspect --url <live url>`, then the `seo-tech-check` skill on the live URL with `--slug <slug> --inbound --keyword <keyword>`, and fix what it finds. Requesting indexing for the URL in Search Console is the user's to do, since no API can: list it in the output as their next step, never as a question.

## Output

Reply in the user's language with the live URL, the brief's target and promise, the review's verdict and the defects fixed, the technical check's result, the internal links added, the publish command run, and what the user still has to do (request indexing). An autonomous run that was not allowed to publish says so first: the page is ready to publish, with the preview URL and the exact publish command for the user to run. When the repair rounds ran out, say so first: the page is written but unpublished, with each remaining defect, its evidence, and its smallest fix, and the preview URL.
