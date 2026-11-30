---
name: seo-review
description: Independent editor review of an SEO page by a fresh reviewer that did not write it - it reads the live or preview page at phone and desktop width and its raw HTML, scores it against the brief and the results page, finds the three defects that matter with the place, evidence, smallest fix, and what to preserve, and compares it block by block with the page it copied or replaced. Use it after a page is written or rewritten, when the seo-page skill reaches review, or when the user asks to review, critique, or audit the content of a page for SEO, even an existing page no skill wrote.
---

# SEO review

A green build only proves the URL exists. A writer reviewing its own page defends the choices it made and trusts its own summary of what it shipped, so the review runs in a fresh session that sees only the brief and the page, and turns taste into tickets the writer can act on.

`REVIEW` means `python3 <this skill's folder>/scripts/review.py`. Run it from the site's project.

## Steps

1. Run `REVIEW prompt <slug>` for a page in `.seo/pages/`, or `REVIEW prompt --url <url>` for any other page, adding `--parent <git:<rev>:<path> or URL>` when the page copied or replaced one and its page folder does not name it. A page that only borrowed a model page's layout has no parent. It sets up the report file and prints the reviewer's prompt with every field filled.
2. Give that prompt, unchanged, to a fresh subagent with no part of this conversation, and wait for its verdict. Keep the preview server running as a tracked background job and close your own browser session first, because guard refuses to spawn an agent while your earlier processes linger. Use a model family other than the writer's when one is available, because a different model misses different things.
3. Mandatory: run `../seo-review/scripts/review.py record`, adding the slug or `--file <report>` when the page is not the most recent one. It fails while the report is incomplete; send the gaps back to the reviewer, never fill them yourself. For a page folder it records the verdict, and a third failing review ends the repair loop: the page stays unpublished, and its defects go in the final output instead of a question to the user, so an unattended run still finishes.
4. Present the verdict and the defects as the reviewer wrote them. Keep a defect you disagree with in the report, with your reason beside it; never drop it.

## Output

Reply in the user's language with the verdict, the scores, each defect with its smallest fix and what to preserve, anything lost from the parent page, and the path of the report.
