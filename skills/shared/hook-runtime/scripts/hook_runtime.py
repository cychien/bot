#!/usr/bin/env python3
"""The shared hook runtime: one hook registration per agent that runs every installed skill's hook rules.

usage:
  hook_runtime.py hook <agent> <event>          entry point for agent hooks (reads the hook payload on stdin)
  hook_runtime.py install [--agent NAME ...] [--print]
  hook_runtime.py check [--agent NAME ...]
  hook_runtime.py uninstall [--agent NAME ...]
  hook_runtime.py rules
"""
import argparse
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from hook_runtime_lib import runtime  # noqa: E402

SELF = os.path.abspath(__file__)


def hook(agent, native_event):
    try:
        out, code = runtime.dispatch(agent, native_event, sys.stdin.read())
    except Exception:
        runtime.log_error(f"hook {agent} {native_event}")
        return
    if out is not None:
        print(json.dumps(out, ensure_ascii=False))
    sys.exit(code)


def cmd_install(args):
    from hook_runtime_lib import install

    install.install(SELF, args.agent, args.print)
    print_rules()


def cmd_check(args):
    from hook_runtime_lib import install

    found = install.problems(SELF, args.agent)
    if found:
        sys.exit("Hooks are not installed for this runtime:\n- " + "\n- ".join(found)
                 + f"\nFix: python3 {SELF} install" + "".join(f" --agent {a}" for a in args.agent or []))
    print(f"Hooks installed; they run {SELF}.")
    print_rules()


def cmd_uninstall(args):
    from hook_runtime_lib import install

    install.uninstall(args.agent)


def print_rules():
    found = runtime.discover()
    print("Rule sets: " + (", ".join(f"{name} ({path})" for name, path in found.items()) if found else "none installed beside the runtime"))


def main():
    if len(sys.argv) >= 4 and sys.argv[1] == "hook":
        hook(sys.argv[2], sys.argv[3])
        return
    parser = argparse.ArgumentParser(description="The shared hook runtime for skills' hook rules")
    sub = parser.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("install", help="register the hooks in each detected agent's user-level config")
    p.add_argument("--agent", action="append")
    p.add_argument("--print", action="store_true", help="print the agents' entries instead of writing them")
    sub.add_parser("check", help="exit 1 unless every detected agent runs this runtime").add_argument("--agent", action="append")
    sub.add_parser("uninstall", help="remove only the runtime's entries").add_argument("--agent", action="append")
    sub.add_parser("rules", help="list the rule sets installed beside the runtime")
    args = parser.parse_args()
    if args.cmd == "rules":
        print_rules()
        return
    {"install": cmd_install, "check": cmd_check, "uninstall": cmd_uninstall}[args.cmd](args)


if __name__ == "__main__":
    main()
