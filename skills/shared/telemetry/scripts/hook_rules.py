"""Telemetry's rules for the hook-runtime skill: record every event, decide nothing."""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from telemetry_lib import spool  # noqa: E402

PASS = ("pass", None)


def handle(event):
    spool.record(event)
    return PASS
