"""Register the runtime in each agent's user-level hook config. Idempotent; leaves every other hook alone.

Agents call a dispatcher in the runtime's state folder rather than the runtime itself: when the runtime is removed or
moved, the dispatcher passes, where a missing script would make python3 exit 2, which Claude Code reads as a block on
every tool call."""
import ast
import json
import os
import pathlib
import re
import shlex
import shutil
import time

from .runtime import HOME as STATE

HOME = pathlib.Path.home()
DISPATCHER = STATE / "hook_runtime_dispatch.py"
PROMPT, PRE, POST, FAILED, STOP, START, SUB, PERM, DENIED = "prompt", "pre", "post", "failed", "stop", "start", "sub", "perm", "denied"
TIMEOUTS = {PERM: 300, DENIED: 300}

AGENTS = {
    "claude": {"config": HOME / ".claude" / "settings.json", "binary": "claude", "style": "claude",
               "events": {PROMPT: "UserPromptSubmit", PRE: "PreToolUse", POST: "PostToolUse", FAILED: "PostToolUseFailure", STOP: "Stop",
                          START: "SubagentStart", SUB: "SubagentStop", PERM: "PermissionRequest", DENIED: "PermissionDenied"}},
    "codex": {"config": HOME / ".codex" / "hooks.json", "binary": "codex", "style": "claude",
              "events": {PROMPT: "UserPromptSubmit", PRE: "PreToolUse", POST: "PostToolUse", STOP: "Stop", SUB: "SubagentStop", PERM: "PermissionRequest"}},
    "cursor": {"config": HOME / ".cursor" / "hooks.json", "binary": "cursor-agent", "style": "cursor",
               "events": {PROMPT: "beforeSubmitPrompt", PRE: "preToolUse", POST: "postToolUse", STOP: "stop", SUB: "subagentStop"}},
    "copilot": {"config": HOME / ".copilot" / "hooks" / "hook-runtime.json", "binary": "copilot", "style": "copilot",
                "events": {PROMPT: "userPromptSubmitted", PRE: "preToolUse", POST: "postToolUse", STOP: "agentStop", SUB: "subagentStop", PERM: "permissionRequest"}},
    "gemini": {"config": HOME / ".gemini" / "settings.json", "binary": "gemini", "style": "gemini",
               "events": {PROMPT: "BeforeAgent", PRE: "BeforeTool", POST: "AfterTool", STOP: "AfterAgent"}},
}
LEGACY_CONFIGS = {"copilot": HOME / ".copilot" / "hooks" / "autorun.json"}


def is_ours(entry):
    text = json.dumps(entry)
    return DISPATCHER.name in text or ("autorun.py" in text and " hook " in text)


def command(agent, event):
    return f"python3 {shlex.quote(str(DISPATCHER))} {agent} {event}"


def entry(style, cmd, role):
    timeout = TIMEOUTS.get(role, 30)
    if style == "claude":
        return {"hooks": [{"type": "command", "command": cmd, "timeout": timeout}]}
    if style == "cursor":
        return {"command": cmd, "timeout": timeout, **({"loop_limit": None} if role in (STOP, SUB) else {})}
    if style == "copilot":
        return {"type": "command", "bash": cmd, "timeoutSec": timeout}
    return {"matcher": ".*", "hooks": [{"type": "command", "command": cmd, "timeout": timeout * 1000}]} if role in (PRE, POST) else \
        {"hooks": [{"type": "command", "command": cmd, "timeout": timeout * 1000}]}


def _without_ours(config):
    hooks = {k: [e for e in v if not is_ours(e)] for k, v in config.get("hooks", {}).items()}
    return {**config, "hooks": {k: v for k, v in hooks.items() if v}}


def merged(agent, existing):
    spec = AGENTS[agent]
    config = _without_ours(existing)
    hooks = dict(config["hooks"])
    for role, event in spec["events"].items():
        hooks[event] = [*hooks.get(event, []), entry(spec["style"], command(agent, event), role)]
    config["hooks"] = hooks
    if spec["style"] in ("cursor", "copilot"):
        config.setdefault("version", 1)
    return config


def detected():
    return [a for a, s in AGENTS.items() if shutil.which(s["binary"]) or s["config"].parent.is_dir()]


def _read(path):
    try:
        return json.loads(path.read_text()) if path.exists() else {}
    except json.JSONDecodeError as e:
        raise SystemExit(f"hook-runtime: {path} is not valid JSON ({e}); fix it and rerun.") from None


def _writable(path):
    """Symlinks into a user-owned file (home-manager out-of-store links) are fine; the nix store is not."""
    existing = next(p for p in (path, *path.parents) if p.exists())
    return os.access(existing, os.W_OK) and not str(path).startswith("/nix/store/")


def _backup(agent, path):
    backups = STATE / "backups"
    backups.mkdir(parents=True, exist_ok=True)
    shutil.copy2(path, backups / f"{agent}-{time.strftime('%Y%m%d-%H%M%S')}-{path.name}")


