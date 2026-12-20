---
name: reflect
description: "Review a finished session from its transcript: what each stretch of time did, how long it took, and what it cost, then make the skills behind the slow or wasteful stretches faster and cheaper, the way Uber tunes its agent skills from real traces. Use for /reflect, or when the user says 'reflect' after a session worth learning from."
disable-model-invocation: true
---

# Reflect

Improve skills from what a session measurably did, not from what anyone remembers of it. A script reads the transcript, however large, and you read only the stretches it points at.

1. Build the timeline: `python3 scripts/timeline.py current` from the project's directory, or the transcript's path; `--since '<words of a prompt>'` scopes one task. Each stretch starts at a prompt, a skill, or a todo step, with its wall time, turns, tool wait, errors, output tokens, context growth, subagents, and flags: slow calls, one kind of call four or more turns in a row, relays (four or more turns where each call only carried an id, number, sha, or URL from the last result into the next call), repeated errors, turns spent on background notifications, results too big to keep re-reading, idle gaps.
2. For each flagged stretch, and the longest ones, read `python3 scripts/timeline.py current --excerpt <n>` and name what cost the time and which skill step or instruction caused it. Skip what was worth its time or will not recur, such as a long build the task needed.
3. Choose the fix. A cause no skill owns, such as the user's preference, goes to their own instructions (the user-level `AGENTS.md` or `CLAUDE.md`) or memory, not a skill or the project's files.

   | Cause | Fix |
   |---|---|
   | A missing, wrong, or ignored instruction | Edit the skill's text where the agent reads it |
   | The model ran deterministic steps call by call, or relayed each result into the next call | A script that makes the calls, or chains them through the tools' CLI or API with the results kept in its own variables, and prints only the answer (Batch in Code, `../principles/references/principles/batch-in-code.md`). An MCP tool with no CLI or API to script goes to a subagent that returns the answer, so the lead pays one turn |
   | A large lookup whose result every later turn pays for | A subagent on a cheaper model that returns a bounded summary |
   | A short, always-needed result read in a turn of its own | Run it as part of the step that needs it |
   | Polling, or turns spent answering notifications | A background wait (the `sentinel` skill) |
   | A rule the agent skipped although the skill states it | A check: a guard rule, a gate script, or a validator |
   | Words that no longer change what the agent does | Cut them |
   | One fix several skills need | A shared skill or script in the skills repo's `shared` bundle |

4. Propose the fixes as a table: stretch, minutes and tokens it cost, cause, fix, and the file it changes. Wait for the user's approval before editing, because a skill edit changes every future session that reads it. In an autonomous run, apply them without waiting, one commit each where the skills live in git, so the user can revert any one from the report.
5. Apply the approved fixes and prove each one the cheapest way that shows it works: run the script it adds on the session's own inputs, or the validator for a text change. The session is the test case, so an edit to an existing skill needs no eval round; only a new skill goes through the **create-skill** skill (`../create-skill/SKILL.md`). Rerun the situation through the **salvo** skill (`../salvo/SKILL.md`), on one model, only when the fix changes what the agent decides and the situation can run without live services, and compare its timeline with the original's. Delete any temporary case afterwards, so the test suite does not grow with one-off repros. Run the skills repo's validator on every skill you touched.
6. Record this run for the next comparison with `python3 ../telemetry/scripts/profile.py current --record reflect`. Resolve `..` against the installed skill folder before following symlinks.

## Output

- **Timeline.** The five costliest stretches: minutes, tokens, and what they did.
- **Changed.** Each file and what changed, with the before and after numbers of its rerun.
- **Proposed, not applied.** The rows the user declined or the run could not apply.
