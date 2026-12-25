# Coding

The owner enables Coding on one bot. Ask for work in ordinary language. Type `/coding` in the composer to find `/feature`, `/architect`, `/bug-fix`, `/review`, `/verify`, `/preview`, `/pull-request` and `/auto`. The guides run inside the package. The setup, blast-radius and follow-up guides stay private. Coding adds no hooks. Box links the package and writes the effective review setting under `~/.agents/abilities/coding/`. The same short instruction points each harness to the [guides](skills/). Updating from v3 retires the managed gh launcher and drops only the library selections the ability installed.

## Connecting a repository

Connect GitHub in Coding settings and select **Can push** for each repository where you want to publish. Opening the dialog checks access and merge settings. Installing Coding leaves repositories unchanged.

Private repositories with no active branch rules, or on a plan where GitHub reports rulesets unavailable, show **Ready**. Gateway handles merging without changing repository settings or adding workflows. Bucky can push topic branches and open PRs. It cannot push directly to the default branch, push tags or call the merge API through the bot proxy. These limits apply to Bucky only. Other clients keep their existing GitHub access.

**Enable** asks Gateway to configure one repository using the signed-in admin's access. It enables squash and auto-merge where needed. For repositories missing the required ruleset, it adds the missing policy and refresh workflows and a gated `.github/land.json` with the admin as reviewer. It preserves existing rulesets and stops on conflicting files. The new ruleset blocks direct pushes to the default branch and requires up-to-date, squash-only PRs with a passing `land/policy` check from GitHub Actions. These protections affect everyone using the repository and remain when Coding is removed.

After a GitHub App change, reopen Coding settings. On a repository with the Bucky ruleset, confirm the proposed update and merge the PR on GitHub. Gateway replaces only recognized generated workflows. Customized workflows stay untouched.

An unprotected branch receives a single commit. On a protected branch, use **View PR** to review and merge the setup files. The merge webhook finishes setup after checking the files and access again. If the webhook is missed or the seven-day authorization expires, reopen Coding and select **Enable** to finish. The GitHub App needs Administration and Workflows write permission for setup. The bot's regular tokens retain their existing permissions.

## Previewing work in progress

Ask for `/preview` to try the current work before committing or opening a PR. The [preview guide](skills/preview/SKILL.md) runs `scripts/preview.ts --page /path` in the app directory. It snapshots local edits and new, non-ignored files into an isolated Sprite service. The URL is public. Use disposable data and check the page before sharing. Every worktree has a link of its own, and rerunning there refreshes it. In a shared checkout each branch has one. Use `--stop` to close it. Visits to it count toward the account's compute hours, and it closes after an hour of them until it is shared again. Box removes drafts on its first cleanup pass 24 hours after the last refresh, or when Coding is removed. Review previews have separate URLs and follow their PR's lifetime.

## Publishing

The [publishing guide](skills/pull-request/SKILL.md) describes the opt-in command. It runs in the change's own worktree, never in the repository's shared folder, with the GitHub connector and [repository protections](skills/setup/SKILL.md). Gateway checks the repository and the bot's current access before each write.

For a visual review the Sprite uses a committed `.preview/app.json` when present. Otherwise the publisher detects single-package npm projects with a build script using Vite, Next.js or Astro. For other projects the agent can supply a [temporary configuration](skills/preview/SKILL.md) with `--preview-config` outside the checkout. Preview URLs are public. Use disposable data.

The CLI marks the PR with its mode and registers its repository, bot, branch and commit in the account Vault. The legacy relay skips these PRs. The card opens GitHub through **View PR** and adds **Preview** when available. Review decisions happen on GitHub.

| Mode | What happens |
| --- | --- |
| auto | Gateway enables GitHub auto-merge or follows the PR until it can merge. |
| review | Gateway checks the connected owner's latest GitHub review for this exact commit. Once approved and ready, it requests a merge bound to that SHA. |
| visual | The same review flow includes a preview URL and a preview/boot check for the commit. |

