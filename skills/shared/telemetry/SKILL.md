---
name: telemetry
description: "Record what every agent session does with skills - prompts, tool calls with their outcome, skill loads, subagents, notification turns, and running token totals - as names and numbers in the skills gateway's database, so reflect can find what costs time and tokens across sessions and machines. Use for /telemetry, to turn it on or check it, or when reflect needs data beyond one transcript."
disable-model-invocation: true
---

# Telemetry

The hook runtime runs this skill's rules on every hook event of every agent it serves (Claude Code, Codex, Cursor, Copilot CLI, Gemini CLI), so all of them report one schema. Each event becomes one line in a local spool, then a background process sends the spool to the skills gateway at most once a minute, and the gateway keeps it in its D1 database. A hook only appends a line, so it never slows a tool call, and a failure never reaches the agent.

**What is kept: names and numbers, never content.** Event, agent, session, project folder name, tool, the shell program and subcommand a Bash call ran (`gh pr view`, never its arguments), the skill a call loaded, success, prompt length, whether a prompt was a background notification, subagent ids, and whether the session was an experiment run (salvo's clean room) or an autonomous run. Never a prompt, a command line, a file, or a tool's input or output. The gateway drops any text attribute whose name suggests content as well.

Nothing is recorded on a machine with no gateway connected (the `guard` skill's `guard.py gateway connect`), or with `SKILLS_TELEMETRY=0` in the agent's environment; the skills repo's test runner sets it, so tests never send telemetry.

`python3 scripts/telemetry.py status` says whether recording is on and how many records wait; `flush` sends them now.

## Third-party calls

A skill's calls to DataForSEO and Google run inside one shell command, so hooks see the command, not the calls. The gateway records each call it makes as a `gateway.call` row in the same table, with its operation, cost, duration, and outcome, under the session the gateway client names, so a session's agent work and its paid calls join on the session id.

## Tokens

Hooks cannot see tokens, so every event after a model turn (a tool's end, a stop, a prompt) carries the session's running totals, read from the agent's transcript: `session.input_tokens`, `session.output_tokens`, `session.cache_read_tokens`, `session.cache_creation_tokens`, and `session.model`. A call's cost is the first total after it minus the last total before it, the way Uber measures cost per invocation; prices apply when the numbers are read, so a price change never rewrites the record. Each snapshot reads only what the transcript gained since the last one. Claude Code's totals count each assistant message once and include its subagents' transcripts; Codex's are its own running total.

## Output

What `status` printed.
