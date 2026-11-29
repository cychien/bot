---
name: seo-write
description: Write or rewrite an SEO page the way a senior SEO writer would, from its approved brief - an outline with a question and word budget per section, then the page's source in the project itself (metadata, structured data, components, the brand's real product facts and voice, calls to action), explanatory diagrams and real product screenshots as images, internal links from related pages, and a diff gate that catches anything a rewrite or copy dropped. Use it when a brief is approved, when the seo-page skill reaches writing, or when the user asks to write, rewrite, or optimize a page or article for search, even if they never say "SEO".
---

# SEO write

A page ranks and converts when it gives the searcher what they came for faster and better than the ten results already there, with proof only this site has. Write to that, inside the decisions the approved brief already made, so the writing never reopens the intent, the format, or the promise.

`WRITE` means `python3 <this skill's folder>/scripts/write.py`. Run it from the site's project; the page's files live in `.seo/pages/<slug>/`.

## Steps

1. Mandatory: run `../seo-write/scripts/write.py ready`, which fails until the page's brief is complete and final; when it fails, take the page through the `seo-brief` skill first. It checks the most recently updated page; pass the slug for another.
2. Read `brief.md`, `serp.md`, and `.seo/site.md`, then the model page and the project files "Stack and publishing" names, so the page is built the way the project builds pages: the same file format, layout, components, metadata fields, image handling, and URL scheme.
3. Write `.seo/pages/<slug>/outline.md` from `assets/outline-template.md`: the brief's sections in reading order, the question each answers, its word budget, its proof or image, and how its last line leads into the next section, because pages that read as stitched paragraphs lose readers between sections. Plan an image wherever it explains faster than text: a process, a comparison, a structure, numbers, or what the product looks like doing the job.
4. Mandatory: run `../seo-write/scripts/write.py outline` and fill every gap it names.
5. Write the page source, section by section within budget:
   - Answer what the searcher came for at the top, before any background. Give the main answer in a passage of two or three sentences that stands on its own, so a search result or an AI answer can quote it.
   - Use the primary keyword in the title, the one H1, and naturally in the first hundred words; use secondary keywords where they fit the sentence, never as a list. Write the title and description from the brief, for the click.
   - Bring the brand in where the product solves the searcher's problem, not in every paragraph: its exact name and terms from `site.md`, only capabilities `site.md` lists, its voice, and its calls to action. Be honest about what it does not do; that is what makes the rest believable.
   - Give every number, price, test, or customer claim a source the reader can check, and every price its check date; leave out any claim nobody can back. Add a FAQ only for questions the results page shows people ask.
   - Add structured data that matches what the page really shows, the canonical, and hreflang alternates when the site is multilingual.
6. Give the page its own share image (og:image), and any image its listing needs, such as a cover, the way `site.md` says under "Share image"; a page that shares the site's default image looks the same as every other link people paste. Make a cover with the `image-gen` skill as a professional visual designer would: the same art style as the site's existing covers, passed as style references, so the series reads as one; a color palette of its own, so each page is told apart; one visual metaphor for the page's question, readable at the size the listing shows it; no text. Generate three and keep the best. Then make the images: diagrams as SVG, or HTML rendered to PNG with a browser CLI such as `npx -y chrome-devtools-axi screenshot`; product screenshots of the real product, captured the same way, never mocked up. Put them where `site.md` says images go, with descriptive file names, alt text that says what the image shows, a caption, and width and height set so the layout does not shift.
7. Add the internal links: edit the five pages the brief names so a sentence in each body links here with a descriptive anchor, and link out to the next pages the reader needs.
8. When the page rewrites an existing page or copies one (a translation, a page split from another), run `WRITE diff-gate <slug> --old <the page it rewrites or copies: previous version as git:<rev>:<path>, or live URL> --new <source file>`. A new page that only borrows a model page's layout and components has no parent: skip this step, because the gate would list the model page's own content as lost and send the reviewer to compare against it. Restore everything it lists unless the brief removed it on purpose, and tell the user what was removed and why, because a copy that silently drops a quiz or a table loses the one thing the page had.
9. Run `WRITE claims <source file>` and confirm each line it lists against `site.md` or a source on the page.
10. Preview the page the way "Stack and publishing" says: a production build served from a server you start as a tracked background job (a background tool call that stays in the foreground, such as `python3 -m http.server <port> -d <build folder>`), never the user's own dev server, which a new file can leave stale, and never a server that detaches itself, which guard counts as a leftover and which blocks spawning the reviewer. Look at it at phone and desktop width, then run `WRITE mark <slug> --source <file> [--source <file> ...] --preview <url>`.

## Output

Reply in the user's language with the page's preview URL and source files, the images made and where, the five pages now linking in, the diff gate's result, any claim left out for lack of a source, and anything the brief promised that the page could not deliver.
