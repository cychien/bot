"""Guard's rules for the hook-runtime skill."""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from guard_lib import rules  # noqa: E402


def prepare(event):
    if event.kind in ("stop", "subagent_stop"):
        event.hold = rules.active_hold(event)


handle = rules.handle
