---
name: land
description: Land finished work without the user - push and open the pull request as the bot, arm auto-merge behind the repository's server gate, wait on CI with a sentinel, fix red CI, conflicts, and review comments for at most two rounds, park the pull request on the third, and keep watching one held for the user's review. Also puts the merge gate on a repository (`land.py setup`). Use when the user says commit and ship, open a PR, merge, or land it (開 PR, 發 PR), for /land and /land <pr>, to take over a pull request land opened, to set a repository up for landing, or to debug a landing.
---

# Land

Finished work reaches the default branch through one command, and stops exactly where a person must look: a change the site's visitors will see, and a pull request two fix rounds did not turn green. GitHub decides every merge, and the bot only asks it to. In a repository that ran setup, a ruleset nobody can bypass requires the repository's checks and `land/policy`, and auto-merge does the rest. GitHub will not arm auto-merge on a pull request it could merge right now, so for one that is already green the bot asks GitHub to merge its current head instead, and the same ruleset decides. GitHub's auto-merge does not always fire on the last check either, so `next` and the land relay ask GitHub to merge an armed pull request whose every check passed. Nothing an agent holds can merge. The bot that pushes is a GitHub App the user owns; the gateway holds its key and mints a write token only for a repository behind that ruleset.

`LAND` means `python3 <this skill's folder>/scripts/land.py`. A person types it as `skit land` (`skit land setup`, `skit land runner status`); the hooks treat `skit land`, the skill's `bin/land`, and `land.py` alike.

## When to land

Land mode starts only from the user's own words, and hooks hold it, so you do not decide it:

- **It starts** when the user tells you to commit, push, open a PR (開 PR, 發 PR), merge, or ship, or types `/land` (`/land <pr>` takes a pull request over). Only an instruction counts: "這個 commit 在做什麼", "explain the merge conflict", "should we ship this?", a word in quotes or code, and a sentence that says not to do it leave the mode off. In a repository that ran setup, an autonomous run is in land mode from its start.
- **Outside it**, the hooks deny `git push`, `gh pr create`, `gh pr merge`, and a commit on the default branch, in every repository. Finish the task without landing: leave the work uncommitted, or committed on its own branch or worktree, and say where it is. A commit on a worktree's own branch, in a repository with no `origin`, or from a script you run (salvo, verify, publish) is not held, and neither is `git pull` or a `--help`, `--dry-run`, or `--abort`.
- **Inside it**, raw `git push`, `gh pr create`, `gh pr merge`, and `gh pr edit` or `comment` are denied in favor of `LAND next`, which does each of them as the bot. In a repository without land's gate, `next` works as the user instead and never merges (below).
- **In every mode** no agent approves a pull request or changes a ruleset or branch protection, and nothing writes land's state folder but its hook and CLI.
- **It ends** when the pull request merges, parks, or closes, or when the user says `/land off`; the pull request stays open on GitHub, and `/land <pr>` resumes it.

Until a pull request is open you may still end the turn to ask the user something; an autonomous run routes that question through autorun instead. Once one is open, the turn ends only when it is merged, parked, or closed, held for the user's review, or watched by the sentinel line `next` printed; otherwise the stop is sent back with `LAND next`.

## Steps