On private repositories where Gateway manages merging, it waits at least one minute after publication for CI to start. It waits for reported checks and commit statuses to pass and for outstanding change requests to clear. A repository with no reported CI can merge after that first minute. Gateway rechecks the head and base before merging and uses the first enabled method in order of squash, merge commit and rebase. Preview links are public even for private repositories.

Signed webhooks wake Gateway for tracked PRs. A periodic check catches missed status changes. It checks the current GitHub access, active ability, app author, branch, mode and SHA. A new commit needs publication and fresh approval where required. Disabling Coding stops follow-ups. GitHub can still complete auto-merge already enabled there.

Gateway merges the default branch into an outdated PR itself, except where a preview shows the published commit. An approval of that commit stays valid for the merges Gateway makes on top of it. Failing or cancelled checks, merge conflicts, changes requested and comments on the PR or diff can start an ordinary bot turn in a conversation for this PR, and so can an update GitHub refuses. That conversation starts from the latest of the one that asked for the work, so a repair knows what the owner wanted. Comments must come from the owner or a human GitHub identifies as an owner, member or collaborator. No comment or log text goes into the trigger. The [follow-up guide](skills/follow-up/SKILL.md) covers investigation, testing and republishing in the PR's own worktree, which any conversation can pick up. Duplicate events coalesce, and nothing new starts while the bot still works on the PR. When a repair leaves the same failure on the same commit, Gateway asks again after ten minutes, unless the bot told the owner what it needs or the owner stopped it. After three repairs the bot flags the PR for attention until new trusted feedback arrives.

For a stack, publish the parent first, begin the child's worktree from its branch and pass `--base parent-branch` for the child. Only the same bot's tracked PRs qualify. After the parent merges, Gateway retargets the next layer to the default branch and applies that layer's own checks and review requirement. If the parent closes without merging, the child stops.

Box checks tracked previews once a minute while awake, including after wake. A closed PR, merged or abandoned, releases the preview service, files and port. An unavailable GitHub connection leaves the preview for the next check. Uninstall removes Coding previews independently of PR state.

## Finishing without the owner

`/auto` anywhere in the owner's message hands that work over: the bot builds it, publishes, repairs what CI finds and merges, and the owner hears once it has merged. `/auto off` takes it back. The [guide](skills/auto/SKILL.md) covers the bot's side. The rest does not depend on the bot:

- The Desk marks the turn from the owner's own message. Turns that carry the work on inherit the mark: background work, an answer to what that turn asked, and every repair of its PRs. A routine, an event or the bot itself cannot set it. The publisher names its session, and Gateway asks the Desk whether that session is marked.
- Its PRs skip the review preference and can release an earlier hold of the same PR. A change to workflows, to preview or merge settings, or to a path the repository itself wants reviewed still waits for the owner's approval.
- `ask_user` answers that the bot decides itself, except for a step on a screen that only the owner can take. A question Codex asks by itself gets the same answer.
- When the usage limit, the model or the machine cuts a turn short, the next turn goes on with the work: after the limit once it is over, after anything else at once and at most three times in a row. Then the owner hears of it.
- Gateway asks for up to ten repairs instead of three, though for no more than three that leave the commit as it was. It tells the owner in the conversation where they asked, once per reason, when those run out, when a PR waits for their approval, and when one has stood still for two hours. What a repair did is told there too, since it merges with nobody looking.

The machine's box has to know such turns. Until it is updated, the Desk leaves `/auto` out of the composer and out of the bot's settings.

## Rollout

Deploy Chat, Gateway, relay and the Box package together. Configure the [GitHub App webhook](../../services/relay/README.md#Set-up) for the event types listed there. Existing open PRs need republishing to register with the new tracker. The Box release and Sprite baseline include the package independently of the skit checkout. Verify with the Box, Gateway, relay and Chat test suites and `python3 scripts/test.py test_coding_gh`. The Box integration test uses a local Git remote and a simulated connector.
