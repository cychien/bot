---
name: create-skill
description: "Build or revise a skill from a goal, examples or a draft."
disable-model-invocation: true
---

# Create a skill

Run only on the owner's explicit invocation. Design a reusable workflow from the brief, even if nobody has run it yet. If the owner wants a review or draft only, return that without saving.

## Define the job

1. Use the owner's request, examples, supplied draft and relevant settings to identify the recurring job, who uses its result and what counts as success. If a bare `/create-skill` leaves the job unclear, ask what result they want with `chat.ask_user` and end the turn.
2. Establish the starting inputs, available tools, expected output and any review before an external action. Check which prerequisites actually exist. If a missing decision changes the result, ask for it. Use straightforward defaults for minor choices and report them.
3. Pick a representative request and an edge case before writing. State what each should produce. For a task involving taste, identify the specific qualities the owner would accept or reject. For a fixed format, prepare a template.
4. Design the shortest procedure that passes both cases. When improving a draft or an existing skill, keep the parts that already work. Use feedback to revise the affected steps and rerun the same checks.
