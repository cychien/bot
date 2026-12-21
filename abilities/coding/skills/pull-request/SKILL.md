# Publish an authorized change

Use this flow when the user wants the work merged after checks and any required review. For a draft or a PR without merge permission, open it without auto-merge using the [repository helper](../setup/SKILL.md).

Review the diff from the intended base and [verify](../verify/SKILL.md) the change. Commit only the intended work on a clean topic branch. Write a short Markdown description outside the checkout with the user impact, test evidence and any decision needed.

Decide by looking at the result. If someone would notice a difference on screen, including text, layout or a changed interaction, choose a [preview](../preview/SKILL.md) page and add `--page /actual/path` and optionally `--target web`. Add `--review` for an explicit decision, a sensitive change or a required owner review even without a UI.

```sh
node ~/.agents/abilities/coding/package/scripts/pull.ts --title "Describe the change" --body-file /tmp/pr.md
```

Use `--base BRANCH` to stack on another open Coding PR from this bot. Start the next branch at that parent's head. Each PR waits for its parent to merge before targeting the default branch. A closed, unmerged parent needs a decision.

The helper reads the owner's review preference. Repository protections always apply. To revise, use the same branch, keep the page for a visual review and pass `--expected-head SHA` with the previous published commit. The helper pauses active auto-merge before pushing a revision.

Call Bucky's `show_card` with the returned `show_card` object unchanged when present. If delivery fails, give the PR link and retry the card.

- **review** - Leave the decision on GitHub. The owner's approval of this commit allows merge after checks pass.
- **stacked** or **updating** - Explain which parent or branch update is pending. Review any held layer on GitHub.
- **watching** - Bucky checks CI and reviews before merging this private PR. Leave the PR open.
- **armed** - GitHub will merge once requirements pass.
- **merged** - Confirm with the link.

Coding follows CI and review feedback in the background. On error, report the actual blocker and keep checks and reviews intact.
