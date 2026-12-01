---
name: quick-feature
description: "Build a small, simple change about as fast as asking an agent to do it: make the change yourself, test it, run it once on the real surface, and hand it to the land skill when the user wants it landed. No design step and no review. Use for /quick-feature."
disable-model-invocation: true
---

# Quick feature

**Speed first.** The user picks this skill to iterate fast, so it runs about as fast as asking an agent directly. It drops the design step, the oracle and perf checks, the run from a fresh install, and the cross-family review that the **feature** skill keeps, and keeps only what a careful engineer does anyway: tests for the change and one run on the real surface. Never switch to another playbook on your own, because the user chose this one.

Paths like `../open-pr/SKILL.md` point to skills installed beside this one, relative to this file's folder.

**With a plan folder** from the **plan-feature** skill (`../plan-feature/SKILL.md`), build every phase that has not landed, in its order, in this one session. Run the four steps once per phase, starting each phase with a fresh `todo from quick-feature`. The Acceptance items the phase's entry in `plan.md` proves list what to prove: write a unit test for each one a unit spec can see, and drive each other one once by hand in step 3. Read `spec.md` before each phase, and when the design has to differ from it, change `spec.md` and the later phase entries the change affects, with a line in its `## Change log`, so the next phase builds on what shipped. Each phase ends with its own pull request against main, landed before the next phase's opens, because plan-feature cut the phases so each lands and reverts alone; once a phase merged, rebase the next phase's branch onto main before you land it. Outside land mode each phase stays committed on its own branch, cut from the one before it.

Open a todolist whose first items are the steps below, copied in verbatim. The `guard` skill's `todo from quick-feature` does this; print each step with guard's `todo show <n>` and close it with the token that prints. Without guard, use your agent's todo tool.

1. Understand the change and make it. Read the code it touches and, when the code already does something like it, the closest example to follow, a file and a symbol, then make the change yourself instead of delegating it, because a delegate costs a start and a hand-off. Ask the user only what the request leaves truly ambiguous, all in one message, because each extra round is idle time. In an autonomous run, route each such question through the `autorun` skill's `ask`, build with what it returns, and list the deferred ones in the reply.
2. Test it. Write or update the unit tests for the behavior the change adds or alters, with literal expected values, and run only the specs it touches. Then run the project's lint and typecheck. Fix what fails before you go on.
3. Run it once. When the change shows on a surface (a page, a CLI, an API), drive it once on the real app, through the project's verification skill (`.agents/skills/verify-<app>/` or `.claude/skills/verify-<app>/`) when there is one, else directly (the browser, a terminal, curl). Keep a screenshot or a transcript for the PR. Skip this step with the reason when nothing user-visible changed.
4. Commit, then land it or leave it. Commit on the change's own branch, cut from the default branch when you are on it, and write the pull request's title and description per the **open-pr** skill (`../open-pr/SKILL.md`), with the screenshot or transcript from step 3 in its Verification section. Outside land mode stop there and say which branch holds the work, because no pull request opens until the user asks for one. In land mode, hand both to the `land` skill with `python3 ../land/scripts/land.py next --title "<title>" --body-file <file>` and follow what it prints; an autonomous run does the same and never waits on a held pull request. Never push, open, or merge by hand.

**Reply** in a few lines: what changed, the example it followed if any, how you tested and ran it, where the work ended (the branch, or the pull request and whether it merged, is held for review, or parked), and any question left open.
