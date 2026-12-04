#!/usr/bin/env python3
"""Find and stop the processes a session left running: servers, watchers, and builds that outlive the work that
started them and keep using CPU and ports.

usage:
  leftovers.py [--kill] [--root DIR ...] [--running-since EPOCH] [--session AGENT:ID]

A process counts when its working directory (deleted ones included) or its command line is under a root: each --root,
and this session's salvo run folders (/tmp/salvo-*, only this session's or ones that record no session). Anything
under a worktree of the current repo counts only when its parent is init, because the user's own shells and editors
live there, and never when it is a launchd job, such as a LaunchAgent, whose parent is init too. The caller and its
ancestors never count. --running-since EPOCH says a delegate that is still running began then: a process started since may be that delegate's, so it is listed as in use and neither counted nor killed.
A process whose environment or command line holds VERIFY_LEAD=1, and every descendant of one, is the lead's own (a
watcher it keeps on purpose): it is listed as spared and neither counted nor killed. Set the marker on the watcher's
own command, as in sh -c 'VERIFY_LEAD=1 ...', never in the session's environment.

--kill sends SIGTERM to each process group, then SIGKILL to survivors, and rescans. Exits 0 when none remain, 1 while
any do, and 2 when the scan cannot run. When none remain but the 1-minute load exceeds the core count, it also lists the
busiest processes and flags those whose parent is init as likely leftovers.

Other skills import it: verify adds its own places to the roots, salvo stops what a run left in its workspace.
"""
import argparse
import collections
import contextlib
import glob
import json
import os
import pathlib
import re
import shlex
import signal
import subprocess
import sys
import time

KILL_WAIT_S = 3.0
# ps prints lstart in the locale and time zone it runs under; every reader must see the same text for one process.
PS_ENV = {"LC_ALL": "C", "TZ": "UTC"}
# ps rounds elapsed time to the second, so a start can read up to a second early.
ELAPSED_SLACK_S = 1.0
ELAPSED = re.compile(r"^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$")
TOP_CPU = 5
SALVO_GLOBS = ("/tmp/salvo-*", "/private/tmp/salvo-*")
LEAD_MARK = "VERIFY_LEAD=1"
LEAD_IN_COMMAND = re.compile(rf"(?<![\w=]){re.escape(LEAD_MARK)}(?!\w)")


class CannotScan(Exception):
    code = 2


def started_at(elapsed, now):
    """When a process started, from ps's elapsed time ([[dd-]hh:]mm:ss), or None when it does not parse."""
    m = ELAPSED.match(elapsed)
    if not m:
        return None
    days, hours, minutes, seconds = (int(g or 0) for g in m.groups())
    return now - (((days * 24 + hours) * 60 + minutes) * 60 + seconds)


def process_table():
    """Every process with its parent, group, state, elapsed time, CPU share, command line, and its start as ps prints it
    ('born'), which names one process for its whole life, so a reused pid never passes for it."""
    try:
        done = subprocess.run(["ps", "-ww", "-axo", "pid=,ppid=,pgid=,stat=,etime=,pcpu=,lstart=,command="], capture_output=True, text=True,
                              timeout=15, env={**os.environ, **PS_ENV})
    except (OSError, subprocess.TimeoutExpired) as e:
        raise CannotScan(f"cannot list processes with ps: {e}")
    now, rows = time.time(), []
    for line in done.stdout.splitlines():
        parts = line.split(None, 11)
        if len(parts) >= 11 and parts[0].isdigit():
            rows.append({"pid": int(parts[0]), "ppid": int(parts[1]), "pgid": int(parts[2]), "stat": parts[3],
                         "elapsed": parts[4], "started": started_at(parts[4], now), "cpu": float(parts[5]),
                         "born": " ".join(parts[6:11]), "command": parts[11] if len(parts) > 11 else ""})
    if done.returncode or not rows:
        raise CannotScan(f"cannot list processes with ps: exit {done.returncode}: {done.stderr.strip() or 'no rows'}")
    return rows


def process_cwds(proc=pathlib.Path("/proc")):
    """Working directory of every process this user can see; a deleted one keeps the path it had."""
    if (proc / "self").is_dir():
        cwds = {}
        for entry in proc.iterdir():
            if not entry.name.isdigit():
                continue
            with contextlib.suppress(OSError):
                cwds[int(entry.name)] = os.readlink(entry / "cwd").removesuffix(" (deleted)")
        return cwds
    try:
        out = subprocess.run(["lsof", "-a", "-d", "cwd", "-Fpn"], capture_output=True, text=True, timeout=30).stdout
    except (OSError, subprocess.TimeoutExpired) as e:
        raise CannotScan(f"cannot read process working directories with lsof: {e}")
    cwds, pid = {}, None
    for line in out.splitlines():
        if line.startswith("p"):
            pid = int(line[1:])
        elif line.startswith("n") and pid is not None:
            cwds[pid] = line[1:]
    return cwds


