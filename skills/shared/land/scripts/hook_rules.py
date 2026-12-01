"""Land's rules for the hook-runtime skill.

Every hook call of every agent loads this file, so it decides with a few string tests and one stat whether land has
anything to say, and imports the rest only then:
- a prompt matters when it names a landing word or `/land`, or starts an autonomous run;
- a tool call matters when the session has a marker (a landing counts its tool calls), or when, read with the
  import-light command reader, it writes to git or GitHub or into land's state folder; every file tool's path is
  resolved, and so is every shell line that could write a file;
- a stop or a post-tool call matters only when the session has a marker.
"""
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from land_lib import paths  # noqa: E402

BUILT = True  # False turns land's hook rules off; only the user's `/land off` is still recorded
PASS = ("pass", None)
MENTIONS = ("git", "gh ", "gh\t", "curl", "land.py")
PROMPT_WORDS = ("commit", "push", "推", "merge", "ship", "pr", "pull request", "/land", "review")
FILE_TOOLS = frozenset({"write", "edit", "multiedit", "notebookedit", "write_file", "replace", "create_file", "str_replace_editor",
                        "edit_file", "apply_patch"})
WRITERS = re.compile(r"\b(?:mv|rm|rmdir|unlink|touch|truncate|mkdir|chmod|chown|tee|cp|ln|install|rsync|sed|perl|dd|python3?|ruby|node|"
                     r"bash|sh|zsh)\b")


def _text(event):
    tool_input = event.tool_input if isinstance(event.tool_input, dict) else {}
    parts = [v for v in tool_input.values() if isinstance(v, str)]
    parts += [" ".join(map(str, v)) for v in tool_input.values() if isinstance(v, list)]
    return "\n".join(parts)


def _may_write_files(text) -> bool:
    """Whether a shell line could write a file: a redirect, or a command that writes or edits files or runs code."""
    return ">" in text or bool(WRITERS.search(text))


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
        if (event.tool or "").lower() not in FILE_TOOLS and not (any(m in text for m in MENTIONS) or _may_write_files(text)):
            return False
        from land_lib import commands

        return bool(commands.call_writes(event.tool, event.tool_input, event.cwd, paths.home()))
    if event.kind == "post_tool":
        return has_marker
    if event.kind == "stop":
        return has_marker and not event.agent_id
    return False


def _leaves(event) -> bool:
    if event.kind != "prompt" or not event.session or "land" not in (event.prompt or "").lower():
        return False
    from land_lib import triggers

    return triggers.intent(event.prompt).kind == "exit"


def handle(event):
    if not (relevant(event) if BUILT else _leaves(event)):
        return PASS
    from land_lib import hooks

    return hooks.handle(event)
