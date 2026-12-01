---
name: land
description: Land finished work without the user - push and open the pull request as the bot, arm auto-merge behind the repository's server gate, deploy a preview for design and content changes, wait on CI with a sentinel, fix red CI, conflicts, and review comments for at most two rounds, park the pull request on the third, and keep watching one held for the user's review. Also puts the merge gate on a repository (`land.py setup`). Use when the user says commit and ship, open a PR, merge, or land it (開 PR, 發 PR), for /land and /land <pr>, to take over a pull request land opened, to set a repository up for landing, or to debug a landing.
---

# Land

Finished work reaches the default branch through one command, and stops exactly where a person must look: a change the site's visitors will see, and a pull request two fix rounds did not turn green. GitHub decides every merge. In a repository that ran setup, a ruleset nobody can bypass requires the repository's checks and `land/policy`, and auto-merge does the rest, so nothing in this skill merges and nothing an agent holds can. The bot that pushes is a GitHub App the user owns; the skills gateway holds its key and mints a write token only for a repository behind that ruleset.

`LAND` means `python3 <this skill's folder>/scripts/land.py`.

## When to land

Land when the user asks for it in their own words (commit and push, open a PR, merge, ship, `/land`), or when a task that told you to land is done. Otherwise finish the task without landing: leave the work uncommitted, or committed on its own branch, and say where it is. Hooks that enforce this come later; until then it is your discipline.

## Steps

