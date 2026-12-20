---
name: reflect
description: "Save the workflow we settled on in this chat as a new or revised skill."
disable-model-invocation: true
---

# Reflect

Run only on the owner's explicit invocation. A bare `/reflect` uses the most recent workflow the owner accepted in this conversation. Honor a narrower scope when given.

## Recover the agreed workflow

1. Start with the accepted result. Trace the owner's corrections back to the decisions and actions that produced it. Retain earlier requirements unless a later decision replaced them. Discard rejected attempts, debugging detours and one-time exceptions.
2. Identify the skill the owner named or used. Compare the agreed behavior with the latest saved version using the checks below. Prefer a focused edit to that skill. If this was a new workflow, capture the whole successful procedure.
3. Turn each lasting correction into a rule at the step where it matters. Record the condition, what to do differently and how to detect the original mistake. Generalize the rule beyond the sample.
4. Use the original inputs and accepted output as the first test. Vary the input that exposed a mistake for the second. If the workflow or a consequential choice is unclear, ask about that point with `chat.ask_user` and end the turn.
