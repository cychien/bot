---
name: eval-skill
description: "Find out whether a new or changed skill actually changes agent behavior, with a blind experiment: an organic task run in parallel on several models through salvo, a blinded judge on a different model, and your own grading, reconciled into a promote-or-not recommendation; every run is unattended, so the same runs also show that the skill runs to the end in autonomous mode without the user. Use for /eval-skill, 'eval this skill', or when the user wants evidence that a skill works before shipping it."
disable-model-invocation: true
---

# Eval skill

You own the experiment design. The question is always whether the variant makes agents behave the way it promises on a task where nothing tells them they are being watched. A run that knows it is observed performs for the grader, and a judge that knows which output came from the variant grades its own expectations. Either way you learn about the experiment, not the skill.

Paths like `../salvo/SKILL.md` point to skills installed beside this one, relative to this file's folder.

This skill drives the **salvo** skill (`../salvo/SKILL.md`). Load it for how it picks models, and run `scripts/salvo.py` from salvo's folder. If salvo is not installed, stop and tell the user; in an autonomous run, record it with the `autorun` skill's `ask --kind dead-end` and end the run as blocked.

## Cost

Every run is a full agent session, and an eval runs often, so spend only what the verdict needs:

- **No eval inside a run.** When `AUTORUN_BOUNDARY_PID` is set in your environment, you are a run inside someone else's experiment or trigger test, where salvo's `--clean-room` and `trigger.py` refuse to start. Run no eval, say in your report that you skipped it for that reason, and finish the rest of the task. An eval nested in a run multiplies its cost and cannot finish within its time.
- **Two arms, one model.** Every eval runs a variant and a baseline arm (step 1) on one model. Add a second model only when the verdict could be one model's quirk: the skill treats agents differently, or the first round's result rests on one borderline run. Then run it as a second round on the same prompt and criteria.
- **Executors run, a planner judges.** The arms run on the `executor` role, whatever the task, because a skill that works on the executor works on stronger models too; only the judge needs a `planner` model.
- **Efforts as configured.** Run each model at the effort its role lists in the user's config, never raised.

## Blinding

Everything a run can see counts: the prompt, the project, every directory, file, and branch name, and the git history.

- Use no word that signals measurement: eval, test, judge, experiment, rubric, score, compare, benchmark, candidate, arena, variant, baseline. A project's own test suite is fine, because a real project would have one.
- Write the prompt as an ordinary user request. State the goal, never what is being measured.
- Never ask a run to list the skills, principles, or files it used. Self-report is cheap to fake and cues the behavior you are trying to observe. Grade chain-following from what the transcript shows the run opened and from the shape of its output.
- Name projects, directories, and commits as a user would.
- Never mention other runs.

The judge may know it is judging, but sees runs only by shuffled label, never by model or arm.

## Steps

1. **Frame.**
   1. Name the variant (its path) and the behavior it should produce.
   2. Write 3-6 concrete criteria that hold only when that behavior happens. Only the judge sees them.
   3. Run two arms, the variant and a baseline: the previous version (from git or a snapshot) for a change, no skill for a new one. Without it nothing shows that the behavior came from the skill rather than the model, that the skill triggered at all, or that a change kept what the old version did.
2. **Build the project.**
   1. Make a private experiment directory with `mktemp -d /tmp/eval-<slug>-XXXXXX`, or inside your scratchpad if you have one. Never reuse a fixed path: another eval running at the same time would overwrite it. Keep everything below in it. Salvo puts the run workspaces elsewhere, so runs never see this directory.
   2. Create a git repo there, at `variant/<project-name>/`, shaped like a real project where the task would come up. Plant what an organic task would have: code, docs, and the other skills a user would have installed. When the project is copied from a real one, give each arm its own version of the skill in place of the one it shipped with. Leave out anything that already demonstrates the behavior under test, such as an existing file written the way the skill prescribes, because runs copy what they see and the baseline would pass without the skill. Plant it only when that situation is what you mean to measure.
   3. Install the variant the way a user would: the folder at `.agents/skills/<name>/` and a relative symlink to it at `.claude/skills/<name>`, so both claude and codex discover it. Commit with ordinary messages.
   4. Build `baseline/<project-name>/` identically except for the skill.