1. Commit the work on a branch. Work left on the default branch is fine too: `next` moves it to a new branch first and asks you to commit there.
2. Write the pull request's title and description to a file, the way the open-pr skill (`../open-pr/SKILL.md`) says when it is installed: a Conventional Commits title, `##` sections in its order, `## Scope` always. Do not write a `## Preview` section; `next` owns it.
3. Run `LAND next --title "<title>" --body-file <file>`. To take over a pull request that is already open (one you or another session opened), run `LAND next <pr>` instead. Give it a ten minute timeout, because it deploys the preview itself.
4. Do the one thing it prints, then run `LAND next` again. Repeat until it prints a wait or an outcome.
   - **Commit needed.** It moved your work off the default branch, the tree has changes it will not land, or the pull request's branch moved on GitHub while you committed. Do what it says on the branch it names.
   - **Fix round 1 or 2.** Red CI (with the failing log's last lines), a conflict with the default branch, or a review comment. Fix the cause, commit on the pull request's branch, and run `next`. It adds an empty `land: fix round` receipt commit on top and pushes both together; that commit is how the round is counted, so leave it in place. Resolve a conflict with the merge it prints, never a rebase, because nothing here force-pushes. To answer a review comment in words instead of a change, pass `--reply <id>="<text>"` with the id it printed: the thread stays open for the user and no round is spent. Push back when a comment drifts from the change's intent.
   - **Waiting.** Start the sentinel line it prints as a background job of your own, exactly as printed. When the sentinel exits, run `LAND next` again. When it says the turn may end, end it: the pull request is held for the user's review, which can take days, and the watch wakes you for a comment, an approval, or the merge.
5. Stop at the outcome it prints.
   - **Merged.** GitHub merged it and deleted the branch. The repository's own deploy runs from the merge.
   - **Parked.** A third fix round would have been needed. The pull request carries the `land:parked` label and a comment that says what failed and what each round tried, auto-merge is off, and the user is requested as reviewer. Push nothing more. Put the pull request and the failure first in your reply.
   - **Local.** This repository has no server gate, so the work is committed on its branch and nothing was pushed. Give the user the `LAND setup` line it printed.
   - **Nothing.** The branch has no commit the default branch lacks.

A plan with phases lands one phase at a time. `next` opens a phase's pull request only after the one it builds on merged, and prints a wait on that one otherwise. There are no stacks.

## What `next` owns

You never do these by hand, and `next` does each one whenever the pull request needs it, so running it twice changes nothing:

- **The push and the pull request**, as the bot, so the user can approve with a real review.
- **Auto-merge**, squash, armed for the current head on every open pull request that is not parked.
- **The preview.** When the change touches the repository's design or content paths, it runs the repository's preview command (from the default branch's config, never your working tree) for the head commit and writes the link under `## Preview`. Pass `--preview-path /blog/<slug>` to link a page under it. A pull request that touches neither has no link.
- **The review request** to the user, for a held or parked pull request.
- **The branch update** when the default branch moved, which is not a fix round. A pull request held for the user is updated only once they approved it.
- **The fix-round count**, kept as receipt commits on the pull request's branch, so it survives the session, a crash, and a takeover, and squash merge keeps them off the default branch.

## The session's landing

`next` remembers the pull request it lands for your session in `~/.agents/land/sessions/` (`LAND_HOME` overrides it), so a bare `LAND next` finds it again; without that record it finds the pull request of the current branch. A session with no record at all, such as the user's own shell, works from the pull request alone. `LAND status` exits 0 when this session has no landing in flight, and `LAND status <pr> --json` tells any pull request's class and merge time. `--held-ok` also passes a held pull request whose watch still runs, for an autonomous run's check.

The record also carries what the user said, once the land-mode hooks write it: the word that started the landing, and a sentence that waives their review for one pull request, which `next` turns into the `land:no-review` label for that pull request only. You cannot add that label yourself, and it never covers a change to `.github/land.json` or a workflow. A session whose user said `/land off` gets no landing.

A repository whose config says `"mode": "local-merge"` (this skills repository) has no pull requests: `next` fast-forwards the default branch to your branch locally, and pushes it only when the user's word was push, merge, ship, or `/land`, or when you pass `--push` because the user said push. Otherwise it prints the push for the user.

## Setup, once per repository

1. In a checkout of the repository (or with `--repo <owner>/<name>`), run `LAND setup`. It changes nothing. It prints what it would set and, for a repository with no `.github/land.json` yet, a proposal: design and content globs from the repository's layout, the CI checks its pull requests already run, a preview command, and the owner as reviewer, written out as the exact `LAND setup --apply ...` line.
2. Setup is the user's command, because it changes repository-wide settings with their own `gh` login. Show them the plan and the line, and let them change any flag and run it. In an autonomous run, put the line in the final report instead and go on.
3. `--apply` reports each change as it makes it. A second run reports "Already set up, nothing to change."

What it sets: the `land` ruleset on the default branch (required checks that must be up to date, `land/policy` from GitHub Actions, squash only, resolved conversations, no deletion or force push, no bypass for anyone), auto-merge and branch deletion with squash as the only merge method, read-only workflow tokens, the labels `land:parked` and `land:no-review`, the `land-policy` workflow (the check) and the `land-refresh` workflow (which reruns it on a review, a label, or an edited description), and `.github/land.json`:

```json
{
  "version": 1,
  "mode": "gated",
  "design": ["app/**/*.css", "app/components/**"],
  "content": ["content/**"],
  "checks": ["test"],
  "reviewers": ["<owner>"],
  "preview": "npx vercel deploy --yes"
}
```

The preview command runs in the checkout with `LAND_PR`, `LAND_BRANCH`, and `LAND_HEAD` set, and the last https URL it prints is the link. On a repository that is already gated, the workflow and config changes arrive as a pull request the user's own login opens, with auto-merge armed. `land/policy` counts a pull request the owner opened and pushed as reviewed by the owner, so it merges on green, and setup never turns the ruleset off.

### When setup refuses

- **A workflow on pull requests can write checks or statuses.** It could report a green `land/policy`. Drop that permission, or the pull request trigger.
- **A required check may be skipped.** Its workflow has a `paths` filter, or a `branches` filter that leaves out the default branch. A skipped required check never reports, and `next` reads a check that never reported once every run finished as red. Remove the filter, or leave the check out with the `--check` flags.
- **A workflow it cannot read.** Setup reads every workflow before it trusts `land/policy`, and refuses rather than guess.

It also lists, before anything changes, the workflows whose token goes from write to read and the ones that may push to the default branch, which the ruleset will refuse.

## What it needs

- The skills gateway connected on this machine (`guard.py gateway connect`). When the App is not installed on the repository, setup gives the install link; nothing lands until it is installed. When the gateway is down, `next` says so and pushes nothing; run it again later.
- GitHub Pro for a private repository of a personal account, which rulesets need.