def environ_holds(pid, mark, proc=pathlib.Path("/proc")):
    """Whether a process's environment holds mark, where /proc exposes it (Linux); macOS's ps shows no other process's environment."""
    with contextlib.suppress(OSError):
        return mark.encode() in (proc / str(pid) / "environ").read_bytes().split(b"\0")
    return False


def lead_test(table, proc=pathlib.Path("/proc")):
    """A test of whether the lead started a pid: it or an ancestor holds LEAD_MARK in its environment or command line."""
    parents = {row["pid"]: row["ppid"] for row in table}
    commands = {row["pid"]: row["command"] for row in table}
    marked = {}

    def is_marked(pid):
        if pid not in marked:
            marked[pid] = bool(LEAD_IN_COMMAND.search(commands.get(pid, ""))) or environ_holds(pid, LEAD_MARK, proc)
        return marked[pid]

    def from_lead(pid):
        seen = set()
        while pid and pid > 1 and pid not in seen:
            if is_marked(pid):
                return True
            seen.add(pid)
            pid = parents.get(pid)
        return False
    return from_lead


def launchd_jobs():
    """Pids launchd runs as jobs in this user's domain; empty where there is no launchctl (Linux) or it fails."""
    try:
        out = subprocess.run(["launchctl", "list"], capture_output=True, text=True, timeout=15).stdout
    except (OSError, subprocess.TimeoutExpired):
        return set()
    return {int(fields[0]) for fields in map(str.split, out.splitlines()) if fields and fields[0].isdigit()}


def lineage(table):
    """This process and its ancestors, which must never count as leftovers."""
    parents = {row["pid"]: row["ppid"] for row in table}
    chain, pid = set(), os.getpid()
    while pid and pid not in chain:
        chain.add(pid)
        pid = parents.get(pid)
    return chain


def worktree_paths():
    try:
        done = subprocess.run(["git", "worktree", "list", "--porcelain"], capture_output=True, text=True, timeout=30)
    except (OSError, subprocess.TimeoutExpired):
        return []
    out = done.stdout if done.returncode == 0 else ""
    return [line.removeprefix("worktree ") for line in out.splitlines() if line.startswith("worktree ")]


SESSION_ENV = {"claude": "CLAUDE_CODE_SESSION_ID", "codex": "CODEX_THREAD_ID", "gemini": "GEMINI_SESSION_ID"}


def this_session(given):
    """AGENT:ID of the session asking, from --session, else from the agent's environment, else None."""
    return given or next((f"{agent}:{os.environ[var]}" for agent, var in SESSION_ENV.items() if os.environ.get(var)), None)


def salvo_dirs(session):
    """The salvo output folders this session owns, plus any that record no owner. Another session's salvo runs are its
    own work in progress, never this run's leftovers."""
    found = []
    for pattern in SALVO_GLOBS:
        for folder in sorted(glob.glob(pattern)):
            try:
                owner = json.loads((pathlib.Path(folder) / "salvo.json").read_text()).get("owner")
            except (OSError, ValueError):
                owner = None
            if not session or not owner or owner == session:
                found.append(folder)
    return found


def root_patterns(roots):
    """A test of (working directory, command line) against the roots and their real paths; * in a root matches within one path segment."""
    skipped = {"/", str(pathlib.Path.home())}
    paths = {p.rstrip("/") for r in roots for p in (r, os.path.realpath(r)) if p.rstrip("/") not in skipped | {""}}
    body = "|".join("[^/]*".join(re.escape(piece) for piece in p.split("*")) for p in sorted(paths))
    if not body:
        return lambda cwd, command: False
    in_cwd, in_command = re.compile(rf"^(?:{body})(?:/|$)"), re.compile(rf"(?<![\w./-])(?:{body})(?=/|$|[^\w.-])")
    return lambda cwd, command: bool((cwd and in_cwd.search(cwd)) or in_command.search(command))


def scan_processes(roots, orphan_roots=()):
    """(leftovers, lead's): processes under any root, plus orphans (parent init) under orphan roots, where the user's own
    shells and editors live, split by whether the lead started them."""
    under, orphaned_under = root_patterns(roots), root_patterns(orphan_roots)
    table = process_table()
    skip = lineage(table)
    cwds = process_cwds()
    live = [row for row in table if row["pid"] not in skip and not row["stat"].startswith("Z")]
    orphans = [row for row in live if row["ppid"] == 1 and orphaned_under(cwds.get(row["pid"]), row["command"])]
    jobs = launchd_jobs() if orphans else set()
    found = [{**row, "cwd": cwds.get(row["pid"])} for row in live
             if under(cwds.get(row["pid"]), row["command"]) or (row in orphans and row["pid"] not in jobs)]
    from_lead = lead_test(table)
    lead = [p for p in found if from_lead(p["pid"])]
    return [p for p in found if p not in lead], lead


def find_leftovers(roots, orphan_roots=()):
    return scan_processes(roots, orphan_roots)[0]


