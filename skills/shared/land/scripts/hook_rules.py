"""Land's rules for the hook-runtime skill.

Every hook call of every agent loads this file, so it decides with a few string tests and one stat whether land has
anything to say, and imports the rest only then:
- a prompt matters when it names a landing word or `/land`, or starts an autonomous run;
- a tool call matters when the session has a marker (a landing counts its tool calls), or when its command writes to
  git or GitHub or a file tool or command writes land's state folder, read with the import-light command reader;
- a stop or a post-tool call matters only when the session has a marker.
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from land_lib import paths  # noqa: E402

PASS = ("pass", None)
MENTIONS = ("git", "gh ", "gh\t", "curl", "land.py")
PROMPT_WORDS = ("commit", "push", "推", "merge", "ship", "pr", "pull request", "/land", "review")


def _text(event):
    tool_input = event.tool_input if isinstance(event.tool_input, dict) else {}
    parts = [v for v in tool_input.values() if isinstance(v, str)]
    parts += [" ".join(map(str, v)) for v in tool_input.values() if isinstance(v, list)]
    return "\n".join(parts)


def relevant(event) -> bool:
    """Whether hooks.handle could decide anything but a pass for this event, without importing it."""
    if not event.session:
        return False
    if event.kind == "prompt":
        prompt = (event.prompt or "").lower()
        if any(word in prompt for word in PROMPT_WORDS):
            return True
        from land_lib import triggers

        return triggers.starts_a_run(event.prompt)
    has_marker = paths.marker(event.agent, event.session).exists()
    if event.kind == "pre_tool":
        if has_marker:
            return True
        text = _text(event)
        if not (any(m in text for m in MENTIONS) or any(s in text for s in paths.spellings(paths.home()))):
            return False
        from land_lib import commands

        return bool(commands.call_writes(event.tool, event.tool_input, event.cwd, paths.home()))
    if event.kind == "post_tool":
        return has_marker
    if event.kind == "stop":
        return has_marker and not event.agent_id
    return False


def handle(event):
    if not relevant(event):
        return PASS
    from land_lib import hooks

    return hooks.handle(event)