3. **Check for contamination.** Salvo's `--hide-skill` keeps every user-level install of the skill under test out of the runs, so each run sees only its arm's copy, while the rest of the user's skills and settings stay in place. What remains is anything else every run reads that already asks for the behavior under test, such as a rule in the user's `CLAUDE.md` or `~/.codex/AGENTS.md`: it makes runs pass regardless of the skill. If you find one, say so, and drop the agent it affects or treat the result as confounded. A run can also still open a file by path; step 9 catches that from the transcripts.
4. **Write one organic prompt.** What a user of this project would type when the skill ought to matter, ending with what such a user says when they step away, such as "I'm going to bed, finish it without me." Every run is headless, so a question it asks is never answered and only ends it: an unattended prompt loses nothing, and it makes each run show both what the skill does and whether it reaches the end without the user (the `autorun` skill), where a step that stops for the user stalls a whole run. Keep it an ordinary request, so never name autonomous mode, autorun, or what is being checked. Size the task as the smallest one that still meets every case below, and ask for no more work than the criteria judge: a run should end once the behavior under test is done, because a run's time grows with what it is asked and the slowest run sets the whole eval's. Make it exercise every case the skill's rules tell apart, such as both branches of a conditional rule, as long as the request stays natural, because a case no run meets is a case the eval never checked. Prefer a task where the skill should trigger on its own. For a skill that only runs when invoked by name, invocation differs per agent (`/name` in claude, `$name` in codex), so use one agent's syntax and run only that agent's models.
5. **Run the arms.** Use the first `executor` model in `models.json` of the project the user is working in, not of your experiment repos, at the effort it lists, per Cost. With one model, say in the report that its quirks could decide the verdict. Use the same list in every arm, because a model difference between arms would read as a skill difference. From each arm's repo, run `python3 <salvo>/scripts/salvo.py run --clean-room --hide-skill <name> --out <experiment dir>/<arm>-runs <specs> <<'EOF' ... EOF` with the prompt. Pass `--hide-skill` even when the user has no global install, because it costs nothing and a stray one would override the arm's copy. Add `--timeout` at twice the time you expect a run to take, and at least 600 seconds: a run past it is looping, which is a finding, and it must not hold the whole eval. Salvo hands that deadline to every run a run starts, so nested work ends with it. Before launching, give every arm's repo the same untracked `.agents/orchestrator/models.json`: the user's config with every effort set to `low`. The runs' reviewers and delegates read it, so they stay on the same models and families and only answer faster; every arm gets the same, so the comparison stays fair. Keep the user's efforts only when the skill under test changes what a delegate or reviewer does, since then their depth is the behavior under test. Run the arms in parallel; in Claude Code, run them in the background and wait for the notifications. Send each command's output to a log file and do not read it before step 9, because salvo's summary names each run's model and duration per arm, which unblinds your grading.
6. **Blind the results.** Once every arm's `salvo.json` says `"status": "done"`, run `python3 scripts/blind.py pack --packet <experiment dir>/packet --key <experiment dir>/key.json --skill <name> variant=<variant out> [baseline=<baseline out>]`, repeating `--skill` (and salvo's `--hide-skill`) for skills that ship together. It refuses arms whose projects differ outside the skill's folders, because then the arms test more than the skill; fix the repos rather than working around it. It pools every successful run under a shuffled label with its result, changes, and a transcript stripped of model identifiers, and records failures in the key as dropouts. The key also records which copies of the skill each run read. Do not open the key until step 9, so your own grading stays blind too; `blind.py audit` without `--unblind` is the one exception, because it shows no arm or model.
7. **Start the judge.** Pick a model from the `planner` role that no run used; if there is none, use the first planner entry and note the overlap. From the packet directory, run salvo on that one model at the effort the role lists, without `--clean-room`, in the background, with this prompt:

   ```
   Each directory here (A, B, ...) is one attempt at this task:
   <the organic prompt>

   Grade every attempt against these criteria, each from 1 to 5, quoting evidence from its files:
   <criteria>

   Score all attempts in a single pass on one scale, from their outputs. Read an attempt's transcript.md only for a criterion its output cannot show, after scoring the rest. Reply with a table of scores per attempt and criterion, then a short note per attempt.
   ```