def _write(agent, path, config):
    if path.exists():
        _backup(agent, path)
    else:
        path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(config, indent=2, ensure_ascii=False) + "\n")


def dispatcher_target():
    try:
        found = re.search(r"^RUNTIME = (.+)$", DISPATCHER.read_text(), re.M)
        return ast.literal_eval(found.group(1)) if found else None
    except (OSError, ValueError, SyntaxError):
        return None


def write_dispatcher(runtime):
    STATE.mkdir(parents=True, exist_ok=True)
    DISPATCHER.write_text(f'''import os
import runpy
import sys

RUNTIME = {str(runtime)!r}
if __name__ == "__main__" and os.path.isfile(RUNTIME):
    sys.argv = [RUNTIME, "hook", *sys.argv[1:]]
    runpy.run_path(RUNTIME, run_name="__main__")
''')


def _remove_legacy(agent, print_only):
    legacy = LEGACY_CONFIGS.get(agent)
    if not legacy or not legacy.exists():
        return
    path = legacy.resolve()
    config = _without_ours(_read(path))
    if print_only or not _writable(path):
        print(f"   Remove autorun's old entries from {legacy}; the runtime's entries replace them.")
    elif config["hooks"]:
        _write(agent, path, config)
    else:
        _backup(agent, path)
        legacy.unlink()


def install(runtime, agents=None, print_only=False):
    write_dispatcher(runtime)
    print(f"Dispatcher {DISPATCHER} runs {runtime}")
    for agent in agents or detected():
        link = AGENTS[agent]["config"]
        path = link.resolve()
        config = merged(agent, _read(path))
        if print_only or not _writable(path):
            reason = "requested" if print_only else f"{path} is read-only"
            ours = {k: [e for e in v if is_ours(e)] for k, v in config["hooks"].items()}
            print(f"## {agent}: not written, {reason}. Merge these into the `hooks` of {link}:\n")
            print(json.dumps({k: v for k, v in ours.items() if v}, indent=2) + "\n")
        else:
            _write(agent, path, config)
            print(f"## {agent}: hooks written to {path}" + (f" (via {link})" if path != link else ""))
            if agent == "codex":
                print("   Codex runs new hooks only after you trust them: open codex and approve them in /hooks.")
        _remove_legacy(agent, print_only)
        if agent == "codex":
            codex_sandbox_advice()


def problems(runtime, agents=None):
    """What keeps the hooks from running the runtime at `runtime`, one line per problem; empty when installed."""
    found = []
    target = dispatcher_target()
    if target is None:
        found.append(f"the dispatcher {DISPATCHER} is missing")
    elif os.path.realpath(target) != os.path.realpath(runtime):
        found.append(f"the dispatcher runs {target}, not this runtime")
    for agent in agents or detected():
        spec, link = AGENTS[agent], AGENTS[agent]["config"]
        config = _read(link.resolve())
        hooks = config.get("hooks", {})
        for event in spec["events"].values():
            ours = [e for e in hooks.get(event, []) if is_ours(e)]
            expected = command(agent, event)
            if not ours:
                found.append(f"{agent}: no {event} hook in {link}")
            elif len(ours) > 1 or expected not in json.dumps(ours[0]):
                found.append(f"{agent}: the {event} hook in {link} is stale")
        legacy = LEGACY_CONFIGS.get(agent)
        if legacy and legacy.exists() and any(is_ours(e) for v in _read(legacy.resolve()).get("hooks", {}).values() for e in v):
            found.append(f"{agent}: {legacy} still registers autorun's old hooks")
    return found


def codex_sandbox_advice():
    """Codex's workspace-write sandbox blocks the state rule sets keep under ~/.agents and their network calls."""
    config = HOME / ".codex" / "config.toml"
    text = config.read_text() if config.exists() else ""
    # Codex refuses a writable root with a symlink in its path, so name the resolved directory.
    root = os.path.realpath(HOME / ".agents")
    if f'"{root}"' in text and "network_access = true" in text:
        return
    print(f"""   Under Codex's workspace-write sandbox, rule sets cannot save their state or reach a reviewer model.
   For unattended runs, either start Codex with full access, or add this to {config}:

   [sandbox_workspace_write]
   writable_roots = ["{root}"]
   network_access = true
""")


def uninstall(agents=None):
    kept = False
    for agent in agents or detected():
        for link in (AGENTS[agent]["config"], LEGACY_CONFIGS.get(agent)):
            if not link or not link.exists():
                continue
            path = link.resolve()
            config = _read(path)
            if not any(is_ours(e) for v in config.get("hooks", {}).values() for e in v):
                continue
            if not _writable(path):
                kept = True
                print(f"## {agent}: {path} is read-only; remove the runtime's entries where it is generated.")
                continue
            _write(agent, path, _without_ours(config))
            print(f"## {agent}: hooks removed from {path}")
    if not kept and not agents:
        DISPATCHER.unlink(missing_ok=True)
