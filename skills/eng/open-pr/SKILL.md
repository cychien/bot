---
name: open-pr
description: "Shape a pull request the house way: a worktree off main, small ordered commits, a Conventional Commits title, a one-minute description, and failing checks listed on top so the pull request cannot merge. The land skill pushes, opens, and merges it. Use at the end of every engineering playbook, or for /open-pr."
disable-model-invocation: true
---

# Open a PR

Run at the end of every other engineering playbook. This skill shapes the commits, the title, and the description. It never pushes, opens, or merges.

**Who lands it.** The `land` skill owns the push, the pull request, and the merge, and its hooks deny `git push`, `gh pr create`, and `gh pr merge` in every session. Outside land mode, stop once the commits and the description are ready: the work stays committed on its branch, the reply says where, and nothing is asked of the user; an autonomous run in a repository without the land skill's setup ends the same way. `/open-pr` alone does not start land mode, so when the user typed it, end by saying that "開 PR", "ship it", or `/land` opens the pull request. In land mode (the user said commit, 開 PR, merge, ship, or `/land`, or an autonomous run works in a repository that ran setup), hand the title and the description to `python3 ../land/scripts/land.py next --title "<title>" --body-file <file>` and follow what it prints.

Paths like `../how/SKILL.md` point to skills installed beside this one, relative to this file's folder.

**Worktree.** Work from a git worktree off main. Subagents inherit it. Multiple subagents on the same branch each get their own worktree, or take turns in one, because the branch is not on the remote until the land skill pushes it. Dirty branch with unrelated work: patch out, fresh worktree, apply. Snarled worktree: reset from main, redo minimally.

**Commits.** Commit liberally. Rebase into small, ordered commits before opening PRs, unless the calling playbook keeps the commits as they were made (the feature and quick-feature skills do, because their review or their run on the real surface read that tree and a regroup would void it). Each commit is landable and ordered to tell the story. Amend when the fix belongs in a just-made commit. New commit when separable. Commit bodies don't restate the subject.

**PRs.** Confirm the **no-comments** skill (`../no-comments/SKILL.md`) ran on the diff before the verification freeze, and run it now only if it did not, because a pass after the freeze rewrites verified commits. Write every PR title, description, and commit body with the **technical-writing** skill (`../technical-writing/SKILL.md`) (every layer except Diátaxis, and apply the STE vocabulary rules: one word per action, keep articles, a plain verb over `-ing` where one works), then apply the **unslop** skill (`../unslop/SKILL.md`).

**Titles.** Conventional Commits `type(scope): subject`, no trailing period. Type such as `feat`, `fix`, `docs`, `refactor`, `test`, `chore`, or `perf`. Scope is the area, such as `autorun` or `cli`. Subject is short, imperative, and names a real symbol when one carries the change, for example `fix(autorun): ignore quoted trigger phrases`.

**Descriptions.** The PR body is a one-minute briefing, not a lab notebook, for a reviewer who has the diff. It says why the change exists, what it leaves out, what it could break, and how you proved it works. Write short, simple sentences with few identifiers, no walls of text. The body becomes the squash commit body, so keep that commit under about 40 lines. Use `##` headings, not bold lead-ins, in this order, and drop a section with nothing to say:

- `## Not ready to merge`: first, and only when the verification report has a FAIL or INCONCLUSIVE row. One bullet per such check: its id, what fails or what blocked it with the repro, and the next step you recommend, so the user sees at a glance why it must not land yet.
- `## Why`: the problem and approach, 1–3 short sentences. No SHAs, rebase genealogy, or "based on main" preamble.
- `## What changed`: 1–3 short bullets. Name a real symbol or path only when it carries the change. Name both sides of a rename or retarget.
- `## Scope`: always. 1–3 short items on what it covers and what it deliberately leaves out (a follow-up, a known gap). No symbols, paths, or file-by-file essay.
- `## Tradeoffs`: only rejected alternatives a reviewer would otherwise ask about. Skip when there was no real choice.
- `## Blast Radius`: 1–2 sentences on who or what it touches and why that is safe or risky. If main is red, state the cost of leaving it red.
- `## Verification`: 1–3 bullets, each a real run path and its outcome. Perf: one primary number with its unit, `before → after`, and a link to the arena directory for the rest. No sample-size methodology, run recitals, or metric tables. Name each usage-limit relaxation the run made: who replaced whom, for which limit.

Never write a `## Preview` section: the land skill adds it, with a link to a preview of the head commit, when the change touches the repository's design or content paths.

After the sections, attach videos or screenshots when they prove a claim. Full SHAs, arena lane recitals, lever-correction essays, file-by-file checklists, and "CLEAN" verdicts go in a linked artifact, not the body.

**Forge.** The land skill's CLI makes every write to a pull request, as the repository's bot. Read with the GitHub CLI (`gh pr view`, `gh pr checks`, `gh run view --log-failed`). Do not require Graphite (`gt`).

**Not ready to merge.** A PR whose report has a FAIL or INCONCLUSIVE row still opens, with the `## Not ready to merge` section, so the run ends instead of waiting on one check. The repository's `land/policy` check fails while the description holds that section, so the pull request cannot merge however green its CI is. When a later run turns every row PASS, pass the description without the section to `land.py next --title "<title>" --body-file <file>` again, and the check passes on its next run. A PR opened under the old rules may also carry the `do not merge` label, which keeps `land/policy` red just as the section does; no agent may remove it, so taking it off stays the user's, and the reply says so.

**Size, and no stacks.** Open one PR per feature carrying the executor's ordered commits, always against trunk. A phased feature opens one PR per phase and lands each before the next one opens: the land skill merges by squash and deletes the branch, which would break every PR stacked on it, so it holds a phase whose branch builds on an open pull request until that one merges. Build the next phase on the previous phase's branch meanwhile, and rebase it onto trunk once that one merged, before land pushes it. A commit that fixes something unrelated to the feature, such as a pre-existing bug fixed on sight, goes in its own PR on a branch cut from trunk, and comes off the feature branch, because it must land or roll back without the feature.

**Link.** Reply with each PR's link as `https://github.com/<owner>/<repo>/pull/<number>`.

**Readiness.** Every PR opens ready, never as a draft; the land skill opens it that way. Run `gh pr view <number>` before you refer to PR status.

**After it opens.** The land skill stewards the pull request to its end: it waits on CI with a sentinel, gives you at most two fix rounds for red CI, a conflict, or a review comment, updates a branch that fell behind, and parks the pull request when a third round would be needed. Do not watch or poll it by hand. Push back when feedback drifts from intent, with `land.py next --reply`.

A subagent never lands: only the lead's session runs `land.py next`. A subagent that prepares a PR runs the **interrogate** skill (`../interrogate/SKILL.md`) unless its playbook already had a fresh reviewer review the diff, confirms the **no-comments** pass ran, commits on the branch, and hands the title and the description back to the parent.
