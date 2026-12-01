#!/usr/bin/env python3
"""Send this machine's spooled skill telemetry to the skills gateway, or show what waits.

usage:
  telemetry.py flush     send every spooled record now (hooks start it in the background at most once a minute)
  telemetry.py status    the gateway, whether recording is on, and how many records wait to be sent
"""
import argparse
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from telemetry_lib import gateway, spool  # noqa: E402


def main():
    parser = argparse.ArgumentParser(description="Skill telemetry: send the spool to the skills gateway, or show it.")
    parser.add_argument("action", choices=["flush", "status"])
    args = parser.parse_args()
    connected = gateway.config()
    if args.action == "flush":
        sent, kept = spool.flush()
        print(f"telemetry: sent {sent} records" + (f"; {kept} kept for the next flush, the gateway did not take them" if kept else ""))
        sys.exit(1 if kept else 0)
    folder = spool.home()
    waiting = sum(1 for path in folder.glob("*.jsonl") for _ in path.open()) if folder.is_dir() else 0
    state = "off (SKILLS_TELEMETRY=0)" if os.environ.get("SKILLS_TELEMETRY") == "0" else "on" if connected else "off (no skills gateway connected)"
    print(f"telemetry: recording {state}; gateway {connected[0] if connected else 'none'}; {waiting} records waiting in {folder}")


if __name__ == "__main__":
    main()