1. Commit the work on a branch. Work left on the default branch is fine too: `next` moves it to a new branch first and asks you to commit there.
2. Write the pull request's title and description to a file, the way the open-pr skill (`../open-pr/SKILL.md`) says when it is installed: a Conventional Commits title, `##` sections in its order, `## Scope` always. Leave the preview out of it: the flags below ask for it.
3. Run `LAND next --title "<title>" --body-file <file>`. To take over a pull request that is already open (one you or another session opened), run `LAND next <pr>` instead. In a repository with previews (`.preview/app.json` version 2 on its default branch), a change with code in it also carries your judgment of whether the owner reviews it, and `next` refuses to publish without one of these. It replaces the design and content paths of `land.json`, which decide only where a repository has no previews; a change to `.github/land.json`, a workflow, or `.preview/control/` is always held. A change to docs alone takes neither.
   - `--shot <path> [<CSS selector>]` for each page that shows the change (`website:/pricing` for a target other than the first) holds the pull request for the owner's approval, boots a preview, and photographs those pages. Ask for it only for a design or content change that matters: a new or reworked page, a visible layout or style change, copy or pricing a visitor reads, or anything the owner would want to judge before it ships.
   - `--no-preview "<why it needs no review>"` boots nothing, passes `preview/boot` with that reason, and merges on green. Use it for everything else: a refactor, tests, CI, tooling, a performance change, a backend change, a bug fix, and a small visible tweak that follows the existing design, even when a page shows the result. A preview costs minutes on every push and a held pull request waits on the owner, so ask for review only when the owner's eye adds something.
   - You may change your mind with new flags on any later push. The owner's own `/no-review` or `/no-preview` overrides you (below).
4. Do the one thing it prints, then run `LAND next` again. Repeat until it prints a wait or an outcome.
   - **Commit needed.** It moved your work off the default branch, the tree has changes it will not land, or the pull request's branch moved on GitHub while you committed. Do what it says on the branch it names.
   - **Fix round 1 or 2.** Red CI (with the failing log's last lines), a conflict with the default branch, or a review comment. Fix the cause, commit on the pull request's branch, and run `next`. It records the round in the pull request's journal, then pushes your fix. Resolve a conflict with the merge it prints, never a rebase, because nothing here force-pushes. To answer a review comment in words instead of a change, pass `--reply <id>="<text>"` with the id it printed: the thread stays open for the user and no round is spent. Push back when a comment drifts from the change's intent.
   - **Waiting.** Start the sentinel line it prints as a background job of your own, exactly as printed. When the sentinel exits, run `LAND next` again. On a bot's Sprite whose runner takes the repository, `next` prints that the land relay watches it instead: end the turn, and the merge resumes the session. When it says the turn may end, end it: the pull request is held for the user's review, which can take days, and the watch wakes you for a comment, an approval, or the merge.
5. Stop at the outcome it prints.
   - **Merged.** GitHub merged it and deleted the branch. The repository's own deploy runs from the merge.
   - **Parked.** A third fix round would have been needed. The pull request carries the `land:parked` label and a comment that says what failed and what each round tried, auto-merge is off, and the user is requested as reviewer. Push nothing more. Put the pull request and the failure first in your reply.
   - **Local.** This repository has no server gate, so the work is committed on its branch and nothing was pushed. Give the user the `LAND setup` line it printed.
   - **Nothing.** The branch has no commit the default branch lacks.

A plan with phases lands as a GitHub stack. Run `next` for each phase as soon as it is built, on a branch cut from the previous phase's branch: when that phase's pull request is the top of its stack, `next` opens the new one with it as the base and links it as the next layer. The land relay keeps the stack moving with no agent: it rebases it when main moves, arms or merges the run of ready layers from the bottom, and asks the owner to review a held layer. A layer GitHub cannot stack (stacks off, or a branch that is not the top) waits until the one below merges. When `next` is waiting on the top layer and a layer below needs a fix, it fixes that one first. A conflict on a stacked layer is rebased, never merged, and `next` pushes it with a lease and restacks the layers above it.

## What `next` owns

You never do these by hand, and `next` does each one whenever the pull request needs it, so running it twice changes nothing:

- **The push and the pull request**, as the bot, so the user can approve with a real review. GitHub refuses the bot a push that changes a workflow, so `next` pushes such a branch with the user's own git when the only workflows it changes are deletions of ones an installed skill retired (make-preview's old `land-preview.yml`), and otherwise stops with the line the user types to push it; the pull request still opens as the bot and waits for their review.
- **Auto-merge**, squash, armed for the current head on every open pull request that is not parked, or a squash merge of that head asked of GitHub when the pull request could merge right now.
- **The preview request.** `next` writes your `--shot` or `--no-preview` into the description before it pushes, and every later push reuses it until you pass new flags. `land/policy` reads it: shots hold the pull request for the owner's approval of a ready preview of its exact head; no preview lets it merge on green. `next` does the rest on the project's Sprite: for `--shot` it boots the head, photographs your pages, posts the link and the images in a `## Preview` comment, and reports `preview/boot` as the land App; the preview is taken down when the pull request closes. For `--no-preview` it posts the reason and passes `preview/boot`. A red `preview/boot` is a fix round like any red check. When the red comes from `.preview/` falling behind the app (a variable, service, or migration an earlier pull request added without updating `.preview/`), fix `.preview/` in this pull request, or, when the fix is more than this change should carry, tell the user to run `/make-preview`. For a change to sign-in itself, add `--preview-signed-out` to photograph the pages signed out.
- **The review request** to the user, for a held or parked pull request.
- **The branch update** when the default branch moved, which is not a fix round. A pull request held for the user is updated only once they approved it.
- **The fix-round count**, kept in one log comment on the pull request that `next` edits in place, with a line for people per round and waiver, so it survives the session, a crash, and a takeover without filling the conversation. An answer in words and a parking are comments of their own, because their reader must be told.
- **The reactions** on people's pull request comments: 👀 once a fix round takes one up, 👍 once the pushed fix answers it. GitHub has no replies to those comments, so this marks which are handled; a comment on a line of code gets its reply in its thread and is resolved instead.

