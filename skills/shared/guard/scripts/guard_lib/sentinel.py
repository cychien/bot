"""The sentinel skill installed beside guard: the process table it reads, and which sentinels run for a session."""
import functools
import os
import sys


@functools.cache
def modules():
    """(procs, records) from the sentinel skill beside guard, or None when it is not installed."""
    here = os.path.abspath(__file__)
    for base in (os.path.dirname(here), os.path.dirname(os.path.realpath(here))):
        scripts = os.path.normpath(os.path.join(base, "..", "..", "..", "sentinel", "scripts"))
        if os.path.isfile(os.path.join(scripts, "sentinel_lib", "records.py")):
            sys.path.insert(0, scripts)
            from sentinel_lib import procs, records

            return procs, records
    return None


def session_id(agent, session):
    return f"{agent}:{session}"


def silence_command(agent, session):
    _, records = modules()
    return records.cli(records.SILENCE, "--session", session_id(agent, session))


def silence_alive(agent, session):
    """Whether the session's silence sentinel runs; raises the process table's Unseen when ps cannot run."""
    _, records = modules()
    return records.alive(session_id(agent, session), records.SILENCE) is not None


def stop_silence(agent, session):
    procs, records = modules()
    try:
        records.stop(session_id(agent, session), records.SILENCE)
    except procs.Unseen:
        pass


def unavailable(agent, session):
    _, records = modules()
    return records.unavailable(session_id(agent, session))


def runs_sentinel(command, *modes):
    _, records = modules()
    return records.runs_sentinel(command, *modes)
