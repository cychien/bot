---
name: hook-runtime
description: The shared hook runtime that enforces skills' rules in Claude Code, Codex, Cursor, Copilot CLI, and Gemini CLI - one hook registration per agent that runs every rule set installed beside it (guard, autorun), with install, check, and uninstall. Use to install or check the hooks, when a skill's rules never fire or a skill says its hooks are missing, to debug a hook error, or to add hook rules to a skill.
---

# Hook runtime

Some skills enforce their rules through agent hooks, so an agent cannot skip them: guard's todo list and spend gate, autorun's autonomous mode. Those skills ship rules, not hooks. This skill is the one hook registration every agent calls, and it runs every rule set installed beside it.

## Install

`skit install` and `skit update` register the hooks on their own. Installed another way, the skill registers nothing until you run, once per machine and again after the skill moves:

```
python3 scripts/hook_runtime.py install [--agent <name> ...] [--print]
```

It registers the hooks in the user-level config of every agent it detects (`--agent` limits it) and leaves every other hook alone. `--print` prints each agent's entries instead of writing them. Then tell the user:

- A config reached through a symlink is written at its target, so home-manager out-of-store links work. A read-only config, such as a file in the nix store, is not written; the command prints the entries to merge where it is generated.
- Codex runs new hooks only after the user approves them in `/hooks`. Its workspace-write sandbox blocks the state rule sets keep under `~/.agents` and their network calls, so the command prints the sandbox settings an unattended Codex run needs.
- The hooks take effect in new sessions.

Install also replaces the hooks autorun registered before this skill existed.

`python3 scripts/hook_runtime.py check` exits 1, naming each problem and the fix, unless every detected agent runs this runtime. `python3 scripts/hook_runtime.py rules` lists the rule sets it found. `python3 scripts/hook_runtime.py uninstall` removes only the runtime's entries.

## How a call runs

Agents call a dispatcher in the state folder, `~/.agents/hook-runtime/hook_runtime_dispatch.py`, which runs this skill's `scripts/hook_runtime.py`. When the skill is removed, the dispatcher lets every call through. Calling the script directly would fail instead: python3 exits 2 on a missing file, and Claude Code reads that as a block on every tool call.

The runtime reads the agent's payload into one event, then finds the rule sets: every skill beside this one, in the folder it was reached through and in the folder links resolve to, that has `scripts/hook_rules.py`. It runs each rule set's `prepare(event)`, then each one's `handle(event)`. The strictest decision wins (deny, refuse, block, allow, retry, context, note), with every message for it, and is rendered in the agent's own format. A rule set that fails to load or raises is logged and counts as a pass, so it never blocks the agent or silences the others.

## Add rules to a skill

Put `scripts/hook_rules.py` in the skill:

- `handle(event)` returns `("pass", None)` or `(action, message)`, where action is `deny` (refuse a tool call), `block` (refuse a stop), `context` (add context for the agent), `note` (show the user), `allow`, `refuse`, or `retry` (answer a permission request).
- `prepare(event)`, optional, annotates the event before any rule set decides; guard sets `event.hold` there so autorun honors a timed hold.
- The event carries `agent`, `kind` (`prompt`, `pre_tool`, `post_tool`, `post_tool_failure`, `stop`, `subagent_start`, `subagent_stop`, `permission`, `permission_denied`), `session`, `cwd`, `transcript_path`, `agent_id` (set for a subagent), `prompt`, `tool`, `tool_use_id`, `tool_input`, `tool_response`, `last_message`, `stop_hook_active`, `waiting_on_background`, `background_tasks`, `can_inject` (whether this agent shows `context` on this event), and `stop_status`.

Every hook call loads every rule set, so return early when a rule set has nothing to do, and import the rest lazily.

## State

`~/.agents/hook-runtime/` (`HOOK_RUNTIME_HOME` overrides it) holds the dispatcher, backups of every agent config the runtime changed, and `errors.log`, where every rule set failure goes. `HOOK_RUNTIME_TRACE=1` in the agent's environment logs every decision and the rule sets that made it to `trace.jsonl`. `HOOK_RUNTIME_DISABLE=1` turns every rule set off for a process and its children, as autorun does for its reviewer.
