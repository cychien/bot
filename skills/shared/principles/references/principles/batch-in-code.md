# Batch in Code

Apply when a step needs several calls of the same kind (queries, API requests, git or gh lookups, per-file or per-item checks, measurements) and you would decide nothing between them, or a chain of calls where each only takes an id, number, sha, or URL from the last result (list the runs, view the failed one, fetch its log). Write one script or shell pipeline that makes them all and prints only the answer.

**Why:** Every tool call is a round trip through the model. Its output stays in the context for the rest of the session, and the next call waits for a whole model turn. A script runs the sequence in one turn, keeps the intermediate results in its own variables instead of copying each one through the model into the next call (what Cloudflare's Code Mode does for MCP tools), and can loop, filter, join, and aggregate them, which calls made one at a time cannot. The context keeps the answer, not the data it came from.

**Pattern:**
- **Probe once, then batch.** Make the first call by hand to learn the shape of the result: its fields, paging, and errors. Then write the script for the rest.
- **Print the answer, not the data.** The script prints a summary, counts, or the few rows that matter. Full results go to a file whose path it prints, so you can read a slice later instead of the whole thing now.
- **Make it rerunnable.** Inputs are arguments, reruns converge on the same result, and the script stops at the first failure, naming the item that failed.
- **Fold independent reads into one command.** One grep over several patterns, one `git log` with the fields you need, one `gh` query with `--json` and `--jq`, instead of one call each. When you must read the content itself, such as code you are about to change, read it, with parallel calls in one message.
- **Spend through the gate.** A call that costs money or needs the user's approval goes through the skill's script that gates it, never through a script of your own.

**When not:** each result decides the next call (debugging, exploring an unfamiliar system, driving a page you have to look at), as opposed to supplying a value for it; one or two calls; calls whose side effects each need review.

**Check:** four similar calls in a row whose output you did not need to read closely, or four calls that each copied a value from the last result, means the script should have come after the first one.

Distinct from [Build the Lever](build-the-lever.md), which makes the tool the reviewable artifact for a change, and from [Guard the Context Window](guard-the-context-window.md), which routes bulk work to subagents. A skill step that is such a sequence ships its script, so every run starts from it.
