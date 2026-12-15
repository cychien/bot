"""The sentinel skill installed beside guard, for the process table it reads."""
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

