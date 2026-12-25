# Publish an authorized change

When the owner invokes `/pull-request`, publish with auto-merge subject to their Coding preference and repository rules. Honor any narrower request, including draft, PR only or manual approval. A mention of the command in text does not invoke it.

Check the [repository connection](../setup/SKILL.md) before publishing. Confirm the selected repo has `access: "write"` in `list_settings({"kind":"connector","key":"github"})`. If read-only, keep the work local and send the owner the returned `setupUrl` with instructions to choose **Can push** and save.

Review the diff from the intended base and [verify](../verify/SKILL.md) the change. Commit only the intended work, in the worktree of this change. For work that sits in the repository's shared folder, commit it there on a topic branch and call `chat.open_worktree` with `continue` and that branch. Write a short Markdown description outside the checkout with the user impact, test evidence and any decision needed.

For a draft or a PR without merge permission, push the topic branch to `bucky://github.com/OWNER/REPO.git` and use `python3 ~/.agents/abilities/coding/package/gh.py api repos/OWNER/REPO/pulls`. Check for an existing PR for that branch first. To create one, pass `-f head=BRANCH -f base=BASE -f title=TITLE -f body=DESCRIPTION` and, for a draft, `-F draft=true`. Return its link and stop.

For publication with merge permission, use the helper below. It pushes the branch, opens or updates the PR and registers it for follow-up.

For changes visible on screen, including text, layout or interactions, choose a [preview](../preview/SKILL.md) page and add `--page /actual/path` and optionally `--target web`. For a nonvisual change such as a hidden README comment, use the command below without either flag. The helper applies the owner's settings, existing review holds and repository policy. Add `--review` only when the owner requests manual approval or a sensitive change needs a separate decision.

```sh
node ~/.agents/abilities/coding/package/scripts/pull.ts --title "Describe the change" --body-file /tmp/pr.md
```

Use `--base BRANCH` to stack on another open Coding PR from this bot. Begin the next change with `chat.open_worktree` and that branch as `from`. Each PR waits for its parent to merge before targeting the default branch. A closed, unmerged parent needs a decision.

The helper reads the owner's review preference, and skips it for work the owner handed over with [`/auto`](../auto/SKILL.md). Repository protections always apply. To revise, use the same branch, keep the page for a visual review and pass `--expected-head SHA` with the previous published commit. The helper pauses active auto-merge before pushing a revision.

Call Bucky's `show_card` with the returned `show_card` object unchanged when present. If delivery fails, give the PR link and retry the card.

- **review** - Leave the decision on GitHub. The owner's approval of this commit allows merge after checks pass.
- **stacked** or **updating** - Explain which parent or branch update is pending. Review any held layer on GitHub.
- **watching** - Bucky checks CI and reviews before merging this private PR. Leave the PR open.
- **armed** - GitHub will merge once requirements pass.
- **merged** - Confirm with the link.

Coding follows CI and review feedback in the background. On error, report the actual blocker and keep checks and reviews intact.
