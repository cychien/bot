#!/usr/bin/env python3
"""Send this machine's spooled skill telemetry to the skills gateway, or show what waits.

usage:
  telemetry.py flush     send every spooled record now (hooks start it in the background at most once a minute)
  telemetry.py status    the gateway, whether recording is on, and how many records wait to be sent
  telemetry.py otel-headers   the gateway's Authorization header as JSON, for Claude Code's otelHeadersHelper
  telemetry.py claude-settings   the env and otelHeadersHelper entries that send Claude Code's own telemetry to the gateway
"""
import json
import argparse
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from telemetry_lib import gateway, spool  # noqa: E402


def main():
    parser = argparse.ArgumentParser(description="Skill telemetry: send the spool to the skills gateway, or show it.")
    parser.add_argument("action", choices=["flush", "status", "otel-headers", "claude-settings"])
    args = parser.parse_args()
    connected = gateway.config()
    if args.action == "otel-headers":
        print(json.dumps({"Authorization": f"Bearer {connected[1]}"} if connected else {}))
        return
    if args.action == "claude-settings":
        if not connected:
            sys.exit("telemetry: no skills gateway is connected; run guard.py gateway connect first")
        print(json.dumps({"env": {"CLAUDE_CODE_ENABLE_TELEMETRY": "1", "OTEL_LOGS_EXPORTER": "otlp", "OTEL_METRICS_EXPORTER": "none",
                                  "OTEL_EXPORTER_OTLP_PROTOCOL": "http/json", "OTEL_EXPORTER_OTLP_ENDPOINT": f"{connected[0]}/otlp"},
                          "otelHeadersHelper": f"python3 {os.path.abspath(__file__)} otel-headers"}, indent=2))
        return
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
