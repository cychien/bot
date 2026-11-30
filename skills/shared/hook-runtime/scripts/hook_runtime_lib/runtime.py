"""Run every installed rule set on one agent hook call and render their merged decision.

A rule set is a skill installed beside this one with a `scripts/hook_rules.py` that defines `handle(event)`, returning
`(action, message)`, and optionally `prepare(event)`, which runs for every rule set before any `handle`. A rule set that
raises is logged and counts as a pass, so it never blocks the agent or silences the others."""
import importlib.util
import json
import os
import pathlib
import re
import time
import traceback

from . import adapters
from .event import PASS, combine

HOME = pathlib.Path(os.environ.get("HOOK_RUNTIME_HOME") or pathlib.Path.home() / ".agents" / "hook-runtime")
RULES_FILE = pathlib.Path("scripts") / "hook_rules.py"


def now():
    return time.strftime("%Y-%m-%dT%H:%M:%S%z")


def skill_roots():
    """The folders that hold this skill, as reached and with links resolved, since installers link each agent's skill
    folder to one shared copy."""
    here = pathlib.Path(os.path.abspath(__file__))
    roots = [here.parents[3], pathlib.Path(os.path.realpath(here)).parents[3]]
    return list(dict.fromkeys(roots))


def discover():
    """{skill name: its rules file} for every rule set installed beside the runtime, the first root winning a name."""
    found = {}
    for root in skill_roots():
        try:
            skills = sorted(p for p in root.iterdir() if p.is_dir())
        except OSError:
            continue
        for skill in skills:
            rules = skill / RULES_FILE
            if skill.name not in found and rules.is_file():
                found[skill.name] = rules
    return dict(sorted(found.items()))


def load(name, path):
    spec = importlib.util.spec_from_file_location(f"hook_rules_{re.sub(r'[^0-9A-Za-z_]', '_', name)}", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    if not callable(getattr(module, "handle", None)):
        raise TypeError(f"{path} defines no handle(event)")
    return module


def log_error(what):
    HOME.mkdir(parents=True, exist_ok=True)
    with open(HOME / "errors.log", "a") as f:
        f.write(f"{now()} {what}\n{traceback.format_exc()}\n")


def dispatch(agent, native_event, raw):
    """(stdout JSON or None, exit code) for one hook call."""
    if os.environ.get("HOOK_RUNTIME_DISABLE"):
        return None, 0
    if agent == "claude" and os.environ.get("CURSOR_VERSION"):
        return None, 0  # Cursor also runs Claude Code's hooks; its own registration handles the event.
    found = discover()
    if not found:
        return None, 0
    event = adapters.parse(agent, native_event, json.loads(raw) if raw.strip() else {})
    if not event:
        return None, 0
    rule_sets = {}
    for name, path in found.items():
        try:
            rule_sets[name] = load(name, path)
        except Exception:
            log_error(f"loading rule set {name} from {path}")
    for name, rules in rule_sets.items():
        if hasattr(rules, "prepare"):
            _guarded(name, native_event, rules.prepare, event)
    decisions = {name: _guarded(name, native_event, rules.handle, event) or PASS for name, rules in rule_sets.items()}
    decision = combine(decisions.values())
    if os.environ.get("HOOK_RUNTIME_TRACE"):
        _trace(agent, native_event, event, decisions, decision)
    return adapters.render(agent, native_event, event, decision)


def _guarded(name, native_event, fn, event):
    try:
        return fn(event)
    except Exception:
        log_error(f"rule set {name} on {event.agent} {native_event}")
        return None


def _trace(agent, native_event, event, decisions, decision):
    HOME.mkdir(parents=True, exist_ok=True)
    with open(HOME / "trace.jsonl", "a") as f:
        f.write(json.dumps({"at": now(), "agent": agent, "event": native_event, "session": event.session, "agent_id": event.agent_id,
                            "tool": event.tool, "action": decision[0], "message": (decision[1] or "")[:200],
                            "by": [name for name, d in decisions.items() if d[0] != "pass"]}, ensure_ascii=False) + "\n")
