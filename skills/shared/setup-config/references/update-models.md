# Update models

Providers release and retire models, so a slot in the config can fall behind while the user's subscriptions stay the same. This part swaps the models in those slots and leaves everything else alone, because the user already chose the subscriptions, the order, and the efforts, and an update that reshuffles them undoes those choices.

An entry moves only to a newer version of its own model line, such as `gpt-5.6-sol` to `gpt-6-sol`, never to a different line such as `gpt-6-astra`, because the line is what the user's plan was sized to sustain. A stronger model that a plan cannot sustain burns through its limit and stalls the user's own work. This holds when the user asks for "the latest models" too; a different line enters the config only when the user names it.

Talk to the user in plain terms: which models are new, and which entries change. Model lines and catalogs are your working.

## Steps

1. **Find the config** by the scope rule in `SKILL.md`'s "Config file" section. When the file is missing, has no `subscriptions` field (a version 1 file), or the user says a subscription changed, run `SKILL.md`'s steps 1-7 instead, because new capacity reshapes the roles rather than swapping models in place.
2. **Plan.** Run `python3 scripts/plan.py <config path>`. It reads the catalogs and marks each entry `keep`, `replace` (with the newer model of its line and the effort mapped onto it), or `retired` (no newer model of its line to take the slot). It keeps an older model whose successor is already in the role, because that slot adds a voice on purpose. Take its plan as the change set; do not add swaps of your own.
3. **Resolve the exceptions.**
   1. For a `retired` entry, pick a replacement by `SKILL.md`'s steps 4.3 to 4.5, at the tier the retired model held and within the capacity its agent's subscription sustains.
   2. When a replacement in the executor carries a `notice` that it uses limits faster, keep the old model if it is still in the catalog, because the executor was sized without that cost.
4. **Probe every entry.** Run `python3 scripts/verify.py <agent>:<model>[:<effort>] ...` on every entry exactly as it will be written, kept ones included, because a model can stop running for this account before it leaves the catalog. A kept entry that fails becomes `retired`; resolve it by step 3. A replacement that fails falls back to the old entry when that one passed; otherwise ask the user for a replacement, with the error in the question. An autonomous run never updates models: it reports the failing entry and that this update is needed (`SKILL.md`).
5. **Stop when nothing changes.** Tell the user the config already uses the newest model of every line it holds, and write nothing. Mention `new_lines` as in step 6.
6. **Confirm.** Ask with your structured question tool (`AskUserQuestion` in Claude Code), falling back to plain text only when there is none, in one question. Put the changes in the question text, one line per changed entry, grouped by role, so the user sees exactly what moves:

   ```
   Planner
   2. <old model> · <effort> → <new model> · <effort> · <agent>

   Executor
   1. <old model> · <effort> → <new model> · <effort> · <agent>

   Apply these updates?
   ```

   Below the changes, name the models in `new_lines` that look like a new top or standard model, in one line, as available but not added. Adding one changes what the plan must sustain, so offer to set the models up again (`SKILL.md`'s steps 1-7) rather than adding it here.
7. **Write.** Run the plan's `write_command`, with the entries steps 3 and 4 changed and any change the user named, and nothing else. It keeps the subscriptions and the order. Add `--gitignore` for a project-level file.

## Output

The config path, the entries that changed (old to new, per role), any entry kept on its old model and why, and that the change applies to new sessions.

When any entry changed, end with the full list of both roles as written, planner first, every entry in order, because a list of changes alone does not show the user what each role now runs. Mark each changed entry with the model it replaced:

```
Planner
1. <model> · <effort> · <agent>
2. <new model> · <effort> · <agent> (was <old model>)

Executor
1. <model> · <effort> · <agent>
```