## The session's landing

`next` remembers the pull request it lands for your session in `~/.agents/land/sessions/` (`LAND_HOME` overrides it), so a bare `LAND next` finds it again; without that record it finds the pull request of the current branch. A session with no record at all, such as the user's own shell, works from the pull request alone. `LAND status` exits 0 when this session has no landing in flight, and `LAND status <pr> --json` tells any pull request's class and merge time. `--held-ok` also passes a held pull request whose watch still runs, for an autonomous run's check.

The record also carries what the user said, which the prompt hook writes: the word that started the landing, and a waiver for one pull request, bound to the pull request in flight or else the next one this session opens:

- **`/no-review`**, or a sentence that waives their review ("這次不用給我 review", "no review needed this time"): no preview and no review, so it merges on green. `next` adds the `land:no-review` label.
- **`/no-preview`**: no preview, but the owner still approves it. `next` adds the `land:no-preview` label, which also holds the pull request for their review.

Either way `next` writes a no-preview request naming the user's words, whatever flags you pass, and the waiver ends with that pull request. Adding either label, or a change to the description's preview request, makes `next` report that head's `preview/boot` again, so a waiver turns a red one green and a request for shots boots without a push. `land/policy` reads both labels. You cannot add these labels yourself, and neither covers a change to `.github/land.json` or a workflow. Put the slash word anywhere in the prompt except its very start, where the agent may read it as a command (`ship it /no-review`). A line that asks a question or quotes (`> ...`) waives nothing. A review waiver said after a preview one widens it. A session whose user said `/land off` gets no landing.

A repository whose config says `"mode": "local-merge"` (this skills repository) has no pull requests: a commit on the default branch is allowed in land mode, a fast-forward of it from a branch is allowed in any mode, and `next` fast-forwards the default branch to your branch locally and pushes it only when the user's word was push, merge, ship, or `/land`. Otherwise it prints the push for the user. `--push` is for a caller with no session, such as the user's own shell; the hook denies it to a session whose user did not say push.

## Repositories merged by hand

A repository without land's gate (no `.github/land.json` on its default branch) lands by hand, with no setup: any repository on GitHub the user can push to, a company's included. A gated repository that must never auto-merge stays by hand when the user lists it in `~/.agents/land/config.json`:

