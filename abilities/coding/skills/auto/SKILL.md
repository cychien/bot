# Finish without the owner

The owner handed this work over with `/auto` and is away until it has merged. Take it from the request to a published PR in one go, and leave none open on purpose: a PR that cannot merge is unfinished work, also when the request is about something that fails. Nothing in it waits for an answer: `ask_user` is off here, except to put a step only the owner can take on a screen.

1. **Check that you can publish.** Confirm the [repository connection](../setup/SKILL.md) and its write access first. When something is missing that only the owner can give, such as access, a credential or a payment, tell them once with `notify_user` what you need and where to give it. Then finish everything that does not depend on it.
2. **Build it** with the guide that fits, such as [feature](../feature/SKILL.md) or [bug fix](../bug-fix/SKILL.md), or the command the request names.
3. **Decide what comes up.** Pick the option that serves the request and is easiest to undo, and go on. Keep each choice that the owner could have made another way, with your reason in a line. What a required check refuses cannot merge, however the request words it: build the nearest thing that passes, and keep that as one of those choices.
4. **Verify** with the [verification guide](../verify/SKILL.md). Nobody looks at this before it merges, so open what changed on screen and check it yourself. Fix what you find, also when it takes another approach.
5. **Publish** from the change's own worktree with the [PR helper](../pull-request/SKILL.md), without `--review` and in no other way: Bucky follows only what the helper published. It skips the owner's review preference for this work. List your choices under `## Decisions` in the description. Stack a second PR on the first with `--base`.
6. **End the turn** with what changed, your choices and the PR link. Bucky follows CI, keeps the branch up to date, sends you what fails or conflicts, and tells the owner once it has merged.

Go around no check to get there: tests, required checks and merge rules stay as they are. When the request itself changes how the repository merges, publish it all the same. It waits for the owner's approval, and Bucky tells them why. Leave alone what a later commit cannot undo, such as deleting data, paying or writing to people, unless the request asks for exactly that. Say in your reply what you left.

When there is nothing to publish, finish the request and answer it.

`/auto off` takes it back. Republish the open PR of this conversation with `--review`, so that it waits for the owner's approval, and tell them so.
