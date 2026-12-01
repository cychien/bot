---
name: telemetry
description: "Record what every agent session does with skills - prompts, tool calls with their outcome, skill loads, subagents, notification turns - as names and numbers in the skills gateway's database, so reflect can find what costs time and tokens across sessions and machines. Use for /telemetry, to turn it on or check it, or when reflect needs data beyond one transcript."
disable-model-invocation: true
---

# Telemetry

The hook runtime runs this skill's rules on every hook event of every agent it serves (Claude Code, Codex, Cursor, Copilot CLI, Gemini CLI), so all of them report one schema. Each event becomes one line in a local spool, then a background process sends the spool to the skills gateway at most once a minute, and the gateway keeps it in its D1 database. A hook only appends a line, so it never slows a tool call, and a failure never reaches the agent.

**What is kept: names and numbers, never content.** Event, agent, session, project folder name, tool, the shell program and subcommand a Bash call ran (`gh pr view`, never its arguments), the skill a call loaded, success, prompt length, whether a prompt was a background notification, subagent ids, and whether the session was an experiment run (salvo's clean room) or an autonomous run. Never a prompt, a command line, a file, or a tool's input or output. The gateway drops any text attribute whose name suggests content as well.

Nothing is recorded on a machine with no gateway connected (the `guard` skill's `guard.py gateway connect`), or with `SKILLS_TELEMETRY=0` in the agent's environment; the skills repo's test runner sets it, so tests never send telemetry.

`python3 scripts/telemetry.py status` says whether recording is on and how many records wait; `flush` sends them now.

## Claude Code's own telemetry

Hooks cannot see tokens or cost. Claude Code reports both through OpenTelemetry, to the same gateway endpoint. `python3 scripts/telemetry.py claude-settings` prints the entries to merge into the user-level `~/.claude/settings.json`: the `env` block that turns on its log export over http/json to `<gateway>/otlp`, and an `otelHeadersHelper` that hands it this machine's gateway token, so the token never sits in a settings file a dotfiles repo might commit. Never set `OTEL_LOG_USER_PROMPTS`, `OTEL_LOG_TOOL_DETAILS`, or the other content flags: they would send prompts and commands. The settings take effect in new sessions.

## Output

What `status` printed, and, when the user set up Claude Code's telemetry, the entries merged and where.