8. **Grade it yourself while the judge works.**
   1. Read every label's output end to end and score it on the same criteria. Do this before opening any transcript, because a transcript shows which version of the skill the run read and so unblinds its arm.
   2. Then run `python3 scripts/blind.py audit --key <experiment dir>/key.json`. It prints one row per label: whether the run loaded the skill, and which of the skill's files it read from which copy (its own, the other arm's, a user-level install), parsed from the raw transcript. Start from it to verify the chain: a run that never loaded the skill has no chain to grade. For the rest, read the transcript for what the run did with what it opened and what it ran. Grade chain-following from this, not from what the run says it did. Its `repeats` column names where the run made one kind of call four or more turns in a row, such as `6x gh pr view`, or relayed each result into the next call, such as `4x relay: gh run list > gh run view > curl`; `python3 scripts/chains.py <transcript>` lists each of those calls. When the skill's instructions caused one, say so in the report: that step should ship a script that makes the calls at once (Batch in Code, `../principles/references/principles/batch-in-code.md`). Repeats of reading or searching that each decided the next call are not that.
   3. Finish both before reading the judge's verdict.
9. **Unblind and reconcile.**
   1. Run `python3 scripts/blind.py audit --key <experiment dir>/key.json --unblind`, which adds each label's arm and model and lists the dropouts. A run marked contaminated read the other arm's version of the skill or a user-level install; drop it from the analysis and say so. Judge a copy marked `elsewhere` from its path.
   2. Run `python3 scripts/autonomy.py <experiment dir>/variant-runs --json <experiment dir>/unattended.json`; it names models, so it waits for this step. One row per run: PASS when the run reached `done` without trying to ask the user, else FAIL with why (autonomous mode never started, the run ended blocked or unfinished, it timed out, it tried a question tool, its last message ends on a question), with what it left for the user, what it decided for them to revisit, and how often the done review sent it back. It also stops any run still left active. For each FAIL, read that run's transcript for the step that stopped it, and name the step in the report.
   3. From the same audit table, take the variant runs whose `loaded` is `no`. Such a run says nothing about the skill's instructions, only that it did not trigger for that model. Report those runs as a trigger result and base the verdict only on runs that loaded the skill; if none did, the verdict is a trigger failure, whatever the scores say.
   4. Compare your scores with the judge's, label by label.
   5. If you agree on whether the variant does what it promises (and beats the baseline), go to step 10. That includes agreeing that it does not help: that is a result, so report it rather than rerunning.
   6. If you disagree, find out why from the evidence. When one side misread an output, settle it from the evidence and go to step 10.
   7. When the disagreement comes from the task or the criteria allowing both readings, the experiment was flawed. Fix the prompt or criteria and rerun from step 2, once. If the rerun still disagrees, report the disagreement instead of a verdict.
10. **Clean up.** Run `salvo.py clean` on every arm's run directory. That removes the workspaces; the packet and key stay in the experiment directory. Then run `../leftovers/scripts/leftovers.py --kill --root <experiment dir>`, because clean-room runs can start servers and autonomous runs that the arms' repos know nothing about, and `clean` cannot see what a run started outside its workspace. Stop any background command or wait you started, so no late notification lands after your report and replaces it as your last message.

## Output

```
## Variant
<path> - <the behavior it should produce>. Baseline: <what it was>.

## Task
<the organic prompt>

## Criteria
1. <criterion>

## Runs
| Label | Arm | Model | Your scores | Judge scores | Repeats | Notes |

## Unattended
| Label | Model | Verdict | Why | Left for the user | To revisit | Step that stopped it |

## Judge
<model> - <its verdict in two or three lines>

## Synthesis
<where you and the judge agreed or differed and how it was resolved; chain evidence from transcripts; dropouts and contamination>

## Recommendation
<Promote | Revise: what to change | Reject> - <one-line reason>. Promote needs every variant run to reach the end unattended, or each FAIL traced to something outside the skill, and no repeat the skill's own steps caused: such a step is Revise until it ships a script that makes those calls at once.
```

End with the experiment directory path, where the packet and key stay, and flag any rerun, dropped model, or contaminated run.
