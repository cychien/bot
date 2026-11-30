"""Autorun's rules for the hook-runtime skill."""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from autorun_lib import store  # noqa: E402

PASS = ("pass", None)


def handle(event):
    if event.kind != "prompt" and not store.any_active() and not store.any_undecided():
        return PASS
    from autorun_lib import hooks

    return hooks.handle(event)
