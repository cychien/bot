#!/usr/bin/env python3
"""sentinel: wait in the background without spending tokens, and wake the lead exactly when it has to act.

usage:
  sentinel.py change [--every DUR] [--ask-after DUR] [--confirm N] [--label NAME] [--session AGENT:ID] -- COMMAND ...
  sentinel.py until [--exit CODE ...] [--every DUR] [--ask-after DUR] [--confirm N] [--label NAME] [--session AGENT:ID] -- COMMAND ...
  sentinel.py list [--session AGENT:ID]
  sentinel.py stop (LABEL | --all) [--session AGENT:ID]

Run change and until as background jobs of the agent: each one exits, and so wakes the agent, only when there
is something to act on. A duration is seconds, or a number with s, m, or h.
"""
import argparse
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from sentinel_lib import change, procs, records  # noqa: E402

DURATION = re.compile(r"^(\d+(?:\.\d+)?)([smh]?)$")


def duration(text):
    m = DURATION.match(text.strip())
    if not m:
        raise argparse.ArgumentTypeError(f"{text!r} is not a duration such as 45, 30s, 10m, or 2h")
    return float(m.group(1)) * {"": 1, "s": 1, "m": 60, "h": 3600}[m.group(2)]


def with_token(argv):
    """The same command with a fresh token on its own command line, right after the mode, so it never lands in COMMAND."""
    return [sys.executable, os.path.abspath(__file__), argv[0], "--token", records.new_token(), *argv[1:]]


def without_token(argv):
    out, skip = [], False
    for word in argv:
        if skip:
            skip = False
        elif word == "--token":
            skip = True
        elif not word.startswith("--token="):
            out.append(word)
    return out


def current_session(given):
    if given:
        return given
    try:
        agent, _ = procs.find_agent(procs.table())
    except procs.Unseen as e:
        sys.exit(f"sentinel: cannot list processes ({e}), so this session cannot be found; pass --session AGENT:ID.")
    session = records.session_of(None, agent)
    if not session:
        sys.exit("sentinel: found no agent process above this one; pass --session AGENT:ID.")
    return session


def cmd_list(args):
    session = current_session(args.session)
    try:
        found = records.running(session)
    except procs.Unseen as e:
        sys.exit(f"sentinel: cannot list processes ({e}); try again.")
    if not found:
        print(f"No sentinel runs for {session}.")
    for label, record in found.items():
        what = " ".join(record.get("command") or [])
        print(f"{label}  pid {record['pid']}  {record.get('mode', label)}: {what}")


def cmd_stop(args):
    session = current_session(args.session)
    try:
        labels = list(records.running(session)) if args.all else [args.label]
        stopped = {label: records.stop(session, label) for label in labels}
    except procs.Unseen as e:
        sys.exit(f"sentinel: cannot list processes ({e}), so no sentinel's identity can be checked and nothing was signaled.")
    for label, pid in stopped.items():
        print(f"Stopped {label} (pid {pid})." if pid else f"No sentinel {label} runs for {session}.")


def main():
    argv = sys.argv[1:]
    parser = argparse.ArgumentParser(prog="sentinel.py", description="Wait in the background and wake the lead when it must act.")
    sub = parser.add_subparsers(dest="mode", required=True)
    for mode, text in ((change.CHANGE, "wake the lead when COMMAND's exit code or output differs from what it started at"),
                       (change.UNTIL, "wake the lead when COMMAND exits with one of the --exit codes")):
        p = sub.add_parser(mode, help=text)
        if mode == change.UNTIL:
            p.add_argument("--exit", type=int, action="append", dest="codes", metavar="CODE",
                           help="an exit code that ends the wait (repeatable; default 0)")
        p.add_argument("--every", type=duration, default=change.EVERY_S, help="time between checks (default 30s)")
        p.add_argument("--ask-after", type=duration, default=change.ASK_AFTER_S,
                       help="wake the lead to ask whether to keep waiting after this long; 0 never asks (default 1h)")
        p.add_argument("--confirm", type=int, default=change.CONFIRM,
                       help="checks in a row a result must hold before it counts, so one flaky call wakes nobody (default 2)")
        p.add_argument("--label", help="a name for this sentinel; one per name runs per session (default: from COMMAND)")
        p.add_argument("command", nargs=argparse.REMAINDER, metavar="-- COMMAND", help="the command to check, after --")
    sub.add_parser("list", help="the sentinels running for this session")
    p = sub.add_parser("stop", help="stop a sentinel of this session")
    target = p.add_mutually_exclusive_group(required=True)
    target.add_argument("label", nargs="?")
    target.add_argument("--all", action="store_true")
    for p in sub.choices.values():
        p.add_argument("--session", help="AGENT:ID; default: the agent's session from its environment, else its process")
        p.add_argument("--token", help=argparse.SUPPRESS)
    args = parser.parse_args(argv)
    if args.mode in ("list", "stop"):
        {"list": cmd_list, "stop": cmd_stop}[args.mode](args)
        return
    args.command = args.command[1:] if args.command[:1] == ["--"] else args.command
    if not args.command:
        parser.error(f"{args.mode} needs the command to check after --")
    if args.token is None:
        # Same pid, now with a token on its own command line that names this sentinel alone.
        os.execv(sys.executable, with_token(argv))
    sys.exit(change.run(args.session, args.token, args.command, args.mode, codes=getattr(args, "codes", None) or [0], every=args.every,
                        ask_after=args.ask_after, confirm=args.confirm, label=args.label,
                        restart=records.cli(*without_token(argv))))


if __name__ == "__main__":
    main()
