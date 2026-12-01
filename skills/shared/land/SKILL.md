---
name: land
description: Put a repository's merge gate on GitHub - a ruleset nobody can bypass that requires the repository's CI and the `land/policy` check, squash-only auto-merge, read-only workflow tokens, and `.github/land.json` naming the design and content paths whose changes wait for the owner's review. Use when the user wants a repository set up for land, wants merges gated behind `land/policy`, or asks what `land.py setup` would change.
---

# Land

GitHub decides every merge into a repository that ran setup. A ruleset that nobody can bypass, the owner's admin login included, requires the repository's CI checks and `land/policy`, and `land/policy` holds a pull request that changes what visitors see until the owner approves it. The bot that pushes for agents is a GitHub App the user owns; the skills gateway holds its key and mints a write token only for a repository behind that ruleset.

`LAND` means `python3 <this skill's folder>/scripts/land.py`.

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

On a repository that is already gated, the workflow and config changes arrive as a pull request the user's own login opens, with auto-merge armed. `land/policy` counts a pull request the owner opened and pushed as reviewed by the owner, so it merges on green, and setup never turns the ruleset off.

## When setup refuses

- **A workflow on pull requests can write checks or statuses.** It could report a green `land/policy`. Drop that permission, or the pull request trigger.
- **A required check may be skipped.** Its workflow has a `paths` filter, or a `branches` filter that leaves out the default branch. A skipped required check stays pending and blocks every pull request it skips. Remove the filter, or leave the check out with the `--check` flags.
- **A workflow it cannot read.** Setup reads every workflow before it trusts `land/policy`, and refuses rather than guess.

It also lists, before anything changes, the workflows whose token goes from write to read and the ones that may push to the default branch, which the ruleset will refuse.

## What it needs

- The skills gateway connected on this machine (`guard.py gateway connect`), so setup can ask whether the App is installed. When it is not, the report gives the install link; nothing lands until it is installed.
- GitHub Pro for a private repository of a personal account, which rulesets need.