```json
{"merge_by_hand": ["acme/*", {"repo": "acme-labs/site", "reviewers": ["alice"]}]}
```

Each entry is an `owner/name` glob, optionally with the logins to ask for review. A listed repository is by hand even when it has its own `.github/land.json`. By hand:

- **`next` works as the user.** It pushes with the user's own git, which runs their hooks, and opens the pull request with their `gh` login, so it looks like one they opened.
- **Nothing ever merges it.** `next` never arms auto-merge and never asks GitHub to merge.
- **It still tends the pull request.** It waits on CI, and it fixes red checks, conflicts, and colleagues' comments for at most two rounds, then parks.
- **Every check the head reports counts.** A green pull request waits for a person, with its watch running, so the turn may end.
- **The pull request carries only what a person would write.** There is no journal comment, no reaction, and no label. Rounds and parking are kept in `~/.agents/land/by-hand/`, and a person's own push to a parked pull request unparks it.

`setup` and `runner install` refuse a listed repository; setup on an unlisted one turns it gated. A list that does not parse stops `next` instead of being read as empty.

## The local runner

A session does not have to stay open for a landing to finish. The land relay keeps stacks current and merging with no agent. Work that needs one (a red check, a conflict, a reviewer's comment) goes to its inbox, which the owner's local runner takes:

```
python3 scripts/land.py runner install --relay <the relay's URL> --repo <owner>/<name>=<checkout> [--repo ...] --apply
```

It installs a LaunchAgent that long-polls the inbox while the machine is awake, and catches up after a sleep. For each pull request it runs `next` in its own clone, and when `next` asks for a fix it starts a headless agent there under a land session of its own:
- bound to that stack;
- never carrying a review waiver;
- capped by the same two fix rounds.

When two agents in a row leave what `next` asks unchanged, the runner leaves that pull request to the owner until GitHub shows something new on it: a push, a new failure, or a comment. A usage limit is not such an agent: the item waits 30 minutes and is tried again.

A runner takes only the repositories in its runner.json. `runner drain` works what the inbox holds for them now and exits. On a bot's Sprite there is no LaunchAgent: provisioning writes runner.json, and `/land-setup` adds its repository (making the file with the relay the gateway names when there is none), and the box runs `runner drain --events` whenever the Desk sends it land work, posting each agent's start and end as a note in the bot's chat, where its Stop button stops them. When a pull request merges, the drain also tells each chat session still landing it, and the Desk gives an idle one a turn that says so, so a session that ended its turn to wait carries on even after its Sprite slept.

`runner status` reads it, `runner stop <pr>` ends that stack's agent (or, within the hour, keeps the next one from starting), and `runner uninstall` removes it. Installing, running, stopping, and removing the runner are the owner's acts: an autonomous run never does them.

## Setup, once per repository

1. In the repository's main checkout (or with `--repo <owner>/<name>`), run `LAND setup`. It prints what it would set and, for a repository with no `.github/land.json` yet, a proposal: design and content globs from the repository's layout, the CI checks its pull requests already run, and the owner as reviewer, with the exact line that changes any of it. At a terminal it then asks whether to apply; `--apply` applies without asking, and with neither nothing changes.
2. Setup is the user's command, because it changes repository-wide settings with their own `gh` login. Your shell has no terminal, so it never asks you and changes nothing: show the user the plan and tell them to run `skit land setup` in the repository. In an autonomous run, put that in the final report instead and go on. On a bot's Sprite, where the owner has no `gh` login, the owner types `/land-setup <owner>/<name>` in the chat client instead: `../land-setup/SKILL.md` writes the repository's CI and deploy, then runs setup as the land App with `--as-app`.
3. Applying reports each change as it makes it, and run from the repository's main checkout it adds the repository to an installed runner, which reads it at once. A second run reports "Already set up, nothing to change."
4. Where the skills checkout holds `services/sprites/project.py` (this skills repository's own), setup also makes the repository's project Sprite when it has none, as its last change: `project-<name>`, holding the repository, with a bot token the gateway issues and the Claude Code token every project shares (`~/.agents/secrets/claude-code-oauth.token`). Its sessions, previews, and land work run there, so `/make-preview` on that Sprite is the only step left before previews.

What it sets: the `land` ruleset on the default branch (required checks that must be up to date, `land/policy` from GitHub Actions, squash only, resolved conversations, no deletion or force push, no bypass for anyone), auto-merge and branch deletion with squash as the only merge method, read-only workflow tokens, on a public repository a scoped Actions policy for the managed workflows and their triggers, the labels `land:parked`, `land:no-review`, and `land:no-preview`, the `land-policy` workflow (the check) and the `land-refresh` workflow (which reruns it on a review, a label, an edited description, or a force push of the branch a pull request is based on), and `.github/land.json`:

```json
{
  "version": 1,
  "mode": "gated",
  "design": ["app/**/*.css", "app/components/**"],
  "content": ["content/**"],
  "checks": ["test"],
  "reviewers": ["<owner>"]
}
```

On a gated repository whose land workflows are older than setup's, the setup pull request updates the workflows first and setup says to run the same line again once it merges, because the old `land/policy` would refuse a config key it predates or read the new config differently. On a repository that is already gated, the workflow and config changes arrive as a pull request the user's own login opens, with auto-merge armed. `land/policy` counts a pull request the owner opened and pushed as reviewed by the owner, so it merges on green, and setup never turns the ruleset off.

### Previews

A repository gets previews from the make-preview skill (`../make-preview/SKILL.md`), which writes `.preview/app.json` version 2. That file on the default branch is the only switch, with no setup run and no ruleset change; a pull request that turns it on or off is held like a gate change. While it is there, `next` boots each head that asks for `--shot` on the project's Sprite, photographs it, posts the link and the images in a `## Preview` comment, and reports `preview/boot` as the land App (a green one with the reason for every other head); the preview is taken down when the pull request closes. `next` waits on `preview/boot` like a required check, and `land/policy` waits for a green one on a head that asks for shots. Setup drops a `preview/boot` still listed in the checks. `land/policy` also releases a pull request held for review (asked for with `--shot`, or a design or content path where no request is written) only when it is approved and its head's preview answers at the link the land App reported (a fork passes with a note; the owner's `land:no-preview` waives the preview). A repository still on the old Fly previews (`.github/workflows/land-preview.yml` on its default branch) has none until it moves: `next` and setup say to run `/make-preview`. When the default branch's `land-policy.yml` is older than this land, `next` says so: until the owner runs `skit land setup`, shots do not hold a pull request and `land:no-preview` is not read. A config that still names the old `preview`, `preview_cleanup`, or `preview_timeout_s` keys keeps working without a preview, `next` says so, and setup drops the keys.

### When setup refuses

- **A workflow on pull requests can write checks or statuses.** It could report a green `land/policy`. Drop that permission, or the pull request trigger.
- **A required check may be skipped.** Its workflow has a `paths` filter, or a `branches` filter that leaves out the default branch. A skipped required check never reports, and `next` reads a check that never reported once every run finished as red. Remove the filter, or leave the check out with the `--check` flags.
- **A workflow it cannot read.** Setup reads every workflow before it trusts `land/policy`, and refuses rather than guess.

It also lists, before anything changes, the workflows whose token goes from write to read and the ones that may push to the default branch, which the ruleset will refuse.

## What it needs

- The gateway connected on this machine (`guard.py gateway connect`). When the App is not installed on the repository, setup gives the install link; nothing lands until it is installed. When the gateway is down, `next` says so and pushes nothing; run it again later.
- GitHub Pro for a private repository of a personal account, which rulesets need. Without it such a repository stays by hand, and setup says so.
