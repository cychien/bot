---
name: seo-page
description: Produce one SEO page end to end, the way an agency would - brief it and get the user's approval, write it in the project, check what Google receives, have a fresh reviewer judge it, repair locally for at most two rounds, publish only with the user's approval, then verify the live page and schedule its day-14 and day-28 checks. Use it when the user wants a page or article that ranks for a keyword, wants to turn keyword research into pages, or asks to create, rewrite, or ship an SEO page, even if they only name the keyword or the topic.
---

# SEO page

One page, five jobs: the strategist decides what it is for, the writer builds it, the technical check proves Google can read it, a fresh editor judges it, and only then does it go live. Each job is its own skill with its own file and gate in `.seo/pages/<slug>/`, so a stalled run resumes from the files, and nothing ships on the writer's word.

`DATA` is the **seo-data** skill's CLI; `PUBLISH` means `python3 <this skill's folder>/scripts/publish.py`. Run both from the site's project.

## Steps

1. Mandatory: run `../seo-site/scripts/seo_site.py check`, and complete the profile with the `seo-site` skill when it fails.
2. Follow the `seo-brief` skill for the keyword, through the user's approval of the brief. For a site in several languages, each language's page is its own page folder with its own brief, because searchers in each language type and expect different things.
3. Follow the `seo-write` skill to write the page and preview it.
4. Follow the `seo-tech-check` skill on the preview URL with `--slug <slug> --skip-sitemap --keyword <keyword>`, and fix every FAIL in the page's source until it passes.
5. Follow the `seo-review` skill for the page, so a fresh reviewer judges it.
6. When the review fails, fix each defect with the smallest change it names, keep every approved decision and everything the defect says to preserve, rerun the technical check, and review again with a fresh reviewer. The review skill stops the loop after two repair rounds; then show the user the defects and ask.
7. Mandatory: run `../seo-review/scripts/review.py passed`, which fails when the latest review did not pass or the source changed after it.
8. Publish with `PUBLISH publish <slug> --command "<what makes a page live, from site.md>"`. It refuses while the review or technical check is missing or failing, and guard holds it until the user approves the command, the review, and any element the diff gate lists as lost; once they reply with the approval, run it again unchanged.
9. Once the page is live: run `DATA inspect --url <live url>`, then the `seo-tech-check` skill on the live URL with `--slug <slug> --inbound --keyword <keyword>`, and fix what it finds. Ask the user to request indexing for the URL in Search Console, since no API can.
10. Tell the user that the `seo-monitor` skill records the page's day-14 and day-28 Search Console checks on its weekly run, and that the first verdict on a page takes two to four weeks.

## Output

Reply in the user's language with the live URL, the brief's target and promise, the review's verdict and the defects fixed, the technical check's result, the internal links added, the publish command run, what the user still has to do (request indexing), and when the follow-up checks are due.