def signal_processes(found, sig):
    table = process_table()
    skip = lineage(table)
    protected = {row["pgid"] for row in table if row["pid"] in skip}
    from_lead = lead_test(table)
    members = collections.defaultdict(list)
    for row in table:
        members[row["pgid"]].append(row["pid"])
    for proc in found:
        group = proc["pgid"]
        with contextlib.suppress(ProcessLookupError, PermissionError):
            if group in protected or group <= 1 or any(from_lead(pid) for pid in members[group]):
                os.kill(proc["pid"], sig)
            else:
                os.killpg(group, sig)


def stop_processes(found):
    """SIGTERM, then SIGKILL after a grace period, to each process group; returns when they are gone or the waits ran out."""
    for sig in (signal.SIGTERM, signal.SIGKILL):
        signal_processes(found, sig)
        deadline = time.time() + KILL_WAIT_S
        while found and time.time() < deadline:
            time.sleep(0.1)
            running = {row["pid"] for row in process_table() if not row["stat"].startswith("Z")}
            found = [p for p in found if p["pid"] in running]
        if not found:
            return


def reap(*roots):
    """Kill whatever still runs under these paths; returns the processes it found."""
    found = find_leftovers(roots)
    if found:
        stop_processes(found)
    return found


def describe(proc):
    return f"pid {proc['pid']} ppid {proc['ppid']} pgid {proc['pgid']} elapsed {proc['elapsed']} cwd {proc.get('cwd') or '-'}  {proc['command'][:160]}"


def busiest_lines():
    busiest = sorted((row for row in process_table() if row["cpu"] > 0), key=lambda row: -row["cpu"])[:TOP_CPU]
    cwds = process_cwds()
    jobs = launchd_jobs() if any(row["ppid"] == 1 for row in busiest) else set()
    return [f"  {describe({**row, 'cwd': cwds.get(row['pid'])})} cpu {row['cpu']:.0f}%"
            + ("  <- likely leftover: its parent is init" if row["ppid"] == 1 and row["pid"] not in jobs else "") for row in busiest]


def load_report():
    load, cores = os.getloadavg()[0], os.cpu_count() or 1
    if load <= cores:
        return ""
    return "\n".join([f"load {load:.1f} exceeds {cores} cores and no leftovers matched; busiest processes:", *busiest_lines()])


def split_in_use(found, running_since):
    """(leftovers, in use): a process started since a delegate that is still running began may be that delegate's."""
    if running_since is None:
        return found, []
    busy = [p for p in found if p.get("started") is not None and p["started"] >= running_since - ELAPSED_SLACK_S]
    return [p for p in found if p not in busy], busy


def scan_leftovers(roots, orphan_roots, running_since):
    found, lead = scan_processes(roots, orphan_roots)
    return (*split_in_use(found, running_since), lead)


def sweep(roots, *, kill=False, running_since=None, orphan_roots=None, again="leftovers.py --kill"):
    """(still running, report) for the roots, after stopping them when kill. again is the command the report offers to stop them."""
    orphan_roots = worktree_paths() if orphan_roots is None else orphan_roots
    found, busy, lead = scan_leftovers(roots, orphan_roots, running_since)
    killed = len(found) if kill else 0
    if found and kill:
        stop_processes(found)
        found, busy, lead = scan_leftovers(roots, orphan_roots, running_since)
    spared = ([f"{len(busy)} in use by a running agent, started after it began, so neither counted nor killed:"]
              + [describe(p) for p in busy]) if busy else []
    spared += ([f"{len(lead)} spared, started by the lead ({LEAD_MARK}), so neither counted nor killed:"]
               + [describe(p) for p in lead]) if lead else []
    if found:
        return found, "\n".join([*(describe(p) for p in found), f"{len(found)} still running. Stop them with: {again}", *spared])
    lines = ["leftovers: " + (f"killed {killed}, " if killed else "") + "none remain", *spared]
    return [], "\n".join([*lines, load_report()]).strip()


def main():
    parser = argparse.ArgumentParser(description="Find and stop the processes a session left running.")
    parser.add_argument("--kill", action="store_true", help="stop them: SIGTERM, then SIGKILL to survivors")
    parser.add_argument("--root", action="append", default=[], help="a place whose processes count (repeatable)")
    parser.add_argument("--running-since", type=float, help="a delegate still running began at this epoch")
    parser.add_argument("--session", help="AGENT:ID of the session asking; other sessions' salvo runs never count")
    args = parser.parse_args()
    roots = [str(pathlib.Path(r).expanduser()) for r in [*args.root, *salvo_dirs(this_session(args.session))]]
    script = shlex.quote(str(pathlib.Path(__file__).resolve()))
    try:
        found, report = sweep(roots, kill=args.kill, running_since=args.running_since, again=f"python3 {script} --kill")
    except CannotScan as e:
        print(f"leftovers: {e}")
        sys.exit(CannotScan.code)
    print(report)
    sys.exit(1 if found else 0)


if __name__ == "__main__":
    main()
