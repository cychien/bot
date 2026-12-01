---
name: perf-issue
description: "Fix a measured slowness: capture a vetted baseline on the surface the user waits on, find the limiter, try the performance mantras cheapest first, and prove the gain with an independent verifier. Use for /perf-issue, or when something is slow, a page or command takes too long, or a perf regression needs a one-off fix."
disable-model-invocation: true
---

# Perf issue

**You own the measurement story. Plan, review, verify the numbers.** Tie every fix to a measurement, and never read source in place of measuring.

Paths like `../how/SKILL.md` point to skills installed beside this one, relative to this file's folder.

For sustained improvement of one metric against a target, use the **hillclimb** skill (`../hillclimb/SKILL.md`) instead.

Open a todolist whose first items are the steps below, copied in verbatim, before any task-specific todos. The `guard` skill's `todo from perf-issue` does this; without guard, use your agent's todo tool. A step you choose not to do stays in the list with a one-line `skip: <reason>`, so the user sees what was skipped and why.

1. Read the **principles** skill (`../principles/SKILL.md`) and every principle file it indexes. Mandatory: no skip-with-reason escape, because the principles shape every later step and a citation is only honest when its file was read.
2. Get the driver. Use the project's verification skill (`.agents/skills/verify-<app>/` or `.claude/skills/verify-<app>/`) when there is one, else drive the surface directly: chrome-devtools-axi for a web UI, a tmux session for a CLI or TUI, curl for an HTTP service.
3. Capture a baseline on main, on the surface the user waits on, with a trace or profile alongside the metric. Measure where the **benchmark-checklist** skill's "Where to measure" section says (`../benchmark-checklist/SKILL.md`): read-only production when available. Vet the baseline with that checklist and name the limiter. Mandatory: no skip-with-reason escape, because a fix planned without a baseline cannot show it helped.
4. Write the verification plan per `../verify/references/plan.md`. The perf check carries the target the user agreed to as its rule, with main as its baseline. In an autonomous run, derive the target from the complaint and the step 3 baseline, route it through the `autorun` skill's `ask --kind direction`, and use the target it returns. Add regression checks for the behavior the fix must keep, because a faster wrong answer is not a fix. Close this step only when `../verify/scripts/verify.py plan` passes. Mandatory: no skip-with-reason escape.
5. Ground hypotheses with the **how** skill (`../how/SKILL.md`) over the code the trace points at. Never claim a perf ceiling without running it. Order hypotheses by the performance mantras, cheapest first, and stop at the first one that meets the target:
   1. Don't do it. Stop work whose result nothing uses, rather than making it cheaper.
   2. Do it, but don't do it again.
   3. Do it less.
   4. Do it later.
   5. Do it when the user is not looking.
   6. Do it concurrently.
   7. Do it cheaper.
6. Plan the fix from the trace. If it crosses a function boundary, run the **architect** skill (`../architect/SKILL.md`) first.
7. Delegate each attempt to a subagent on the executor model from the orchestrator config (`<project>/.agents/orchestrator/models.json`, falling back to `~/.agents/orchestrator/models.json`), with the trace, the limiter, the hypothesis, and the file paths. Review its diff. Measure every attempt with the same probe before the next one, alternated with the last kept state by `../benchmark-checklist/scripts/bench.py ab` (`--a-dir` a worktree at the last kept state, `--b-dir` the attempt's), and revert an attempt whose gap it does not put outside the run-to-run variation, per the Sequence Work into Verifiable Units principle (`../principles/references/principles/sequence-verifiable-units.md`).
8. Prove the plan with the **verify** skill (`../verify/SKILL.md`). Compare the baseline and post-fix artifacts by parsing them, not by eye. Mandatory: no skip-with-reason escape, because the author's own measurement is not a verdict. Close this step only when `../verify/scripts/verify.py report` passes. On a FAIL, classify it and delegate a product fix to the executor at its root cause, then grade it with one `verify.py rerun --only` of every e2e check, because a product change voids every e2e PASS before it, never with a fresh verifier, at most 2 failed attempts per check, per the verify skill's step 11.
9. Rebase into small, ordered commits: any probe or harness first, then each kept fix.
10. Land it, or leave it. Write the pull request's title and description per the **open-pr** skill (`../open-pr/SKILL.md`), with the primary number in the Verification section. Outside land mode the fix stays committed on its branch and the reply says which, because no pull request opens until the user asks for one. In land mode, hand both to the `land` skill with `python3 ../land/scripts/land.py next --title "<title>" --body-file <file>`, and follow what it prints until the pull request is merged, parked, or held for the user's review with its watch running, or until it ends `local` in a repository without land's setup. Never push, open, or merge by hand. A fix round the land skill asks for comes after the verifier graded the numbers, by rule: keep it to the smallest change that answers the red check, the conflict, or the comment, and list each one in the reply. Mandatory: no skip-with-reason escape.

**Reply:** baseline number, post-fix number, delta, limiter, data source, artifact path, where the fix ended (its branch, or the pull request and whether it merged, is held for review, or parked), and every review finding with its triage. Write it per the **reply** skill (`../reply/SKILL.md`).
